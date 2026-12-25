## Notes from running this benchmark

- **Model choice.** The plan was Gemini 3.8 Flash vs 3.5 Flash-Lite. On 2026-12-18, 3.8 Flash first
  timed out and returned `503 high demand`, then `429 quota exceeded` for the free-tier key, so it
  scored 0/12 for reasons unrelated to the model (raw data: `bench/results/2026-12-18-gemini-3.8-quota-exhausted.json`).
  3.6 Flash hit the same daily quota partway through. The final run compares two models that were
  available and have published prices. To add more once quota resets:
  `MODELS=gemini-3.8-flash,gemini-3.5-flash-lite python3 python/bench.py`.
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
- **Runner.** The benchmark was first written in JavaScript (Node) and later ported to Python (`python/bench.py`);
  the results above come from the Python runner. Latency on the free tier varies between runs: in this run
  3.1 Flash-Lite had a few slow replies (up to 30 s) with no errors, which is Google-side load, not the code.
