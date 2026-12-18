// Baseline benchmark: runs every task in bench/tasks.json on each model and writes RESULTS.md.
//
//   npm run bench                                  # default models
//   MODELS=gemini-3.8-flash npm run bench          # any model(s), comma-separated
//
// Uses the SAME prompt, schema, validator and retry logic as the extension (../ai.js).
// The API key comes from .env (git-ignored), loaded by `node --env-file=.env`.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { getAiSuggestions, PRICES } from '../ai.js';

const MODELS = (process.env.MODELS || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite').split(',').map((s) => s.trim());
const PAUSE_MS = Number(process.env.PAUSE_MS || 1500); // stay under free-tier rate limits
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey || apiKey.startsWith('YOUR_')) {
  console.error('Missing GEMINI_API_KEY. Copy .env.example to .env and add your key.');
  process.exit(1);
}

const root = new URL('../', import.meta.url);
const { pool, tasks } = JSON.parse(await readFile(new URL('bench/tasks.json', root), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function candidatesFor(task) {
  const ids = task.candidates === 'all' ? Object.keys(pool) : task.candidates;
  return ids.map((id) => pool[id]);
}

// Task-level success: reply passed validation AND (if the task has an expectation) picked the right links.
function checkExpectation(task, data) {
  if (!task.expect) return { met: true, note: 'validity only' };
  const want = new Set(task.expect.anyOf.map((id) => pool[id].url));
  const hits = data.picks.filter((p) => want.has(p.url)).length;
  return { met: hits >= task.expect.min, note: `${hits}/${task.expect.min} expected picks` };
}

const runs = [];
for (const model of MODELS) {
  console.log(`\n=== ${model} ===`);
  for (const task of tasks) {
    const candidates = candidatesFor(task);
    let transportRetries = 0;
    const rec = { model, task: task.id };
    try {
      const r = await getAiSuggestions({
        apiKey,
        model,
        input: { ...task.input, candidates },
        timeoutMs: 60000,
        transportTries: 4,
        onEvent: (e) => {
          if (e.type === 'transport_retry') transportRetries++;
        }
      });
      const exp = r.ok ? checkExpectation(task, r.data) : { met: false, note: 'invalid reply' };
      Object.assign(rec, {
        validFinal: r.ok,
        success: r.ok && exp.met,
        expectation: exp.note,
        firstTryJson: r.firstTryJson,
        firstTryValid: r.firstTryValid,
        attempts: r.attempts,
        firstErrors: r.firstErrors || [],
        finalErrors: r.errors,
        ttftMs: r.ttftMs,
        totalMs: r.totalMs,
        usage: r.usage,
        costUSD: r.costUSD,
        picks: r.data ? r.data.picks.map((p) => p.url) : [],
        transportRetries
      });
    } catch (e) {
      Object.assign(rec, {
        validFinal: false,
        success: false,
        expectation: 'request failed',
        firstTryJson: false,
        firstTryValid: false,
        attempts: 0,
        error: String(e.message || e).slice(0, 200),
        totalMs: null,
        ttftMs: null,
        costUSD: 0,
        transportRetries
      });
    }
    runs.push(rec);
    console.log(
      `${rec.success ? 'PASS' : 'FAIL'}  ${task.id.padEnd(14)} attempts=${rec.attempts} ` +
        `firstTryValid=${rec.firstTryValid} ${rec.totalMs ?? '-'}ms $${(rec.costUSD || 0).toFixed(5)} ` +
        `${rec.expectation}${rec.error ? ' ERROR ' + rec.error : ''}`
    );
    await sleep(PAUSE_MS);
  }
}

// ---------- Summaries ----------
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-');
const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const secs = (ms) => (ms == null ? '-' : `${(ms / 1000).toFixed(2)} s`);

const summary = MODELS.map((model) => {
  const rs = runs.filter((r) => r.model === model);
  const n = rs.length;
  const cost = rs.reduce((a, r) => a + (r.costUSD || 0), 0);
  return {
    model,
    n,
    success: rs.filter((r) => r.success).length,
    validFinal: rs.filter((r) => r.validFinal).length,
    firstTryJson: rs.filter((r) => r.firstTryJson).length,
    firstTryValid: rs.filter((r) => r.firstTryValid).length,
    retried: rs.filter((r) => r.attempts === 2).length,
    failedRequests: rs.filter((r) => r.attempts === 0).length,
    transportRetries: rs.reduce((a, r) => a + (r.transportRetries || 0), 0),
    medianTtft: median(rs.map((r) => r.ttftMs)),
    medianTotal: median(rs.map((r) => r.totalMs)),
    cost,
    costPerTask: n ? cost / n : 0
  };
});

const date = new Date().toISOString().slice(0, 16).replace('T', ' ');
const md = [];
md.push('# ScrollBreak: model benchmark results', '');
md.push(`Run: ${date} UTC · ${tasks.length} tasks per model · same prompt, schema, validator and retry for every model.`, '');
md.push('## Summary', '');
md.push('| Model | Success | Valid JSON (1st try) | Schema-valid (1st try) | Valid after ≤1 retry | Median latency (first token) | Median latency (total) | Cost (all tasks) | Cost / task |');
md.push('|---|---|---|---|---|---|---|---|---|');
for (const s of summary) {
  md.push(
    `| \`${s.model}\` | ${s.success}/${s.n} (${pct(s.success, s.n)}) | ${pct(s.firstTryJson, s.n)} | ${pct(s.firstTryValid, s.n)} | ` +
      `${pct(s.validFinal, s.n)} | ${secs(s.medianTtft)} | ${secs(s.medianTotal)} | $${s.cost.toFixed(5)} | $${s.costPerTask.toFixed(6)} |`
  );
}
md.push('');
md.push('**Columns**', '');
md.push('- **Success**: the final reply passed validation *and* picked the expected link(s) for that task (see `bench/tasks.json`).');
md.push('- **Valid JSON (1st try)**: the first reply parsed as JSON.');
md.push('- **Schema-valid (1st try)**: the first reply also passed every check in `validateSuggestion()` (fields, types, lengths, exactly 3 unique picks, every URL from the candidate list).');
md.push('- **Valid after ≤1 retry**: valid after the single retry that includes the validation errors.');
md.push('- **Latency**: wall-clock time including any retries. First token = time until streamed text started arriving.');
md.push(
  '- **Cost**: tokens × Gemini API paid-tier price (' +
    Object.entries(PRICES)
      .map(([m, p]) => `\`${m}\` $${p.input} in / $${p.output} out per 1M`)
      .join('; ') +
    '). On the free tier the actual charge is $0.'
);
md.push('');
md.push('**Reliability notes**', '');
for (const s of summary) {
  md.push(
    `- \`${s.model}\`: ${s.retried} task(s) needed the validation retry, ${s.failedRequests} request(s) failed outright, ` +
      `${s.transportRetries} transport retr${s.transportRetries === 1 ? 'y' : 'ies'} (HTTP 429/5xx/timeouts) were absorbed by backoff.`
  );
}
md.push('');
md.push('## Per-task results', '');
md.push('| Task | Model | Success | Attempts | 1st-try errors | Total latency | Cost | Check |');
md.push('|---|---|---|---|---|---|---|---|');
for (const r of runs) {
  const errs = r.error ? `request failed: ${r.error}` : (r.firstErrors || []).join('; ');
  md.push(
    `| ${r.task} | \`${r.model}\` | ${r.success ? '✅' : '❌'} | ${r.attempts} | ${errs.replace(/\|/g, '\\|').slice(0, 140) || '-'} | ` +
      `${secs(r.totalMs)} | $${(r.costUSD || 0).toFixed(5)} | ${r.expectation} |`
  );
}
md.push('');
const notes = await readFile(new URL('bench/notes.md', root), 'utf8').catch(() => '');
if (notes) md.push(notes.trim(), '');
md.push('Raw data for this run: `bench/results/latest.json`. Re-run with `npm run bench`.', '');

await mkdir(new URL('bench/results/', root), { recursive: true });
await writeFile(new URL('bench/results/latest.json', root), JSON.stringify({ date, models: MODELS, summary, runs }, null, 2));
await writeFile(new URL('RESULTS.md', root), md.join('\n'));
console.log('\nWrote RESULTS.md and bench/results/latest.json');
console.table(
  summary.map((s) => ({
    model: s.model,
    success: `${s.success}/${s.n}`,
    json1st: pct(s.firstTryJson, s.n),
    valid1st: pct(s.firstTryValid, s.n),
    medianTotal: secs(s.medianTotal),
    cost: `$${s.cost.toFixed(5)}`
  }))
);
