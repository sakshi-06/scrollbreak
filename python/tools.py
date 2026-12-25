"""ScrollBreak agent tools.

Six tools, each with a clear name, a described schema and helpful error messages.

  Runs in Python (this file):
    search_articles(topic, limit)     live news + blog search (Bing News, Hacker News): real links, no Wikipedia
    get_reading_time(url)             downloads the page, counts words, returns minutes to read
    calculate(expression)             exact math (a safe evaluator, not eval)

  Runs inside the Chrome extension (background.js), because only the browser has this data:
    get_scroll_stats(days)            your real minutes on Instagram / X per day
    set_session_limit(minutes)        continuous monitoring: locks the feed after N more minutes of scrolling
    show_picks(picks)                 puts the agent's chosen articles on the card

Every tool returns a dict. On failure it returns {"error": "...what went wrong and how to fix it..."}
so the LLM can read the message and try again with better arguments.
"""

from __future__ import annotations

import ast
import html
import ipaddress
import json
import math
import operator
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

USER_AGENT = "ScrollBreak-Agent/1.0 (student project)"
WORDS_PER_MINUTE = 230  # average adult silent-reading speed

# ---------- Tool specs (shown to the LLM in the system prompt) ----------
# `where` says who runs the tool: "python" (this server) or "browser" (the extension).
TOOL_SPECS = [
    {
        "name": "get_scroll_stats",
        "where": "browser",
        "description": "Get the user's REAL time spent on Instagram and X (Twitter), as tracked by the "
                       "ScrollBreak extension, for today and the previous days. Use this whenever the question "
                       "is about how much the user scrolled. Never guess these numbers.",
        "parameters": {
            "days": {"type": "integer", "description": "How many days to include, counting today. 1 = today only.",
                     "required": False, "default": 7, "min": 1, "max": 30},
        },
        "returns": "{today, days: [{date, instagram_min, x_min, total_min, tracked}], total_min, "
                   "tracked_days, nudge_after_min}",
        "example": {"days": 7},
    },
    {
        "name": "search_articles",
        "where": "python",
        "description": "Search live news and blog articles (Bing News and Hacker News) about a topic. Returns "
                       "real titles and URLs from many websites. Use this instead of recommending links from memory.",
        "parameters": {
            "topic": {"type": "string", "description": "What to search for, e.g. 'bread baking'.",
                      "required": True, "max_len": 100},
            "limit": {"type": "integer", "description": "How many results per source.", "required": False,
                      "default": 4, "min": 1, "max": 8},
        },
        "returns": "{topic, results: [{title, url, source, info}]}",
        "example": {"topic": "bread baking", "limit": 4},
    },
    {
        "name": "get_reading_time",
        "where": "python",
        "description": f"Download a web page, count the words in its readable text and return how many minutes "
                       f"it takes to read at {WORDS_PER_MINUTE} words per minute. Use this to check whether an "
                       f"article fits the user's free time. Call it once per URL.",
        "parameters": {
            "url": {"type": "string", "description": "Full http(s) URL of the article, copied exactly from a "
                                                     "search_articles result.", "required": True, "max_len": 500},
        },
        "returns": "{url, title, words, minutes}",
        "example": {"url": "https://www.example-food-blog.com/how-bread-rises"},
    },
    {
        "name": "calculate",
        "where": "python",
        "description": "Evaluate a math expression exactly. ALWAYS use this for arithmetic instead of doing it in "
                       "your head. Supports + - * / // % **, parentheses, and the functions "
                       "sqrt exp log log10 floor ceil round abs min max sum, constants pi and e, and lists like "
                       "[1, 2, 3] inside sum/min/max.",
        "parameters": {
            "expression": {"type": "string", "description": "Python-style math, e.g. '(214 - 30) / 8.5'.",
                           "required": True, "max_len": 300},
        },
        "returns": "{expression, result}",
        "example": {"expression": "sum([exp(x) for x in [1, 1, 2, 3, 5, 8]])"},
    },
    {
        "name": "show_picks",
        "where": "browser",
        "description": "Show your chosen articles on the user's card (the screen that covers Instagram/X), as "
                       "clickable links. Call it as soon as you have good picks. Every url must come from an "
                       "earlier tool result in this conversation (search_articles or get_reading_time).",
        "parameters": {
            "picks": {"type": "array", "description": "1 or 2 items, each {url, title, minutes, why}: minutes = "
                                                      "reading time from get_reading_time (omit if unknown), why = "
                                                      "one sentence on why it fits the user.", "required": True},
        },
        "returns": "{shown, status}",
        "example": {"picks": [{"url": "https://www.example-food-blog.com/how-bread-rises", "title": "How bread rises", "minutes": 4.2,
                               "why": "A short read on how bread rises, for someone who loves baking."}]},
    },
    {
        "name": "set_session_limit",
        "where": "browser",
        "description": "Monitoring: give the user a time window for this visit. The extension keeps counting their "
                       "active scrolling, and when this many more minutes have passed the feed LOCKS and the break "
                       "starts (with your reading suggestions). After that, their normal daily limit applies again.",
        "parameters": {
            "minutes": {"type": "integer", "description": "Minutes of scrolling allowed from now before the feed "
                                                         "locks. Usually 2-10.", "required": True, "min": 1, "max": 30},
        },
        "returns": "{minutes, locks_at_min, today_min, status}",
        "example": {"minutes": 5},
    },
]
SPECS = {s["name"]: s for s in TOOL_SPECS}
BROWSER_TOOLS = {s["name"] for s in TOOL_SPECS if s["where"] == "browser"}


