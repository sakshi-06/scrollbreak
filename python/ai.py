"""Gemini client for ScrollBreak, in Python (standard library only, nothing to install).

This is a port of ../ai.js, which the Chrome extension uses. Chrome extensions can only run
JavaScript, so the extension keeps ai.js; this file is the Python version used by the benchmark
(bench.py) and tests (test_ai.py). test_ai.py checks that the prompt, schema and limits here
match ai.js exactly, so the two can't silently drift apart.

What it does:
- Streams replies (Server-Sent Events) so text can be shown while it arrives
- Asks for JSON that follows SUGGESTION_SCHEMA
- Validates every reply; on failure retries ONCE, telling the model what was wrong
"""

from __future__ import annotations

import json
import re
import socket
import time
import http.client
import urllib.error
import urllib.request
from typing import Any, Callable, Optional

DEFAULT_MODEL = "gemini-3.1-flash-lite"  # 100% first-try valid in our benchmark (RESULTS.md), cheap and quick

# USD per 1M tokens (Gemini API standard paid tier; thinking tokens bill as output).
PRICES = {
    "gemini-3.5-flash-lite": {"input": 0.3, "output": 2.5},
    "gemini-3.1-flash-lite": {"input": 0.25, "output": 1.5},
    "gemini-3.6-flash": {"input": 0.75, "output": 3.75},
    "gemini-3.8-flash": {"input": 0.75, "output": 3.75},
}

# ---------- Schema ----------
# Sent to Gemini as `responseSchema`. validate_suggestion() enforces the same rules plus the
# ones a schema can't express (URLs must come from the candidate list).
SUGGESTION_SCHEMA = {
    "type": "OBJECT",
    "properties": {
        "message": {"type": "STRING", "description": "Two short, warm sentences nudging the user to stop scrolling."},
        "picks": {
            "type": "ARRAY",
            "minItems": 3,
            "maxItems": 3,
            "items": {
                "type": "OBJECT",
                "properties": {
                    "url": {"type": "STRING", "description": "Exactly one of the candidate URLs, copied verbatim."},
                    "title": {"type": "STRING"},
                    "why": {"type": "STRING", "description": "One sentence on why this fits the user."},
                },
                "required": ["url", "title", "why"],
                "propertyOrdering": ["url", "title", "why"],
            },
        },
        "offline_idea": {"type": "STRING", "description": "One concrete non-screen activity for a 5-minute break."},
    },
    "required": ["message", "picks", "offline_idea"],
    "propertyOrdering": ["message", "picks", "offline_idea"],
}

LIMITS = {"message": 280, "title": 160, "why": 200, "offline_idea": 160}


# ---------- Prompt ----------
def build_prompt(site: str, minutes: int, interests: str, candidates: list[dict]) -> tuple[str, str]:
    """Returns (system, user) prompt strings."""
    system = "\n".join([
        "You are ScrollBreak, a friendly coach inside a Chrome extension.",
        "The user has been scrolling social media and the feed is now locked for a short break.",
        "Choose the 3 candidate links this user would most enjoy reading instead, based on their interests.",
        "Rules:",
        "- Every picks[].url MUST be copied exactly from the candidate list. Never invent or modify a URL.",
        "- Pick 3 different URLs.",
        f'- "message": at most 2 sentences and {LIMITS["message"]} characters, encouraging, never preachy. Mention the site and time.',
        f'- "why": one sentence (max {LIMITS["why"]} chars) connecting the link to the user\'s interests.',
        f'- "offline_idea": one concrete non-screen activity that takes about 5 minutes (max {LIMITS["offline_idea"]} chars).',
        "Reply with JSON only.",
    ])

    listing = "\n".join(
        f"{i + 1}. {c['title']} | {c['url']} | source: {c['source']}" for i, c in enumerate(candidates)
    )
    interests_text = interests.strip() if interests and interests.strip() else \
        "(not given; choose broadly appealing, high-quality reads)"
    user = "\n".join([
        f"Site: {site}",
        f"Minutes scrolled today: {minutes}",
        f"User interests: {interests_text}",
        "",
        "Candidate links:",
        listing,
    ])
    return system, user


# ---------- Validation ----------
def _is_str(v: Any) -> bool:
    return isinstance(v, str) and len(v.strip()) > 0


