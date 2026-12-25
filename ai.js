// ai.js: Gemini client used by the extension (background.js). python/ai.py is the Python port used by the benchmark.
// - Streams replies (Server-Sent Events) so text appears while it arrives
// - Asks for JSON that follows SUGGESTION_SCHEMA
// - Validates every reply; on failure retries ONCE, telling the model what was wrong

export const DEFAULT_MODEL = 'gemini-3.1-flash-lite'; // 100% first-try valid in our benchmark (RESULTS.md), cheap and quick

// USD per 1M tokens (Gemini API standard paid tier; thinking tokens bill as output).
// gemini-3.6-flash / 3.8-flash prices are introductory through 2026-12-31 and double on 2027-01-01.
export const PRICES = {
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5 },
  'gemini-3.6-flash': { input: 0.75, output: 3.75 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75 }
};

// ---------- Schema ----------
// Sent to Gemini as `responseSchema` (OpenAPI-style subset). validate() below enforces
// the same rules plus the ones a schema can't express (URLs must come from the candidate list).
export const SUGGESTION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    message: { type: 'STRING', description: 'Two short, warm sentences nudging the user to stop scrolling.' },
    picks: {
      type: 'ARRAY',
      minItems: 3,
      maxItems: 3,
      items: {
        type: 'OBJECT',
        properties: {
          url: { type: 'STRING', description: 'Exactly one of the candidate URLs, copied verbatim.' },
          title: { type: 'STRING' },
          why: { type: 'STRING', description: 'One sentence on why this fits the user.' }
        },
        required: ['url', 'title', 'why'],
        propertyOrdering: ['url', 'title', 'why']
      }
    },
    offline_idea: { type: 'STRING', description: 'One concrete non-screen activity for a 5-minute break.' }
  },
  required: ['message', 'picks', 'offline_idea'],
  propertyOrdering: ['message', 'picks', 'offline_idea']
};

export const LIMITS = { message: 280, title: 160, why: 200, offline_idea: 160 };

// ---------- Prompt ----------
export function buildPrompt({ site, minutes, interests, candidates }) {
  const system = [
    'You are ScrollBreak, a friendly coach inside a Chrome extension.',
    'The user has been scrolling social media and the feed is now locked for a short break.',
    'Choose the 3 candidate links this user would most enjoy reading instead, based on their interests.',
    'Rules:',
    '- Every picks[].url MUST be copied exactly from the candidate list. Never invent or modify a URL.',
    '- Pick 3 different URLs.',
    `- "message": at most 2 sentences and ${LIMITS.message} characters, encouraging, never preachy. Mention the site and time.`,
    `- "why": one sentence (max ${LIMITS.why} chars) connecting the link to the user's interests.`,
    `- "offline_idea": one concrete non-screen activity that takes about 5 minutes (max ${LIMITS.offline_idea} chars).`,
    'Reply with JSON only.'
  ].join('\n');

  const list = candidates.map((c, i) => `${i + 1}. ${c.title} | ${c.url} | source: ${c.source}`).join('\n');
  const user = [
    `Site: ${site}`,
    `Minutes scrolled today: ${minutes}`,
    `User interests: ${interests && interests.trim() ? interests.trim() : '(not given; choose broadly appealing, high-quality reads)'}`,
    '',
    'Candidate links:',
    list
  ].join('\n');

  return { system, user };
}