def describe_tools() -> str:
    """Tool list for the system prompt."""
    out = []
    for i, s in enumerate(TOOL_SPECS, 1):
        params = []
        for name, p in s["parameters"].items():
            bits = [p["type"], "required" if p["required"] else f"optional, default {p.get('default')}"]
            if "min" in p:
                bits.append(f"{p['min']}-{p['max']}")
            params.append(f"     - {name} ({', '.join(bits)}): {p['description']}")
        out.append(f"{i}. {s['name']}\n   {s['description']}\n   Arguments:\n" + "\n".join(params) +
                   f"\n   Returns: {s['returns']}\n   Example: {json.dumps({'tool_name': s['name'], 'tool_arguments': s['example']})}")
    return "\n\n".join(out)


def usage_hint(name: str) -> str:
    s = SPECS[name]
    args = ", ".join(f"{k}: {v['type']}{'' if v['required'] else ' (optional)'}" for k, v in s["parameters"].items())
    return f"{name}({args}). Example: {json.dumps(s['example'])}"


def validate_args(name: str, args) -> tuple[dict | None, str | None]:
    """Check arguments against the tool's schema. Returns (clean_args, None) or (None, helpful_error)."""
    if name not in SPECS:
        return None, f'Unknown tool "{name}". Available tools: {", ".join(SPECS)}.'
    if args is None:
        args = {}
    if not isinstance(args, dict):
        return None, f"tool_arguments must be a JSON object. Usage: {usage_hint(name)}"
    spec = SPECS[name]["parameters"]
    unknown = [k for k in args if k not in spec]
    if unknown:
        return None, f"Unknown argument(s) {unknown} for {name}. Usage: {usage_hint(name)}"
    clean = {}
    for key, p in spec.items():
        if key not in args or args[key] is None or args[key] == "":
            if p["required"]:
                return None, f'Missing required argument "{key}" ({p["description"]}). Usage: {usage_hint(name)}'
            clean[key] = p.get("default")
            continue
        v = args[key]
        if p["type"] == "integer":
            if isinstance(v, str) and re.fullmatch(r"\s*-?\d+\s*", v):
                v = int(v)  # forgive "7" instead of 7
            if isinstance(v, float) and v.is_integer():
                v = int(v)
            if not isinstance(v, int) or isinstance(v, bool):
                return None, f'"{key}" must be a whole number, got {json.dumps(v)}. Usage: {usage_hint(name)}'
            if not p["min"] <= v <= p["max"]:
                return None, f'"{key}" must be between {p["min"]} and {p["max"]}, got {v}.'
        elif p["type"] == "array":
            v, err = _check_picks(v)
            if err:
                return None, f"{err} Usage: {usage_hint(name)}"
        elif p["type"] == "string":
            if not isinstance(v, str) or not v.strip():
                return None, f'"{key}" must be a non-empty string. Usage: {usage_hint(name)}'
            v = v.strip()
            if len(v) > p["max_len"]:
                return None, f'"{key}" is too long ({len(v)} chars, max {p["max_len"]}).'
        clean[key] = v
    if "url" in clean and not re.match(r"^https?://[^\s/]+\.[^\s]+$", clean["url"]):
        return None, (f'"url" must be a full web address starting with http:// or https://, got '
                      f'{json.dumps(clean["url"])}. Copy it exactly from a search_articles result.')
    return clean, None


