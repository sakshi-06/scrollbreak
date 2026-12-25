"""Baseline benchmark: runs every task in bench/tasks.json on each model and writes RESULTS.md.

    python3 python/bench.py                                   # default models
    MODELS=gemini-3.8-flash python3 python/bench.py           # any model(s), comma-separated

Uses the same prompt, schema, validator and retry logic as the extension (python/ai.py mirrors
../ai.js; test_ai.py checks they match). The API key comes from .env (git-ignored).
"""

from __future__ import annotations

import json
import os
import statistics
import sys
import time
from datetime import datetime, timezone

from ai import PRICES, get_ai_suggestions
from env import ROOT, load_env

load_env()
MODELS = [m.strip() for m in os.environ.get("MODELS", "gemini-3.5-flash-lite,gemini-3.1-flash-lite").split(",")]
PAUSE_S = float(os.environ.get("PAUSE_MS", 1500)) / 1000  # stay under free-tier rate limits
API_KEY = os.environ.get("GEMINI_API_KEY", "")
if not API_KEY or API_KEY.startswith("YOUR_"):
    sys.exit("Missing GEMINI_API_KEY. Copy .env.example to .env and add your key.")

spec = json.loads((ROOT / "bench" / "tasks.json").read_text())
pool, tasks = spec["pool"], spec["tasks"]


def candidates_for(task: dict) -> list[dict]:
    ids = list(pool) if task["candidates"] == "all" else task["candidates"]
    return [pool[i] for i in ids]


def check_expectation(task: dict, data: dict) -> tuple[bool, str]:
    """Task-level success: reply passed validation AND (if the task has an expectation) picked the right links."""
    exp = task.get("expect")
    if not exp:
        return True, "validity only"
    want = {pool[i]["url"] for i in exp["anyOf"]}
    hits = sum(1 for p in data["picks"] if p["url"] in want)
    return hits >= exp["min"], f"{hits}/{exp['min']} expected picks"


runs: list[dict] = []
for model in MODELS:
    print(f"\n=== {model} ===")
    for task in tasks:
        transport_retries = 0

        def on_event(e: dict) -> None:
            global transport_retries
            if e["type"] == "transport_retry":
                transport_retries += 1

        rec: dict = {"model": model, "task": task["id"]}
        try:
            r = get_ai_suggestions(API_KEY, {**task["input"], "candidates": candidates_for(task)}, model=model,
                                   on_event=on_event, timeout_s=60, transport_tries=4)
            met, note = check_expectation(task, r["data"]) if r["ok"] else (False, "invalid reply")
            rec.update(
                valid_final=r["ok"], success=r["ok"] and met, expectation=note,
                first_try_json=r["first_try_json"], first_try_valid=r["first_try_valid"], attempts=r["attempts"],
                first_errors=r["first_errors"], final_errors=r["errors"], ttft_ms=r["ttft_ms"],
                total_ms=r["total_ms"], usage=r["usage"], cost_usd=r["cost_usd"],
                picks=[p["url"] for p in r["data"]["picks"]] if r["data"] else [],
            )
        except Exception as e:  # request failed even after backoff, or a fatal API error
            rec.update(valid_final=False, success=False, expectation="request failed", first_try_json=False,
                       first_try_valid=False, attempts=0, error=str(e)[:200], ttft_ms=None, total_ms=None,
                       cost_usd=0.0)
        rec["transport_retries"] = transport_retries
        runs.append(rec)
        total = rec["total_ms"] if rec["total_ms"] is not None else "-"
        print(f"{'PASS' if rec['success'] else 'FAIL'}  {task['id']:<14} attempts={rec['attempts']} "
              f"firstTryValid={rec['first_try_valid']} {total}ms ${rec['cost_usd']:.5f} {rec['expectation']}"
              + (f" ERROR {rec['error']}" if rec.get("error") else ""))
        time.sleep(PAUSE_S)


# ---------- Summaries ----------
def pct(n: int, d: int) -> str:
    return f"{round(100 * n / d)}%" if d else "-"


def median(xs: list) -> float | None:
    nums = [x for x in xs if isinstance(x, (int, float))]
    return statistics.median(nums) if nums else None


def secs(ms: float | None) -> str:
    return "-" if ms is None else f"{ms / 1000:.2f} s"