// ---------- Validation ----------
// Returns a list of human-readable errors. Empty list = valid.
export function validateSuggestion(obj, candidates) {
  const errors = [];
  const isStr = (v) => typeof v === 'string' && v.trim().length > 0;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return ['Reply must be a JSON object.'];

  const allowedKeys = new Set(['message', 'picks', 'offline_idea']);
  for (const k of Object.keys(obj)) if (!allowedKeys.has(k)) errors.push(`Unexpected field "${k}".`);

  if (!isStr(obj.message)) errors.push('"message" must be a non-empty string.');
  else if (obj.message.length > LIMITS.message) errors.push(`"message" is ${obj.message.length} chars; max is ${LIMITS.message}.`);

  if (!isStr(obj.offline_idea)) errors.push('"offline_idea" must be a non-empty string.');
  else if (obj.offline_idea.length > LIMITS.offline_idea)
    errors.push(`"offline_idea" is ${obj.offline_idea.length} chars; max is ${LIMITS.offline_idea}.`);

  if (!Array.isArray(obj.picks)) {
    errors.push('"picks" must be an array.');
  } else {
    if (obj.picks.length !== 3) errors.push(`"picks" must have exactly 3 items; got ${obj.picks.length}.`);
    const allowed = new Set(candidates.map((c) => c.url));
    const seen = new Set();
    obj.picks.forEach((p, i) => {
      if (!p || typeof p !== 'object') return errors.push(`picks[${i}] must be an object.`);
      if (!isStr(p.url)) errors.push(`picks[${i}].url must be a non-empty string.`);
      else {
        if (!allowed.has(p.url)) errors.push(`picks[${i}].url "${p.url}" is not one of the candidate URLs.`);
        if (seen.has(p.url)) errors.push(`picks[${i}].url is a duplicate.`);
        seen.add(p.url);
      }
      if (!isStr(p.title)) errors.push(`picks[${i}].title must be a non-empty string.`);
      else if (p.title.length > LIMITS.title) errors.push(`picks[${i}].title is too long (max ${LIMITS.title}).`);
      if (!isStr(p.why)) errors.push(`picks[${i}].why must be a non-empty string.`);
      else if (p.why.length > LIMITS.why) errors.push(`picks[${i}].why is ${p.why.length} chars; max is ${LIMITS.why}.`);
    });
  }
  return errors;
}

// Parse + validate. Returns { data, errors, jsonOk }.
export function parseAndValidate(text, candidates) {
  let data;
  try {
    data = JSON.parse(stripFences(text));
  } catch (e) {
    return { data: null, errors: [`Reply is not valid JSON (${e.message}).`], jsonOk: false };
  }
  return { data, errors: validateSuggestion(data, candidates), jsonOk: true };
}

const stripFences = (t) => t.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');

// While JSON is still streaming, pull out the (possibly unfinished) "message" string so the UI can show it.
export function partialMessage(text) {
  const m = /"message"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text);
  if (!m) return '';
  let raw = m[1].replace(/\\u[0-9a-fA-F]{0,3}$|\\$/, ''); // drop a half-received escape
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

// ---------- Streaming Gemini call ----------
class RetryableError extends Error {}

async function streamOnce({ apiKey, model, system, contents, onText, signal, timeoutMs = 30000 }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents,
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: SUGGESTION_SCHEMA,
      thinkingConfig: { thinkingLevel: 'low' }, // quick task: keep latency and cost down
      maxOutputTokens: 2048
    }
  };

  // Per-attempt timeout (covers connecting AND reading the stream), chained to the caller's signal.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onAbort = () => ctrl.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await readStream();
  } catch (e) {
    if (signal && signal.aborted) throw e; // caller cancelled: don't retry
    if (ctrl.signal.aborted) throw new RetryableError(`Timed out after ${timeoutMs / 1000}s`);
    if (e instanceof RetryableError || e.isFatal) throw e;
    throw new RetryableError(`Network error: ${e.message}`);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }

  async function readStream() {
    const t0 = Date.now();
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      const msg = `Gemini HTTP ${res.status}: ${detail}`;
      if (res.status === 429 || res.status >= 500 || res.status === 404) throw new RetryableError(msg);
      const fatal = new Error(msg); // 400/401/403: bad request or bad key, retrying won't help
      fatal.isFatal = true;
      throw fatal;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let text = '';
    let usage = null;
    let finishReason = null;
    let ttftMs = null;

    // One SSE line looks like:  data: {"candidates":[{"content":{"parts":[{"text":"..."}]}}], ...}
    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      let chunk;
      try {
        chunk = JSON.parse(payload);
      } catch {
        return;
      }
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      const cand = chunk.candidates && chunk.candidates[0];
      if (cand && cand.finishReason) finishReason = cand.finishReason;
      const parts = (cand && cand.content && cand.content.parts) || [];
      for (const p of parts) {
        if (p.thought || typeof p.text !== 'string') continue; // skip thought summaries
        if (ttftMs === null) ttftMs = Date.now() - t0;
        text += p.text;
        if (onText) onText(text);
      }
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    // The last event may not end with a newline: process whatever is left, or the reply gets cut off.
    buf += decoder.decode();
    if (buf) handleLine(buf);

    // A complete reply always ends with a finishReason (STOP, MAX_TOKENS, ...). If it's missing, the
    // server dropped the connection mid-stream: that's a network failure, not a bad model answer,
    // so retry the request instead of spending the one validation retry on it.
    if (!finishReason) throw new RetryableError(`Stream ended early after ${text.length} chars (no finishReason)`);

    return { text, usage, finishReason, ttftMs, totalMs: Date.now() - t0 };
  }
}