def _check_picks(v) -> tuple[list | None, str | None]:
    if not isinstance(v, list) or not 1 <= len(v) <= 2:
        return None, '"picks" must be a list of 1 or 2 items (show only the best ones).'
    out = []
    for i, p in enumerate(v):
        if not isinstance(p, dict):
            return None, f"picks[{i}] must be an object with url, title, minutes, why."
        extra = [k for k in p if k not in ("url", "title", "minutes", "why")]
        if extra:
            return None, f"picks[{i}] has unknown field(s) {extra}; allowed: url, title, minutes, why."
        url, title, why = p.get("url"), p.get("title"), p.get("why")
        if not isinstance(url, str) or not re.match(r"^https?://[^\s/]+\.[^\s]+$", url.strip()):
            return None, f"picks[{i}].url must be a full http(s) URL from a tool result."
        if _blocked(url.strip()):
            return None, f"picks[{i}] is a Wikipedia page; the user wants real articles. Pick a news or blog article."
        if not isinstance(title, str) or not title.strip() or len(title) > 160:
            return None, f"picks[{i}].title must be a non-empty string of at most 160 characters."
        if not isinstance(why, str) or not why.strip() or len(why) > 200:
            return None, f"picks[{i}].why must be one sentence of at most 200 characters."
        minutes = p.get("minutes")
        if minutes is not None and (isinstance(minutes, bool) or not isinstance(minutes, (int, float)) or minutes < 0):
            return None, f"picks[{i}].minutes must be a number (the reading time) or left out."
        out.append({"url": url.strip(), "title": title.strip(), "why": why.strip(),
                    **({"minutes": minutes} if minutes is not None else {})})
    if len({p["url"] for p in out}) != len(out):
        return None, "picks contains the same url twice; choose different articles."
    return out, None


# ---------- HTTP helpers (with protection against fetching local/private addresses) ----------
def _check_public_host(url: str) -> None:
    host = urllib.parse.urlsplit(url).hostname
    if not host:
        raise ValueError("URL has no host name.")
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        raise ValueError(f'Could not find the website "{host}". Check the URL is spelled correctly.') from None
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise ValueError(f'"{host}" is a local/private address; only public websites can be fetched.')


class _SafeRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _check_public_host(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_opener = urllib.request.build_opener(_SafeRedirect)


def _get(url: str, timeout: float = 10, max_bytes: int = 3_000_000) -> tuple[bytes, str]:
    _check_public_host(url)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "text/html,application/json,*/*"})
    with _opener.open(req, timeout=timeout) as res:
        return res.read(max_bytes), res.headers.get("Content-Type", "")


def _get_json(url: str, timeout: float = 10):
    body, _ = _get(url, timeout)
    return json.loads(body.decode("utf-8"))