def validate_suggestion(obj: Any, candidates: list[dict]) -> list[str]:
    """Returns a list of human-readable errors. Empty list = valid."""
    if not isinstance(obj, dict):
        return ["Reply must be a JSON object."]
    errors: list[str] = []

    for k in obj:
        if k not in ("message", "picks", "offline_idea"):
            errors.append(f'Unexpected field "{k}".')

    msg = obj.get("message")
    if not _is_str(msg):
        errors.append('"message" must be a non-empty string.')
    elif len(msg) > LIMITS["message"]:
        errors.append(f'"message" is {len(msg)} chars; max is {LIMITS["message"]}.')

    idea = obj.get("offline_idea")
    if not _is_str(idea):
        errors.append('"offline_idea" must be a non-empty string.')
    elif len(idea) > LIMITS["offline_idea"]:
        errors.append(f'"offline_idea" is {len(idea)} chars; max is {LIMITS["offline_idea"]}.')

    picks = obj.get("picks")
    if not isinstance(picks, list):
        errors.append('"picks" must be an array.')
        return errors

    if len(picks) != 3:
        errors.append(f'"picks" must have exactly 3 items; got {len(picks)}.')
    allowed = {c["url"] for c in candidates}
    seen: set[str] = set()
    for i, p in enumerate(picks):
        if not isinstance(p, dict):
            errors.append(f"picks[{i}] must be an object.")
            continue
        url = p.get("url")
        if not _is_str(url):
            errors.append(f"picks[{i}].url must be a non-empty string.")
        else:
            if url not in allowed:
                errors.append(f'picks[{i}].url "{url}" is not one of the candidate URLs.')
            if url in seen:
                errors.append(f"picks[{i}].url is a duplicate.")
            seen.add(url)
        title = p.get("title")
        if not _is_str(title):
            errors.append(f"picks[{i}].title must be a non-empty string.")
        elif len(title) > LIMITS["title"]:
            errors.append(f'picks[{i}].title is too long (max {LIMITS["title"]}).')
        why = p.get("why")
        if not _is_str(why):
            errors.append(f"picks[{i}].why must be a non-empty string.")
        elif len(why) > LIMITS["why"]:
            errors.append(f'picks[{i}].why is {len(why)} chars; max is {LIMITS["why"]}.')
    return errors


def _strip_fences(t: str) -> str:
    t = re.sub(r"^```(?:json)?\s*", "", t.strip(), flags=re.IGNORECASE)
    return re.sub(r"\s*```$", "", t)


def parse_and_validate(text: str, candidates: list[dict]) -> dict:
    """Parse + validate. Returns {"data", "errors", "json_ok"}."""
    try:
        data = json.loads(_strip_fences(text))
    except json.JSONDecodeError as e:
        return {"data": None, "errors": [f"Reply is not valid JSON ({e})."], "json_ok": False}
    return {"data": data, "errors": validate_suggestion(data, candidates), "json_ok": True}


def partial_message(text: str) -> str:
    """While JSON is still streaming, pull out the (possibly unfinished) "message" string."""
    m = re.search(r'"message"\s*:\s*"((?:[^"\\]|\\.)*)', text)
    if not m:
        return ""
    raw = re.sub(r"\\u[0-9a-fA-F]{0,3}$|\\$", "", m.group(1))  # drop a half-received escape
    try:
        return json.loads(f'"{raw}"')
    except json.JSONDecodeError:
        return raw


# ---------- Streaming Gemini call ----------
class RetryableError(Exception):
    """Network-level problem (429, 5xx, timeout, dropped stream). Worth retrying with backoff."""


class FatalError(Exception):
    """400/401/403: bad request or bad key. Retrying won't help."""


def _stream_once(api_key: str, model: str, system: str, contents: list, on_text: Optional[Callable],
                 timeout_s: float = 30.0) -> dict:
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"
    body = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": contents,
        "generationConfig": {
            "responseMimeType": "application/json",
            "responseSchema": SUGGESTION_SCHEMA,
            "thinkingConfig": {"thinkingLevel": "low"},  # quick task: keep latency and cost down
            "maxOutputTokens": 2048,
        },
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"content-type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )

    t0 = time.monotonic()
    deadline = t0 + timeout_s  # covers connecting AND reading the whole stream
    text = ""
    usage = None
    finish_reason = None
    ttft_ms = None

    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as res:
            # One SSE line looks like:  data: {"candidates":[{"content":{"parts":[{"text":"..."}]}}], ...}
            # Iterating the response yields lines, including a last line with no trailing newline.
            for raw_line in res:
                if time.monotonic() > deadline:
                    raise RetryableError(f"Timed out after {timeout_s:g}s")
                line = raw_line.decode("utf-8").strip()
                if not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if not payload:
                    continue
                try:
                    chunk = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                if chunk.get("usageMetadata"):
                    usage = chunk["usageMetadata"]
                cand = (chunk.get("candidates") or [{}])[0]
                if cand.get("finishReason"):
                    finish_reason = cand["finishReason"]
                for p in (cand.get("content") or {}).get("parts") or []:
                    if p.get("thought") or not isinstance(p.get("text"), str):
                        continue  # skip thought summaries
                    if ttft_ms is None:
                        ttft_ms = round((time.monotonic() - t0) * 1000)
                    text += p["text"]
                    if on_text:
                        on_text(text)
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:300]
        msg = f"Gemini HTTP {e.code}: {detail}"
        if e.code in (429, 404) or e.code >= 500:
            raise RetryableError(msg) from None
        raise FatalError(msg) from None
    except (TimeoutError, socket.timeout):
        raise RetryableError(f"Timed out after {timeout_s:g}s") from None
    except (urllib.error.URLError, http.client.HTTPException, ConnectionError, OSError) as e:
        raise RetryableError(f"Network error: {e}") from None

    # A complete reply always ends with a finishReason (STOP, MAX_TOKENS, ...). If it's missing, the
    # server dropped the connection mid-stream: that's a network failure, not a bad model answer,
    # so retry the request instead of spending the one validation retry on it.
    if not finish_reason:
        raise RetryableError(f"Stream ended early after {len(text)} chars (no finishReason)")

    return {"text": text, "usage": usage, "finish_reason": finish_reason, "ttft_ms": ttft_ms,
            "total_ms": round((time.monotonic() - t0) * 1000)}


