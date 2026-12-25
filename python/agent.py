"""ScrollBreak agent: the agentic loop.

    User query -> LLM -> [tool call -> tool result -> LLM]* -> final answer

Same pattern as the class demo (10_full_agent.py): the tools are described in the system prompt, and
the LLM replies with ONE JSON object per turn, either a tool call or the final answer. Every LLM
call carries the whole conversation so far:

    query, LLM reply 1, tool result 1, LLM reply 2, tool result 2, ..., final answer

Differences from the class demo:
- the LLM also writes a short "thought" each step, so the reasoning chain can be shown
- tool arguments are checked against each tool's schema; bad arguments, unknown tools and tool crashes
  come back to the LLM as helpful error messages instead of crashing the program
- browser tools (scroll stats, session limit, showing picks) run inside the Chrome extension
- every run is saved to logs/ as Markdown (query, every LLM reply, tool call and result)
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Callable, Optional

from ai import PRICES, cost_usd
from env import ROOT, load_env
from tools import BROWSER_TOOLS, PYTHON_TOOLS, SPECS, describe_tools, validate_args

load_env()
MODEL = os.environ.get("GEMINI_MODEL", "gemini-3.1-flash-lite")
# Used for retries when MODEL stalls, is overloaded or rate-limited (it scored 12/12 in RESULTS.md too).
FALLBACK_MODEL = os.environ.get("GEMINI_FALLBACK_MODEL", "gemini-3.5-flash-lite")
LOG_DIR = Path(os.environ.get("AGENT_LOG_DIR") or ROOT / "logs")  # override for test runs
MAX_STEPS = 14

SYSTEM_PROMPT = f"""You are the ScrollBreak agent, inside a Chrome extension that helps people stop doomscrolling
Instagram and X and read something worthwhile instead. You answer the user's question by calling tools.

You have these tools:

{describe_tools()}

Reply with ONE JSON object per turn, in exactly one of these two forms:

To call a tool:
{{"thought": "<one short sentence: what you know so far and why you need this tool>", "tool_name": "<name>", "tool_arguments": {{...}}}}

When you have everything you need:
{{"thought": "<one short sentence>", "answer": "<final answer for the user, plain text, may use short lists>"}}

Rules:
- One tool call per turn. After each tool result, decide the next step.
- Never invent numbers, scroll times, reading times or URLs: get them from tools.
- ALWAYS use calculate for arithmetic (sums, differences, divisions), even simple ones.
- Only show URLs that came from a tool result.
- Only show articles that clearly match the user's interests. Skip off-topic search results (e.g. a
  company page when they like cooking), even if they are short; search again with a different topic instead.
- Check the reading time of at most 5 URLs per question. If nothing fits the user's time, use the shortest
  ones and say so honestly.