def _fetch_error(e: Exception, url: str) -> str:
    if isinstance(e, urllib.error.HTTPError):
        hint = {404: "the page does not exist", 403: "the site blocks automated readers",
                429: "the site is rate-limiting us"}.get(e.code, "the site returned an error")
        return f"Could not open {url}: HTTP {e.code} ({hint}). Try a different URL from the search results."
    if isinstance(e, (TimeoutError, socket.timeout)):
        return f"Timed out loading {url}. Try a different URL."
    if isinstance(e, ValueError):
        return str(e)
    return f"Could not open {url}: {e}. Try a different URL."


# ---------- Python tools ----------
BLOCKED_DOMAINS = ("wikipedia.org", "wikimedia.org", "wiktionary.org")  # the user wants real articles, not encyclopedia pages


def _blocked(url: str) -> bool:
    host = (urllib.parse.urlsplit(url).hostname or "").lower()
    return any(host == d or host.endswith("." + d) for d in BLOCKED_DOMAINS)


def _bing_news(topic: str, limit: int) -> list[dict]:
    """Bing News RSS: current articles from many publishers, for any topic, no API key."""
    body, _ = _get(f"https://www.bing.com/news/search?q={urllib.parse.quote(topic)}&format=rss")
    out = []
    for item in re.findall(r"<item>(.*?)</item>", body.decode("utf-8", "replace"), re.S):
        def tag(name):
            m = re.search(rf"<{name}>(.*?)</{name}>", item, re.S)
            return html.unescape(m.group(1)).strip() if m else ""
        link = tag("link")
        real = urllib.parse.parse_qs(urllib.parse.urlsplit(link).query).get("url", [link])[0]  # unwrap Bing's redirect
        if not real.startswith("http") or _blocked(real):
            continue
        publisher = tag("News:Source") or (urllib.parse.urlsplit(real).hostname or "").removeprefix("www.")
        out.append({"title": tag("title"), "url": real, "source": publisher,
                    "info": (tag("pubDate")[:16] + " · " + re.sub(r"<[^>]+>", "", tag("description")))[:150]})
        if len(out) >= limit:
            break
    return out


def search_articles(topic: str, limit: int = 4) -> dict:
    results, problems = [], []
    try:
        results += _bing_news(topic, limit)
    except Exception as e:
        problems.append(f"news search failed ({e})")
    try:
        data = _get_json(f"https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage={limit}&query={urllib.parse.quote(topic)}")
        for h in data.get("hits", []):
            if h.get("url") and h.get("title") and not _blocked(h["url"]):
                results.append({"title": h["title"], "url": h["url"], "source": "Hacker News",
                                "info": f"{h.get('points', 0)} points, {(h.get('created_at') or '')[:10]}"})
    except Exception as e:
        problems.append(f"Hacker News search failed ({e})")
    if not results:
        msg = "No articles found for " + json.dumps(topic) + "."
        if problems:
            msg += " " + "; ".join(problems) + "."
        return {"error": msg + " Try a shorter or more general topic, e.g. 'cooking' instead of 'quick vegan "
                               "weeknight cooking tips'."}
    out = {"topic": topic, "results": results}
    if problems:
        out["warnings"] = problems
    return out


def _wikipedia_text(url: str) -> tuple[str, str] | None:
    m = re.match(r"^https?://en\.(?:m\.)?wikipedia\.org/wiki/([^?#]+)", url)
    if not m:
        return None
    title = urllib.parse.unquote(m.group(1)).replace("_", " ")
    data = _get_json("https://en.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&redirects=1"
                     "&format=json&titles=" + urllib.parse.quote(title))
    page = next(iter(data.get("query", {}).get("pages", {}).values()), {})
    if "missing" in page:
        raise ValueError(f'Wikipedia has no article called "{title}". Use a URL from search_articles.')
    return page.get("title", title), page.get("extract", "")


def _html_to_text(raw: str) -> tuple[str, str]:
    t = re.search(r"<title[^>]*>(.*?)</title>", raw, re.I | re.S)
    title = html.unescape(t.group(1)).strip() if t else ""
    raw = re.sub(r"(?is)<(script|style|noscript|nav|header|footer|aside|form|svg)\b.*?</\1>", " ", raw)
    text = html.unescape(re.sub(r"(?s)<[^>]+>", " ", raw))
    return title, text