def _stream_with_backoff(on_event: Optional[Callable], tries: int = 4, **kwargs) -> dict:
    """Retries transport problems (429 / 5xx / network) with backoff. These are NOT validation retries."""
    last_err: Optional[Exception] = None
    for i in range(tries):
        try:
            return _stream_once(**kwargs)
        except RetryableError as e:
            last_err = e
            if on_event:
                on_event({"type": "transport_retry", "attempt": i + 1, "error": str(e)})
            if i < tries - 1:
                time.sleep(1.5 * 2 ** i)
    raise last_err  # type: ignore[misc]


def cost_usd(model: str, usage: Optional[dict]) -> float:
    p = PRICES.get(model)
    if not p or not usage:
        return 0.0
    inp = usage.get("promptTokenCount", 0)
    out = usage.get("candidatesTokenCount", 0) + usage.get("thoughtsTokenCount", 0)
    return (inp * p["input"] + out * p["output"]) / 1e6


# ---------- Main entry point ----------
def get_ai_suggestions(api_key: str, input: dict, model: str = DEFAULT_MODEL,
                       on_text: Optional[Callable[[str], None]] = None,
                       on_event: Optional[Callable[[dict], None]] = None,
                       timeout_s: float = 30.0, transport_tries: int = 4) -> dict:
    """Streams the reply, validates it, retries once with the validation errors if needed.

    `input` = {"site", "minutes", "interests", "candidates": [{"title", "url", "source"}, ...]}
    Returns {ok, data, attempts, first_try_valid, first_try_json, errors, first_errors,
             ttft_ms, total_ms, usage, cost_usd, model}.
    """
    if not api_key:
        raise ValueError("Missing Gemini API key")
    candidates = input["candidates"]
    system, user = build_prompt(input["site"], input["minutes"], input.get("interests", ""), candidates)
    contents = [{"role": "user", "parts": [{"text": user}]}]

    started = time.monotonic()
    totals = {"promptTokenCount": 0, "candidatesTokenCount": 0, "thoughtsTokenCount": 0}

    def add(u: Optional[dict]) -> None:
        for k in totals:
            totals[k] += (u or {}).get(k, 0)

    def call(conv: list) -> dict:
        return _stream_with_backoff(on_event, transport_tries, api_key=api_key, model=model, system=system,
                                    contents=conv, on_text=on_text, timeout_s=timeout_s)

    def finish(result: dict) -> dict:
        return {**result, "total_ms": round((time.monotonic() - started) * 1000),
                "usage": totals, "cost_usd": cost_usd(model, totals)}

    # Attempt 1
    r1 = call(contents)
    add(r1["usage"])
    v1 = parse_and_validate(r1["text"], candidates)
    base = {"model": model, "first_try_valid": not v1["errors"], "first_try_json": v1["json_ok"],
            "ttft_ms": r1["ttft_ms"]}
    if not v1["errors"]:
        return finish({**base, "ok": True, "data": v1["data"], "attempts": 1, "errors": [], "first_errors": []})

    # Attempt 2: one retry, including the validation errors
    if on_event:
        on_event({"type": "validation_retry", "errors": v1["errors"]})
    retry_contents = contents + [
        {"role": "model", "parts": [{"text": r1["text"] or "(empty reply)"}]},
        {"role": "user", "parts": [{"text":
            "Your previous reply failed validation:\n- " + "\n- ".join(v1["errors"]) +
            "\nReturn the corrected JSON only. Remember: every url must be copied exactly from the candidate list."}]},
    ]
    r2 = call(retry_contents)
    add(r2["usage"])
    v2 = parse_and_validate(r2["text"], candidates)
    return finish({**base, "ok": not v2["errors"], "data": v2["data"] if not v2["errors"] else None,
                   "attempts": 2, "errors": v2["errors"], "first_errors": v1["errors"]})