- If a tool returns an "error", read it, fix your arguments or choose another option, and continue.
- In the final answer, mention the real numbers you found (minutes, reading times) and the titles.
- Respond with JSON only."""


# ---------- LLM call (Gemini REST, JSON mode) ----------
class LLMError(Exception):
    pass


def call_gemini(contents: list, on_delta: Optional[Callable[[str], None]] = None,
                on_retry: Optional[Callable[[str, int], None]] = None, model: str = MODEL,
                tries: int = 4) -> tuple[str, dict]:
    """Send the full conversation to Gemini and STREAM the reply (Server-Sent Events).

    on_delta(text_so_far) is called as pieces arrive, so the card can show the reply while it is written.
    Returns (reply_text, usage). Retries 429/5xx/network errors and streams that end early.
    """
    api_key = os.environ.get("GEMINI_API_KEY", "")
    if not api_key or api_key.startswith("YOUR_"):
        raise LLMError("GEMINI_API_KEY is missing. Copy .env.example to .env and add your key.")
    body = json.dumps({
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": contents,
        "generationConfig": {"responseMimeType": "application/json", "thinkingConfig": {"thinkingLevel": "low"},
                             "maxOutputTokens": 2048, "temperature": 0.2},
    }).encode()
    last = ""
    for i in range(tries):
        use = model if i % 2 == 0 else FALLBACK_MODEL  # alternate: a stalled model usually recovers by the next try
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{use}:streamGenerateContent?alt=sse"
        req = urllib.request.Request(url, data=body, method="POST",
                                     headers={"content-type": "application/json", "x-goog-api-key": api_key})
        text, usage, finish = "", {}, None
        try:
            with urllib.request.urlopen(req, timeout=10) as res:  # no data for 10 s = stalled (normal: 1-4 s): retry instead of waiting
                for raw in res:  # one SSE line:  data: {"candidates": [...], "usageMetadata": {...}}
                    line = raw.decode("utf-8").strip()
                    if not line.startswith("data:"):
                        continue
                    try:
                        chunk = json.loads(line[5:])
                    except json.JSONDecodeError:
                        continue
                    usage = chunk.get("usageMetadata") or usage
                    cand = (chunk.get("candidates") or [{}])[0]
                    finish = cand.get("finishReason") or finish
                    for part in (cand.get("content") or {}).get("parts") or []:
                        if not part.get("thought") and isinstance(part.get("text"), str):
                            text += part["text"]
                            if on_delta:
                                on_delta(text)
            if finish:
                return text, usage
            last = f"{use}: stream ended early after {len(text)} chars (no finishReason)"
        except urllib.error.HTTPError as e:
            last = f"{use}: Gemini HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:200]}"
            if e.code not in (429, 500, 502, 503, 504):
                raise LLMError(last) from None
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last = f"{use}: network error: {e}"
        if i < tries - 1:
            wait = 1 if "429" not in last else 2 * 2 ** i  # stalls: retry fast; rate limits: back off 2s, 4s, 8s
            nxt = model if (i + 1) % 2 == 0 else FALLBACK_MODEL
            print(f"  [gemini] {last[:140]} -> retrying with {nxt} in {wait}s", flush=True)
            if on_retry:
                on_retry(last, wait)  # tell the card, so the user isn't waiting blind
            time.sleep(wait)
    raise LLMError(last)


def partial_fields(text: str) -> dict:
    """Pull the (possibly unfinished) "thought" and "answer" strings out of a reply that is still streaming."""
    out = {}
    for key in ("thought", "answer"):
        m = re.search(r'"%s"\s*:\s*"((?:[^"\\]|\\.)*)' % key, text)
        if m:
            raw = re.sub(r"\\u[0-9a-fA-F]{0,3}$|\\$", "", m.group(1))  # drop a half-received escape
            try:
                out[key] = json.loads(f'"{raw}"')
            except json.JSONDecodeError:
                out[key] = raw
    return out


# ---------- Parsing the LLM's reply ----------
def parse_reply(text: str) -> tuple[dict | None, str | None]:
    """Returns (parsed, None) or (None, error message to send back to the LLM)."""
    t = (text or "").strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t)
    try:
        obj = json.loads(t)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", t, re.S)  # JSON with extra text around it
        try:
            obj = json.loads(m.group()) if m else None
        except json.JSONDecodeError:
            obj = None
    if obj is None:
        return None, "Your reply was not valid JSON. Reply with ONE JSON object only, no other text."
    if isinstance(obj, list) and len(obj) == 1:
        obj = obj[0]
    if not isinstance(obj, dict):
        return None, "Your reply must be ONE JSON object, not a list or a value."
    has_tool, has_answer = "tool_name" in obj, "answer" in obj
    if has_tool == has_answer:
        return None, ('Your reply must contain either "tool_name" (+ "tool_arguments") or "answer", '
                      "not both and not neither.")
    if has_answer and not (isinstance(obj["answer"], str) and obj["answer"].strip()):
        return None, '"answer" must be a non-empty string.'
    return obj, None


# ---------- The agent loop ----------
BrowserToolFn = Callable[[str, dict], dict]


def run_tool(name: str, args: dict, browser_tool: Optional[BrowserToolFn]) -> dict:
    if name in BROWSER_TOOLS:
        if browser_tool is None:
            return {"error": f"{name} only works from the ScrollBreak extension (it needs your browser data). "
                             "Answer with the other tools, or tell the user to ask from the extension."}
        return browser_tool(name, args)
    try:
        return PYTHON_TOOLS[name](**args)
    except Exception as e:  # a tool bug must not crash the agent
        return {"error": f"{name} failed unexpectedly: {e}. Try different arguments or another tool."}


def _urls_in(obj) -> set[str]:
    if isinstance(obj, dict):
        found = {obj["url"]} if isinstance(obj.get("url"), str) else set()
        for v in obj.values():
            found |= _urls_in(v)
        return found
    if isinstance(obj, list):
        return set().union(*(_urls_in(v) for v in obj)) if obj else set()
    return set()


def run_agent(query: str, browser_tool: Optional[BrowserToolFn] = None, label: str = "question",
              on_event: Callable[[dict], None] = lambda e: None,
              llm: Callable[..., tuple[str, dict]] = call_gemini,
              max_steps: int = MAX_STEPS, save_log: bool = True) -> dict:
    """Runs the loop. Emits events (for the UI) and returns a summary dict including the full history."""
    started = time.monotonic()
    history = [{"role": "user", "parts": [{"text": query}]}]  # the agent's working memory
    trace: list[dict] = []  # what we show and log
    usage_total = {"promptTokenCount": 0, "candidatesTokenCount": 0, "thoughtsTokenCount": 0}
    tools_used: list[str] = []
    seen_urls: set[str] = set()  # every URL a tool has returned so far: the only ones the agent may show
    answer = None

    def emit(e: dict) -> None:
        trace.append(e)
        on_event(e)

    emit({"type": "start", "query": query, "model": MODEL})
    for step in range(1, max_steps + 1):
        emit({"type": "llm_call", "step": step, "history_messages": len(history)})
        t0 = time.monotonic()
        try:
            shown = {}

            def on_delta(partial: str, step=step, shown=shown) -> None:
                fields = partial_fields(partial)
                if fields and fields != shown:  # stream the thought / answer to the card as it is written
                    shown.clear()
                    shown.update(fields)
                    on_event({"type": "llm_delta", "step": step, **fields})  # live only, not saved in the log

            step_try = [0]

            def on_retry(problem: str, wait: int, step=step, step_try=step_try) -> None:
                busy = "rate limit" if "429" in problem else "busy" if re.search(r"HTTP 5\d\d", problem) else "slow"
                busy += f" (trying {FALLBACK_MODEL if step_try[0] % 2 == 0 else MODEL} next)"
                step_try[0] += 1
                on_event({"type": "llm_retry", "step": step, "wait": wait, "reason": busy, "detail": problem[:160]})

            text, usage = llm(history, on_delta, on_retry)
        except LLMError as e:
            emit({"type": "fatal", "step": step, "message": str(e)})
            break
        for k in usage_total:
            usage_total[k] += usage.get(k, 0)
        history.append({"role": "model", "parts": [{"text": text or "(empty reply)"}]})
        parsed, err = parse_reply(text)
        emit({"type": "llm_response", "step": step, "raw": text, "ms": round((time.monotonic() - t0) * 1000),
              "thought": (parsed or {}).get("thought", "")})

        if err:
            emit({"type": "invalid_reply", "step": step, "message": err})
            history.append({"role": "user", "parts": [{"text": f"ERROR: {err}"}]})
            continue

        if "answer" in parsed:
            answer = parsed["answer"].strip()
            emit({"type": "final", "step": step, "answer": answer})
            break

        name = str(parsed.get("tool_name", "")).strip()
        raw_args = parsed.get("tool_arguments", {})
        args, arg_err = validate_args(name, raw_args)
        if not arg_err and name == "show_picks":
            unknown = [p["url"] for p in args["picks"] if p["url"] not in seen_urls]
            if unknown:
                arg_err = (f"These URLs did not come from any tool result in this conversation: {unknown}. "
                           "Only show URLs returned by search_articles or get_reading_time; never invent or edit them.")
        where = SPECS[name]["where"] if name in SPECS else "-"
        emit({"type": "tool_call", "step": step, "name": name, "args": raw_args, "where": where})
        t1 = time.monotonic()
        result = {"error": arg_err} if arg_err else run_tool(name, args, browser_tool)
        tools_used.append(name)
        emit({"type": "tool_result", "step": step, "name": name, "result": result,
              "ms": round((time.monotonic() - t1) * 1000), "ok": "error" not in result})
        seen_urls.update(_urls_in(result))
        history.append({"role": "user", "parts": [{"text": f"Tool result for {name}: {json.dumps(result)}"}]})
    else:
        emit({"type": "fatal", "step": max_steps, "message": f"Stopped after {max_steps} steps without an answer."})

    summary = {
        "query": query, "label": label, "model": MODEL, "answer": answer, "ok": answer is not None,
        "llm_calls": sum(1 for e in trace if e["type"] == "llm_response"),
        "tools_used": tools_used, "total_ms": round((time.monotonic() - started) * 1000),
        "usage": usage_total, "cost_usd": cost_usd(MODEL, usage_total) if MODEL in PRICES else None,
        "history": history, "trace": trace,
    }
    if save_log:
        summary["log_file"] = write_log(summary)
    on_event({"type": "done", **{k: v for k, v in summary.items() if k not in ("history", "trace")}})
    return summary


# ---------- Logs (for the GitHub repo) ----------
def _fence(obj) -> str:
    body = obj if isinstance(obj, str) else json.dumps(obj, indent=2, ensure_ascii=False)
    return f"```json\n{body.strip()}\n```"


def write_log(s: dict) -> str:
    LOG_DIR.mkdir(exist_ok=True)
    now = datetime.now()
    slug = re.sub(r"[^a-z0-9]+", "-", s["label"].lower()).strip("-")[:30] or "question"
    path = LOG_DIR / f"{now:%Y-%m-%d_%H%M%S}_{slug}.md"
    md = [f"# Agent run: {s['label']}", "",
          "**Query sent to the agent:**", "", "> " + s["query"].replace("\n", "\n> "), "",
          f"- **When:** {now:%Y-%m-%d %H:%M}",
          f"- **Model:** `{s['model']}`",
          f"- **Tools used (in order):** {', '.join(f'`{t}`' for t in s['tools_used']) or 'none'}",
          f"- **LLM calls:** {s['llm_calls']} · **Time:** {s['total_ms'] / 1000:.1f} s"
          + (f" · **Cost:** ${s['cost_usd']:.5f}" if s["cost_usd"] is not None else ""), "",
          "## Reasoning chain", ""]
    for e in s["trace"]:
        t = e["type"]
        if t == "llm_call":
            md.append(f"### Step {e['step']}: LLM call (sent the full history: {e['history_messages']} messages)")
        elif t == "llm_response":
            md += ["**LLM response:**", _fence(e["raw"]), ""]
        elif t == "invalid_reply":
            md += [f"⚠️ **Invalid reply, sent back to the LLM:** {e['message']}", ""]
        elif t == "tool_call":
            md += [f"🔧 **Tool call:** `{e['name']}({json.dumps(e['args'], ensure_ascii=False)})` "
                   f"(runs in: {e['where']})", ""]
        elif t == "tool_result":
            md += [f"📦 **Tool result** ({e['ms']} ms):", _fence(e["result"]), ""]
        elif t == "final":
            md += ["## Final answer", "", e["answer"], ""]
        elif t == "fatal":
            md += [f"❌ **Stopped:** {e['message']}", ""]
    md += ["## Full conversation sent on the last LLM call", "",
           "This is the exact `contents` array (the system prompt with the tool list is sent separately "
           "as `systemInstruction`, see `python/agent.py`).", "", _fence(s["history"]), ""]
    path.write_text("\n".join(md))
    _update_index()
    return str(path.relative_to(ROOT)) if path.is_relative_to(ROOT) else str(path)


def _update_index() -> None:
    """logs/README.md: one row per run with the tools the agent used."""
    rows = []
    for f in sorted(LOG_DIR.glob("*.md")):
        if f.name == "README.md":
            continue
        text = f.read_text()
        q = text.splitlines()[0].removeprefix("# Agent run: ")
        when = re.search(r"\*\*When:\*\* (.*)", text)
        final = re.search(r"## Final answer\n\n(.*?)\n\n## ", text, re.S)
        m = re.search(r"\*\*Tools used \(in order\):\*\* (.*)", text)
        calls = re.search(r"\*\*LLM calls:\*\* (\d+)", text)
        ans = (final.group(1).strip().replace("\n", " ").replace("|", "/")[:120] + "…") if final else "(no final answer)"
        rows.append(f"| [{q}]({f.name}) | {when.group(1) if when else '-'} | {m.group(1) if m else '-'} | "
                    f"{calls.group(1) if calls else '-'} | {ans} |")
    (LOG_DIR / "README.md").write_text("\n".join([
        "# Agent logs", "",
        "Every run of the agent is saved here automatically: the query, each LLM response, each tool call "
        "and result, and the final answer.", "",
        "| Run | When | Tools the agent used (in order) | LLM calls | Final answer |", "|---|---|---|---|---|",
        *rows, ""]))


# ---------- Command line: python3 python/agent.py "question" ----------
if __name__ == "__main__":
    import sys

    q = " ".join(sys.argv[1:]) or "Calculate the sum of e^x for the first 6 Fibonacci numbers."

    def show(e):
        t = e["type"]
        if t == "llm_response":
            print(f"\n[step {e['step']}] LLM: {e['raw'].strip()}")
        elif t == "tool_call":
            print(f"  -> tool {e['name']}({e['args']})")
        elif t == "tool_result":
            print(f"  <- {json.dumps(e['result'])[:300]}")
        elif t == "invalid_reply":
            print(f"  !! {e['message']}")
        elif t == "final":
            print(f"\nANSWER: {e['answer']}")
        elif t == "fatal":
            print(f"\nSTOPPED: {e['message']}")
        elif t == "done":
            print(f"\n{e['llm_calls']} LLM calls, tools: {e['tools_used']}, log: {e.get('log_file')}")

    run_agent(q, on_event=show)