def get_reading_time(url: str) -> dict:
    try:
        wiki = _wikipedia_text(url)
        if wiki:
            title, text = wiki
        else:
            body, ctype = _get(url)
            if "html" not in ctype and "text" not in ctype:
                return {"error": f"{url} is not a web page (content type {ctype or 'unknown'}). "
                                 "Pick an article URL instead."}
            title, text = _html_to_text(body.decode("utf-8", "replace"))
    except Exception as e:
        return {"error": _fetch_error(e, url)}
    words = len(re.findall(r"\w+", text))
    if words < 80:
        return {"error": f"Only {words} readable words found at {url}; the page probably needs JavaScript or "
                         "is behind a login. Try a different URL."}
    return {"url": url, "title": title[:150], "words": words, "minutes": round(words / WORDS_PER_MINUTE, 1)}


# Safe calculator: walks the expression tree and only allows numbers, arithmetic and a few math functions.
_OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul, ast.Div: operator.truediv,
        ast.FloorDiv: operator.floordiv, ast.Mod: operator.mod, ast.Pow: operator.pow,
        ast.USub: operator.neg, ast.UAdd: operator.pos}
_FUNCS = {"sqrt": math.sqrt, "exp": math.exp, "log": math.log, "log10": math.log10, "floor": math.floor,
          "ceil": math.ceil, "round": round, "abs": abs, "min": min, "max": max, "sum": sum}
_CONSTS = {"pi": math.pi, "e": math.e}


def _eval(node, env):
    if isinstance(node, ast.Expression):
        return _eval(node.body, env)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return node.value
    if isinstance(node, ast.Name):
        if node.id in env:
            return env[node.id]
        if node.id in _CONSTS:
            return _CONSTS[node.id]
        raise ValueError(f'Unknown name "{node.id}"')
    if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
        a, b = _eval(node.left, env), _eval(node.right, env)
        if isinstance(node.op, ast.Pow) and (abs(b) > 1000 or abs(a) > 1e100):
            raise ValueError("Exponent too large")
        return _OPS[type(node.op)](a, b)
    if isinstance(node, ast.UnaryOp) and type(node.op) in _OPS:
        return _OPS[type(node.op)](_eval(node.operand, env))
    if isinstance(node, (ast.List, ast.Tuple)):
        if len(node.elts) > 1000:
            raise ValueError("List too long")
        return [_eval(x, env) for x in node.elts]
    if isinstance(node, (ast.ListComp, ast.GeneratorExp)) and len(node.generators) == 1:
        g = node.generators[0]
        if not isinstance(g.target, ast.Name) or g.ifs:
            raise ValueError("Only simple comprehensions like [exp(x) for x in [1, 2, 3]] are allowed")
        items = _eval(g.iter, env)
        return [_eval(node.elt, {**env, g.target.id: v}) for v in items]
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in _FUNCS and not node.keywords:
        return _FUNCS[node.func.id](*[_eval(a, env) for a in node.args])
    raise ValueError(f"Unsupported syntax: {ast.dump(node)[:60]}")


def calculate(expression: str) -> dict:
    try:
        result = _eval(ast.parse(expression, mode="eval"), {})
    except ZeroDivisionError:
        return {"error": f"Division by zero in {json.dumps(expression)}."}
    except (SyntaxError, ValueError, TypeError, OverflowError) as e:
        return {"error": f"Could not calculate {json.dumps(expression)}: {e}. Use numbers, + - * / // % **, "
                         "parentheses and sqrt/exp/log/log10/floor/ceil/round/abs/min/max/sum, "
                         "e.g. '(214 - 30) / 8.5' or 'sum([8.5, 14.2, 6])'."}
    if isinstance(result, float):
        result = round(result, 6)
    return {"expression": expression, "result": result}


PYTHON_TOOLS = {"search_articles": search_articles, "get_reading_time": get_reading_time, "calculate": calculate}