summary = []
for model in MODELS:
    rs = [r for r in runs if r["model"] == model]
    n = len(rs)
    cost = sum(r["cost_usd"] for r in rs)
    summary.append({
        "model": model, "n": n,
        "success": sum(r["success"] for r in rs),
        "valid_final": sum(r["valid_final"] for r in rs),
        "first_try_json": sum(r["first_try_json"] for r in rs),
        "first_try_valid": sum(r["first_try_valid"] for r in rs),
        "retried": sum(r["attempts"] == 2 for r in rs),
        "failed_requests": sum(r["attempts"] == 0 for r in rs),
        "transport_retries": sum(r["transport_retries"] for r in rs),
        "median_ttft": median([r["ttft_ms"] for r in rs]),
        "median_total": median([r["total_ms"] for r in rs]),
        "cost": cost, "cost_per_task": cost / n if n else 0,
    })

date = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")
md = ["# ScrollBreak: model benchmark results", "",
      f"Run: {date} UTC · {len(tasks)} tasks per model · same prompt, schema, validator and retry for every model "
      f"· runner: Python (`python/bench.py`).", "",
      "## Summary", "",
      "| Model | Success | Valid JSON (1st try) | Schema-valid (1st try) | Valid after ≤1 retry | "
      "Median latency (first token) | Median latency (total) | Cost (all tasks) | Cost / task |",
      "|---|---|---|---|---|---|---|---|---|"]
for s in summary:
    md.append(f"| `{s['model']}` | {s['success']}/{s['n']} ({pct(s['success'], s['n'])}) | "
              f"{pct(s['first_try_json'], s['n'])} | {pct(s['first_try_valid'], s['n'])} | "
              f"{pct(s['valid_final'], s['n'])} | {secs(s['median_ttft'])} | {secs(s['median_total'])} | "
              f"${s['cost']:.5f} | ${s['cost_per_task']:.6f} |")
prices = "; ".join(f"`{m}` ${p['input']} in / ${p['output']} out per 1M" for m, p in PRICES.items())
md += ["", "**Columns**", "",
       "- **Success**: the final reply passed validation *and* picked the expected link(s) for that task "
       "(see `bench/tasks.json`).",
       "- **Valid JSON (1st try)**: the first reply parsed as JSON.",
       "- **Schema-valid (1st try)**: the first reply also passed every check in `validate_suggestion()` "
       "(fields, types, lengths, exactly 3 unique picks, every URL from the candidate list).",
       "- **Valid after ≤1 retry**: valid after the single retry that includes the validation errors.",
       "- **Latency**: wall-clock time including any retries. First token = time until streamed text started arriving.",
       f"- **Cost**: tokens × Gemini API paid-tier price ({prices}). On the free tier the actual charge is $0.",
       "", "**Reliability notes**", ""]
for s in summary:
    t = s["transport_retries"]
    md.append(f"- `{s['model']}`: {s['retried']} task(s) needed the validation retry, {s['failed_requests']} "
              f"request(s) failed outright, {t} transport retr{'y' if t == 1 else 'ies'} "
              f"(HTTP 429/5xx/timeouts) were absorbed by backoff.")
md += ["", "## Per-task results", "",
       "| Task | Model | Success | Attempts | 1st-try errors | Total latency | Cost | Check |",
       "|---|---|---|---|---|---|---|---|"]
for r in runs:
    errs = f"request failed: {r['error']}" if r.get("error") else "; ".join(r.get("first_errors") or [])
    errs = errs.replace("|", "\\|")[:140] or "-"
    md.append(f"| {r['task']} | `{r['model']}` | {'✅' if r['success'] else '❌'} | {r['attempts']} | {errs} | "
              f"{secs(r['total_ms'])} | ${r['cost_usd']:.5f} | {r['expectation']} |")
md.append("")
notes = ROOT / "bench" / "notes.md"
if notes.exists():
    md += [notes.read_text().strip(), ""]
md += ["Raw data for this run: `bench/results/latest.json`. Re-run with `python3 python/bench.py`.", ""]

(ROOT / "bench" / "results").mkdir(parents=True, exist_ok=True)
(ROOT / "bench" / "results" / "latest.json").write_text(
    json.dumps({"date": date, "models": MODELS, "summary": summary, "runs": runs}, indent=2))
(ROOT / "RESULTS.md").write_text("\n".join(md))
print("\nWrote RESULTS.md and bench/results/latest.json\n")
for s in summary:
    print(f"{s['model']:<24} success {s['success']}/{s['n']}  json1st {pct(s['first_try_json'], s['n'])}  "
          f"valid1st {pct(s['first_try_valid'], s['n'])}  medianTotal {secs(s['median_total'])}  cost ${s['cost']:.5f}")
