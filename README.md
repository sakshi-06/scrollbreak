# ScrollBreak

A Chrome extension that notices when you've spent 15+ minutes on Instagram or X/Twitter,
locks the feed for a short break, and has **Gemini Flash** pick something worth reading instead.

## Features
- Counts only **active** time: the tab is focused and you've scrolled, clicked or typed in the last
  60 s, or a reel/video is playing. A tab left open in the background doesn't count.
- After the limit (default 15 min/day, Instagram + X combined), a full-screen card appears and pauses videos.
- **AI picks (Session 2):** Gemini gets your interests plus a list of candidate links (your reading list,
  live Hacker News stories, curated essays) and returns:
  - a short nudge message, **streamed onto the card word by word**
  - 3 picks, each with a one-line *why it fits you*
  - an offline idea for the break
- **Schema + validation:** the reply must be JSON matching `SUGGESTION_SCHEMA` in [`ai.js`](ai.js).
  `validateSuggestion()` checks every reply: fields, types, lengths, exactly 3 unique picks, and
  **every URL must come from the candidate list** (a schema can't check that). If validation fails,
  the model is asked **once more with the error messages**. If it fails again, or Gemini is down,
  the card falls back to the non-AI picks, so it always shows something.
- There is no "5 more minutes" button. The card says **"Try something else for 5 min first"** with a
  countdown. Instagram and X stay locked in every tab until it ends.
- Toolbar badge shows minutes scrolled today. The popup shows stats and settings: limit, break length,
  reading list, interests, AI on/off and model.

## Setup
1. **Add your Gemini key** (free at [aistudio.google.com](https://aistudio.google.com)):
   ```bash
   cp config.example.js config.js   # used by the extension
   cp .env.example .env             # used by the benchmark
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

## Benchmark
```bash
npm test        # offline validator tests (no API calls)
npm run bench   # runs bench/tasks.json on two models and writes RESULTS.md
```
The 12 baseline tasks in [`bench/tasks.json`](bench/tasks.json) cover clear matches, single-match
needles, empty interests, a 3-candidate pool, Hindi input, a prompt-injection attempt and tricky
JSON escaping. Results: **[RESULTS.md](RESULTS.md)**.

## Files
| File | What it does |
|---|---|
| `ai.js` | Prompt, JSON schema, streaming Gemini client, validator, one-retry logic, cost calculation (shared by extension and benchmark) |
| `background.js` | Time tracking, break lock, AI "coach" port that streams to the card |
| `content.js` | The lock card on Instagram/X |
| `popup.*` | Stats and settings |
| `bench/` | Baseline tasks and benchmark runner |
| `test/` | Validator unit tests |
| `config.example.js`, `.env.example` | Key templates (the real `config.js` / `.env` are git-ignored) |
| `.githooks/pre-commit` | Refuses commits containing API keys |

## Security note
Like any browser extension that calls an API directly, the key in `config.js` is readable by anyone
who has your local copy of the extension. That's fine for personal use; a public release would
route calls through a small server that holds the key.
