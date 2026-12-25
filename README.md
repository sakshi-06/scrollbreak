# ScrollBreak

A Chrome extension that notices when you've spent 15+ minutes on Instagram or X/Twitter,
locks the feed for a short break, and has **Gemini Flash** pick something worth reading instead.

## 🤖 Session 3: the ScrollBreak agent
📺 **Demo video:** _YouTube link goes here_

No extra buttons: the agent runs **on the cards that appear on Instagram/X**. While it works, the card shows a
little animated buddy with one friendly line about the current step ("Hunting for reads about AI agents…"),
then streams the agent's message. The **full reasoning chain** (every LLM call, tool call and tool result) is
printed live in the server terminal and saved to [`logs/`](logs) for every run.

1. **Intention check (when you open Instagram or X).** Before the feed loads, a card asks
   *"What are you here for?"* The agent sets a **time window for this visit** based on your answer:
   - You name a time (*"just for 1 min"*, *"5 mins"*): exactly that, up to 30 minutes.
   - *"Reply to a message"*: about 3–5 minutes, enough for the task.
   - *"Just bored"*: a short 2–3-minute window (shorter still if you've already scrolled a lot today).
2. **Break coach (when the window or your daily limit runs out).** The feed locks for your break
   (at least 15 minutes, set by you) and the card shows reading links the agent found for
   **your interests** (set in the popup), each checked to fit the break: **at most 2**, nothing unrelated.
   After that break the normal rule applies: another break after every "Nudge me after" minutes of scrolling.
   - **No waiting:** the agent starts planning about 2 minutes *before* the lock, so the links are usually
     on the card the moment it opens. Gemini's replies **stream** onto the card while they're written.
   - The card stays until the break ends, even if you leave the tab or reload it. The agent's result is
     saved, so a reloaded tab shows it again instantly instead of running the agent again.

**How the loop works** ([`python/agent.py`](python/agent.py), same pattern as the class `10_full_agent.py`):
```
goal → LLM → tool call → tool result → LLM → tool call → tool result → … → LLM → final answer
```
Every LLM call sends the **whole conversation so far** (goal, every earlier reply, every tool result).
The LLM replies with one JSON object: `{"thought", "tool_name", "tool_arguments"}` or `{"thought", "answer"}`.
Bad JSON, unknown tools, wrong arguments, invented URLs and tool failures go back to the LLM as
**helpful error messages**, so it can fix its next step.

**Tools** ([`python/tools.py`](python/tools.py): name, described schema and error messages for each)

| Tool | Runs in | What it does that an LLM can't |
|---|---|---|
| `get_scroll_stats(days)` | extension | Your **real** minutes on Instagram/X per day (the LLM can't see your browser) |
| `search_articles(topic, limit)` | Python | **Live** Bing News + Hacker News results with real URLs (no invented links, no Wikipedia) |
| `get_reading_time(url)` | Python | **Downloads the page**, counts the words, works out the minutes to read |
| `calculate(expression)` | Python | **Exact math** with a safe evaluator (not `eval`) |
| `show_picks(picks)` | extension | **Puts the chosen articles on the card**; rejects any URL no tool returned |
| `set_session_limit(minutes)` | extension | **Monitoring**: keeps counting your scrolling and **locks the feed** when the window runs out |

**Examples and the tools the agent used** (every real run is listed in [`logs/README.md`](logs/README.md))

| Log | Trigger | What happened | Tools used |
|---|---|---|---|
| [intention check](logs/2026-12-25_223819_intention-check.md) | User typed *"just for 1 min"* | read today's minutes, set a 1-minute window (the time the user named) | `get_scroll_stats` → `set_session_limit` |
| [intention check](logs/2026-12-25_222736_intention-check.md) | User typed *"just for a minute"* (before the named-time rule) | read today's minutes, chose a short 3-minute window itself | `get_scroll_stats` → `set_session_limit` |
| [break coach](logs/2026-12-25_223906_break-coach.md) | The 1-minute window ran out on X | searched "AI agents"; the first two articles took **74.5** and **37.7 min**, too long for a 15-min break, so the agent checked two more (7.0 and 6.1 min) and showed those; then compared today with past days | `search_articles` → `get_reading_time` ×4 → `show_picks` → `get_scroll_stats` → `calculate` |
| [break coach](logs/2026-12-25_224548_break-coach.md) | Window ran out on Instagram | searched, measured 2 news articles (4.8 and 3.1 min), showed both | `search_articles` → `get_reading_time` ×2 → `show_picks` → `get_scroll_stats` |
| [break coach](logs/2026-12-25_222509_break-coach.md) | Window for *"Reply to a message"* ran out | 2 AI-agent news articles (4.2 and 3.8 min) | `search_articles` → `get_reading_time` ×2 → `show_picks` → `get_scroll_stats` |

In every log you can see the history grow by 2 messages per step (1 → 3 → 5 → … → 17): each LLM call gets
the goal plus every earlier reply and tool result.

**Run it**
```bash
python3 python/server.py      # the agent (local server on 127.0.0.1:8765, standard library only)
```
Reload the extension in `chrome://extensions`, then open Instagram or X. If the server isn't running,
the cards still work: the intention check just records your answer, and the lock card falls back to
the Session 2 single-call AI picks. The server only accepts requests from the extension, so websites
can't use it. A terminal version: `python3 python/agent.py "your question"` (no browser tools there).

## Features
- Counts only **active** time: the tab is focused and you've scrolled, clicked or typed in the last
  60 s, or a reel/video is playing. A tab left open in the background doesn't count.
- After every N minutes of scrolling ("Nudge me after every", default 15, Instagram + X combined), a full-screen card appears and pauses videos.
- **AI picks (Session 2):** Gemini gets your interests plus a list of candidate links (news articles for your interests from Bing News,
  live Hacker News stories, curated essays) and returns:
  - a short nudge message, **streamed onto the card word by word**
  - 3 picks, each with a one-line *why it fits you*
  - an offline idea for the break
- **Schema + validation:** the reply must be JSON matching `SUGGESTION_SCHEMA` in [`ai.js`](ai.js).
  `validateSuggestion()` checks every reply: fields, types, lengths, exactly 3 unique picks, and
  **every URL must come from the candidate list** (a schema can't check that). If validation fails,
  the model is asked **once more with the error messages**. If it fails again, or Gemini is down,
  the card falls back to the non-AI picks, so it always shows something.
- There is no "5 more minutes" button. The card says **"Try something else for 15 min first"** (breaks are at least 15 min) with a
  countdown. Instagram and X stay locked in every tab until it ends.
- Toolbar badge shows minutes scrolled today. The popup shows stats and settings: limit, break length,
  interests, intention check on/off, AI on/off and model.

## Setup
1. **Add your Gemini key** (free at [aistudio.google.com](https://aistudio.google.com)):
   ```bash
   cp config.example.js config.js   # used by the extension
   cp .env.example .env             # used by the Python benchmark
   ```
   Paste your key into both files. **Both are in `.gitignore` and must never be committed.**
2. **Turn on the secret guard** (blocks any commit that contains a key):
   ```bash
   git config core.hooksPath .githooks
   ```
3. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose this folder.
4. Open the popup, add your interests, then scroll Instagram or X.

Demo tip: set "Nudge me after" to 1 min (or click **Preview nudge**). Watch the AI calls in
`chrome://extensions` → ScrollBreak → **service worker** console.

## Benchmark and tests (Python)
The extension has to be JavaScript (that's all Chrome runs). The AI logic is also ported to
**Python** in [`python/`](python), and the benchmark runs in Python. Standard library only, nothing to install.
```bash
python3 -m unittest discover python -v   # offline validator tests + check that ai.py matches ai.js
python3 python/bench.py                  # runs bench/tasks.json on two models and writes RESULTS.md
MODELS=gemini-3.8-flash,gemini-3.1-flash-lite python3 python/bench.py   # other models
```
`python/test_ai.py` compares the prompt, schema and limits in `ai.py` against `ai.js`, so the
benchmarked Python code and the extension's JavaScript can't drift apart.
The 12 baseline tasks in [`bench/tasks.json`](bench/tasks.json) cover clear matches, single-match
needles, empty interests, a 3-candidate pool, Hindi input, a prompt-injection attempt and tricky
JSON escaping. Results: **[RESULTS.md](RESULTS.md)**.

## Files
| File | What it does |
|---|---|
| `python/agent.py` | The agent loop, system prompt, reply parser, Markdown logs |
| `python/tools.py` | The 6 tools: schemas, argument checks, helpful errors |
| `python/server.py` | Local server: the extension sends goals here and runs the browser tools it asks for |
| `logs/` | Saved agent runs (LLM logs) for the assignment |
| `ai.js` | Prompt, JSON schema, streaming Gemini client, validator, one-retry logic, cost calculation (used by the extension) |
| `python/ai.py` | The same AI logic in Python (used by the benchmark and future Python work) |
| `python/bench.py` | Benchmark runner: writes `RESULTS.md` |
| `python/test_ai.py`, `python/test_agent.py` | Tests: validator, parity with `ai.js`, tools, agent loop (fake LLM) |
| `background.js` | Time tracking, break lock, agent client + browser tools, Session 2 fallback |
| `content.js` | The intention card and lock card on Instagram/X: animated buddy while loading, streamed message, picks |
| `popup.*` | Stats and settings |
| `bench/` | Baseline tasks, notes, raw results |
| `test/` | JavaScript validator tests (`node --test test/`) |
| `config.example.js`, `.env.example` | Key templates (the real `config.js` / `.env` are git-ignored) |
| `.githooks/pre-commit` | Refuses commits containing API keys |

## Security note
Like any browser extension that calls an API directly, the key in `config.js` is readable by anyone
who has your local copy of the extension. That's fine for personal use; a public release would
route calls through a small server that holds the key.