// Retries transport problems (429 / 5xx / network) with backoff. These are NOT validation retries.
async function streamWithBackoff(opts, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await streamOnce(opts);
    } catch (e) {
      if (!(e instanceof RetryableError)) throw e;
      lastErr = e;
      if (opts.onEvent) opts.onEvent({ type: 'transport_retry', attempt: i + 1, error: e.message });
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500 * 2 ** i));
    }
  }
  throw lastErr;
}

export function costUSD(model, usage) {
  const p = PRICES[model];
  if (!p || !usage) return 0;
  const input = usage.promptTokenCount || 0;
  const output = (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0);
  return (input * p.input + output * p.output) / 1e6;
}

// ---------- Main entry point ----------
// Streams the reply, validates it, retries once with the validation errors if needed.
// Returns { ok, data, attempts, firstTryValid, firstTryJson, errors, ttftMs, totalMs, usage, costUSD, model }.
export async function getAiSuggestions({ apiKey, model = DEFAULT_MODEL, input, onText, onEvent, signal, timeoutMs, transportTries = 4 }) {
  if (!apiKey) throw new Error('Missing Gemini API key');
  const { system, user } = buildPrompt(input);
  const contents = [{ role: 'user', parts: [{ text: user }] }];

  const started = Date.now();
  const totals = { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0 };
  const add = (u) => {
    if (!u) return;
    totals.promptTokenCount += u.promptTokenCount || 0;
    totals.candidatesTokenCount += u.candidatesTokenCount || 0;
    totals.thoughtsTokenCount += u.thoughtsTokenCount || 0;
  };

  // Attempt 1
  const r1 = await streamWithBackoff({ apiKey, model, system, contents, onText, onEvent, signal, timeoutMs }, transportTries);
  add(r1.usage);
  const v1 = parseAndValidate(r1.text, input.candidates);
  const base = {
    model,
    firstTryValid: v1.errors.length === 0,
    firstTryJson: v1.jsonOk,
    ttftMs: r1.ttftMs
  };
  if (v1.errors.length === 0) {
    return finish({ ...base, ok: true, data: v1.data, attempts: 1, errors: [] });
  }

  // Attempt 2: one retry, including the validation errors
  if (onEvent) onEvent({ type: 'validation_retry', errors: v1.errors });
  const retryContents = [
    ...contents,
    { role: 'model', parts: [{ text: r1.text || '(empty reply)' }] },
    {
      role: 'user',
      parts: [
        {
          text:
            'Your previous reply failed validation:\n- ' +
            v1.errors.join('\n- ') +
            '\nReturn the corrected JSON only. Remember: every url must be copied exactly from the candidate list.'
        }
      ]
    }
  ];
  const r2 = await streamWithBackoff({ apiKey, model, system, contents: retryContents, onText, onEvent, signal, timeoutMs }, transportTries);
  add(r2.usage);
  const v2 = parseAndValidate(r2.text, input.candidates);
  return finish({
    ...base,
    ok: v2.errors.length === 0,
    data: v2.errors.length === 0 ? v2.data : null,
    attempts: 2,
    errors: v2.errors,
    firstErrors: v1.errors
  });

  function finish(result) {
    return { ...result, totalMs: Date.now() - started, usage: totals, costUSD: costUSD(model, totals) };
  }
}
