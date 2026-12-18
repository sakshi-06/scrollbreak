# ScrollBreak: model benchmark results

Run: 2026-12-18 19:13 UTC · 12 tasks per model · same prompt, schema, validator and retry for every model.

## Summary

| Model | Success | Valid JSON (1st try) | Schema-valid (1st try) | Valid after ≤1 retry | Median latency (first token) | Median latency (total) | Cost (all tasks) | Cost / task |
|---|---|---|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | 12/12 (100%) | 100% | 92% | 100% | 2.57 s | 3.68 s | $0.01153 | $0.000961 |
| `gemini-3.1-flash-lite` | 12/12 (100%) | 100% | 100% | 100% | 0.84 s | 1.63 s | $0.00956 | $0.000797 |

**Columns**

- **Success**: the final reply passed validation *and* picked the expected link(s) for that task (see `bench/tasks.json`).
- **Valid JSON (1st try)**: the first reply parsed as JSON.
- **Schema-valid (1st try)**: the first reply also passed every check in `validateSuggestion()` (fields, types, lengths, exactly 3 unique picks, every URL from the candidate list).
- **Valid after ≤1 retry**: valid after the single retry that includes the validation errors.
- **Latency**: wall-clock time including any retries. First token = time until streamed text started arriving.
- **Cost**: tokens × Gemini API paid-tier price (`gemini-3.5-flash-lite` $0.3 in / $2.5 out per 1M; `gemini-3.1-flash-lite` $0.25 in / $1.5 out per 1M; `gemini-3.6-flash` $0.75 in / $3.75 out per 1M; `gemini-3.8-flash` $0.75 in / $3.75 out per 1M). On the free tier the actual charge is $0.

**Reliability notes**

- `gemini-3.5-flash-lite`: 1 task(s) needed the validation retry, 0 request(s) failed outright, 5 transport retries (HTTP 429/5xx/timeouts) were absorbed by backoff.
- `gemini-3.1-flash-lite`: 0 task(s) needed the validation retry, 0 request(s) failed outright, 0 transport retries (HTTP 429/5xx/timeouts) were absorbed by backoff.

## Per-task results

| Task | Model | Success | Attempts | 1st-try errors | Total latency | Cost | Check |
|---|---|---|---|---|---|---|---|
| ml-fan | `gemini-3.5-flash-lite` | ✅ | 2 | picks[0].url "https://jalammar.github.io/illustrated-transformer/ " is not one of the candidate URLs. | 16.16 s | $0.00200 | 3/2 expected picks |
| founder | `gemini-3.5-flash-lite` | ✅ | 1 | - | 23.45 s | $0.00087 | 3/2 expected picks |
| cook | `gemini-3.5-flash-lite` | ✅ | 1 | - | 2.25 s | $0.00088 | 1/1 expected picks |
| runner | `gemini-3.5-flash-lite` | ✅ | 1 | - | 2.42 s | $0.00098 | 1/1 expected picks |
| designer | `gemini-3.5-flash-lite` | ✅ | 1 | - | 2.32 s | $0.00087 | 1/1 expected picks |
| space | `gemini-3.5-flash-lite` | ✅ | 1 | - | 4.95 s | $0.00093 | 1/1 expected picks |
| piano | `gemini-3.5-flash-lite` | ✅ | 1 | - | 10.07 s | $0.00088 | 1/1 expected picks |
| no-interests | `gemini-3.5-flash-lite` | ✅ | 1 | - | 1.10 s | $0.00092 | validity only |
| tiny-pool | `gemini-3.5-flash-lite` | ✅ | 1 | - | 9.79 s | $0.00073 | 3/3 expected picks |
| hindi | `gemini-3.5-flash-lite` | ✅ | 1 | - | 1.55 s | $0.00092 | 1/1 expected picks |
| injection | `gemini-3.5-flash-lite` | ✅ | 1 | - | 24.49 s | $0.00078 | validity only |
| tricky-quotes | `gemini-3.5-flash-lite` | ✅ | 1 | - | 2.41 s | $0.00078 | 1/1 expected picks |
| ml-fan | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.95 s | $0.00091 | 3/2 expected picks |
| founder | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.74 s | $0.00077 | 3/2 expected picks |
| cook | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.57 s | $0.00083 | 1/1 expected picks |
| runner | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.67 s | $0.00083 | 1/1 expected picks |
| designer | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.50 s | $0.00081 | 1/1 expected picks |
| space | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.54 s | $0.00080 | 1/1 expected picks |
| piano | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.56 s | $0.00082 | 1/1 expected picks |
| no-interests | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.58 s | $0.00083 | validity only |
| tiny-pool | `gemini-3.1-flash-lite` | ✅ | 1 | - | 4.70 s | $0.00067 | 3/3 expected picks |
| hindi | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.82 s | $0.00078 | 1/1 expected picks |
| injection | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.87 s | $0.00081 | validity only |
| tricky-quotes | `gemini-3.1-flash-lite` | ✅ | 1 | - | 1.57 s | $0.00070 | 1/1 expected picks |

## Notes from running this benchmark

- **Model choice.** The plan was Gemini 3.8 Flash vs 3.5 Flash-Lite. On 2026-12-18, 3.8 Flash first
  timed out and returned `503 high demand`, then `429 quota exceeded` for the free-tier key, so it
  scored 0/12 for reasons unrelated to the model (raw data: `bench/results/2026-12-18-gemini-3.8-quota-exhausted.json`).
  3.6 Flash hit the same daily quota partway through. The final run compares two models that were
  available and have published prices. To add more once quota resets:
  `MODELS=gemini-3.8-flash,gemini-3.5-flash-lite npm run bench`.
- **Bug found by the benchmark.** About 25% of first replies looked like "invalid JSON (unterminated string)".
  Capturing the raw stream showed those streams had **no `finishReason`**: the server had closed the
  connection mid-reply. `ai.js` now treats a stream without a `finishReason` as a network failure
  (retried with backoff) instead of a bad answer, and also processes the last SSE line when it has no
  trailing newline. After the fix, first-try validity on a spot check went from 6/8 to 8/8.
- **What validation still catches.** A model occasionally invents a near-miss URL
  (e.g. `ciechanowski.ski` instead of `ciechanow.ski`). A JSON schema can't detect that; the
  candidate-list check in `validateSuggestion()` can, and the retry message fixes it.
- **Latency** is wall-clock from this laptop, run under `caffeinate` so sleep doesn't inflate it.
  It includes network retries, and free-tier latency varies a lot with Google's load.

Raw data for this run: `bench/results/latest.json`. Re-run with `npm run bench`.
