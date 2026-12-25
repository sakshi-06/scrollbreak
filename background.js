// ScrollBreak background service worker (ES module)
// Tracks active time on Instagram / X, decides when to nudge, and asks Gemini to pick reads.

import { GEMINI_API_KEY } from './config.js'; // git-ignored; copy config.example.js to create it
import { getAiSuggestions, partialMessage, DEFAULT_MODEL, PRICES } from './ai.js';

const MIN_BREAK_MIN = 15; // breaks shorter than this don't break the scrolling habit

const DEFAULTS = {
  enabled: true,
  thresholdMin: 15,
  breakMin: MIN_BREAK_MIN,
  aiEnabled: true,
  aiModel: DEFAULT_MODEL,
  interests: '',
  intentCheck: true // ask "What are you here for?" when Instagram/X opens
};

const CURATED = [
  { title: 'How to Do Great Work', url: 'https://paulgraham.com/greatwork.html', source: 'Paul Graham' },
  { title: "Maker's Schedule, Manager's Schedule", url: 'https://paulgraham.com/makersschedule.html', source: 'Paul Graham' },
  { title: "Do Things that Don't Scale", url: 'https://paulgraham.com/ds.html', source: 'Paul Graham' },
  { title: 'The Tail End', url: 'https://waitbutwhy.com/2015/12/the-tail-end.html', source: 'Wait But Why' },
  { title: 'A Recipe for Training Neural Networks', url: 'https://karpathy.github.io/2019/04/25/recipe/', source: 'Andrej Karpathy' },
  { title: 'The Unreasonable Effectiveness of Recurrent Neural Networks', url: 'https://karpathy.github.io/2015/05/21/rnn-effectiveness/', source: 'Andrej Karpathy' },
  { title: 'The Illustrated Transformer', url: 'https://jalammar.github.io/illustrated-transformer/', source: 'Jay Alammar' },
  { title: 'Understanding LSTM Networks', url: 'https://colah.github.io/posts/2015-08-Understanding-LSTMs/', source: "Chris Olah" },
  { title: 'You and Your Research', url: 'https://www.cs.virginia.edu/~robins/YouAndYourResearch.html', source: 'Richard Hamming' },
  { title: 'How to Be Successful', url: 'https://blog.samaltman.com/how-to-be-successful', source: 'Sam Altman' },
  { title: 'How to Get Rich (without getting lucky)', url: 'https://nav.al/rich', source: 'Naval' },
  { title: 'Hell Yeah or No', url: 'https://sive.rs/hellyeah', source: 'Derek Sivers' },
  { title: 'Mental Models: The Best Way to Make Intelligent Decisions', url: 'https://fs.blog/mental-models/', source: 'Farnam Street' },
  { title: 'Mechanical Watch (interactive)', url: 'https://ciechanow.ski/mechanical-watch/', source: 'Bartosz Ciechanowski' },
  { title: 'The Evolution of Trust (interactive game)', url: 'https://ncase.me/trust/', source: 'Nicky Case' },
  { title: 'Salt, Fat, Acid, Heat: the four elements of good cooking', url: 'https://www.saltfatacidheat.com/', source: 'Samin Nosrat' },
  { title: 'Get running with Couch to 5K', url: 'https://www.nhs.uk/live-well/exercise/running-and-aerobic-exercises/get-running-with-couch-to-5k/', source: 'NHS' },
  { title: 'The Food Lab: the science of great home cooking', url: 'https://www.seriouseats.com/the-food-lab-5118013', source: 'Serious Eats' },
  { title: "Butterick's Practical Typography", url: 'https://practicaltypography.com/', source: 'Matthew Butterick' },
  { title: 'Lightnote: learn music theory interactively', url: 'https://www.lightnote.co/', source: 'Lightnote' },
];

const today = () => new Date().toLocaleDateString('en-CA');
const totalOf = (day) => Object.values(day.seconds).reduce((a, b) => a + b, 0);
const shuffle = (arr) => {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

// Serialize storage read-modify-write so ticks from multiple tabs don't clobber each other.
let chain = Promise.resolve();
const serial = (fn) => (chain = chain.then(fn, fn));

async function load() {
  const d = await chrome.storage.local.get(['settings', 'day', 'stats', 'history']);
  const settings = { ...DEFAULTS, ...(d.settings || {}) };
  settings.breakMin = Math.max(MIN_BREAK_MIN, Math.min(60, Number(settings.breakMin) || MIN_BREAK_MIN)); // also fixes older saved values
  let day = d.day;
  if (!day || day.date !== today()) {
    // New day: keep yesterday's totals in `history` (last 30 days) so the agent can report trends.
    if (day && day.date) {
      const history = d.history || {};
      history[day.date] = { instagram: day.seconds.instagram || 0, twitter: day.seconds.twitter || 0 };
      for (const k of Object.keys(history).sort().slice(0, -30)) delete history[k];
      await chrome.storage.local.set({ history });
    }
    day = { date: today(), seconds: { instagram: 0, twitter: 0 }, nextNudgeAt: settings.thresholdMin * 60 };
    await chrome.storage.local.set({ day });
  }
  const stats = { nudges: 0, reads: 0, closes: 0, ...(d.stats || {}) };
  return { settings, day, stats };
}

function setBadge(day, settings) {
  const t = totalOf(day);
  const m = Math.floor(t / 60);
  chrome.action.setBadgeText({ text: m > 0 ? `${m}m` : '' });
  chrome.action.setBadgeBackgroundColor({ color: t >= (day.nextNudgeAt || settings.thresholdMin * 60) - 60 ? '#e5484d' : '#6e56cf' });
}

async function fetchHN(n) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3500);
  try {
    const ids = await (await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', { signal: ctrl.signal })).json();
    const picks = shuffle(ids.slice(0, 30)).slice(0, n + 3);
    const items = await Promise.all(
      picks.map((id) =>
        fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: ctrl.signal })
          .then((r) => r.json())
          .catch(() => null)
      )
    );
    return items
      .filter((i) => i && i.url && i.title)
      .slice(0, n)
      .map((i) => ({ title: i.title, url: i.url, source: `Trending on Hacker News · ${i.score} points` }));
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

async function getSuggestions() {
  // Regular picks (used only when the agent can't run): news articles on the user's interests first.
  const { settings } = await load();
  const wiki = settings.interests ? await searchNews(settings.interests) : [];
  const hn = wiki.length ? [] : await fetchHN(1);
  const out = [];
  const seen = new Set();
  for (const s of [...wiki, ...hn, ...shuffle(CURATED)]) {
    if (out.length >= 3) break;
    if (seen.has(s.url)) continue;
    seen.add(s.url);
    out.push(s);
  }
  return { suggestions: out };
}

// ---------- AI coach (Gemini) ----------
// The lock card opens a port named 'ai-coach'. We stream the model's "message" back as it
// arrives, then send the validated picks. If AI is off, has no key, or fails twice, we send
// the regular (non-AI) suggestions instead, so the card always has something to show.

const keyLooksSet = () => typeof GEMINI_API_KEY === 'string' && GEMINI_API_KEY.length > 20 && !GEMINI_API_KEY.startsWith('YOUR_');

// Search news articles (Bing News RSS, no key) for each interest, so the regular picks and the Session 2
// candidates match the user's interests. No Wikipedia: the user wants real articles.
async function searchNews(interests) {
  const terms = String(interests || '')
    .split(/[,;\n]/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 3);
  const unescape = (x) => x.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
  const results = await Promise.all(
    terms.map(async (term) => {
      try {
        const res = await fetch(`https://www.bing.com/news/search?q=${encodeURIComponent(term)}&format=rss`, { signal: AbortSignal.timeout(4000) });
        const xml = await res.text();
        return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)]
          .map(([, item]) => {
            const tag = (n) => unescape(((item.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`)) || [])[1]) || '');
            const link = tag('link');
            let url = link;
            try { url = new URL(link).searchParams.get('url') || link; } catch {}
            return { title: tag('title'), url, source: `${tag('News:Source') || 'News'} · matches "${term}"` };
          })
          .filter((x) => /^https?:\/\//.test(x.url) && !/wikipedia\.org/.test(x.url))
          .slice(0, 3);
      } catch {
        return [];
      }
    })
  );
  return results.flat();
}

async function buildCandidates(settings) {
  const [wiki, hn] = await Promise.all([searchNews(settings.interests), fetchHN(6)]);
  const out = [];
  const seen = new Set();
  for (const c of [...wiki, ...hn, ...CURATED]) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    out.push({ title: c.title, url: c.url, source: c.source });
  }
  return out.slice(0, 40);
}

// ---------- Session 2 fallback: one LLM call picks 3 links ----------
// Used on the lock card when the agent server isn't running, so the card always shows something.
async function quickAiPicks(send, settings, day, site, signal) {
  const fallback = async (reason) => {
    const { suggestions } = await getSuggestions();
    send({ type: 'fallback', reason, suggestions });
  };
  if (!settings.aiEnabled) return fallback('AI suggestions are turned off');
  if (!keyLooksSet()) return fallback('No Gemini API key in config.js');
  const candidates = await buildCandidates(settings);
  const model = PRICES[settings.aiModel] ? settings.aiModel : DEFAULT_MODEL;
  send({ type: 'thinking', model });
  let lastShown = '';
  try {
    const result = await getAiSuggestions({
      apiKey: GEMINI_API_KEY,
      model,
      input: { site: siteName(site), minutes: Math.round(totalOf(day) / 60), interests: settings.interests, candidates },
      signal,
      timeoutMs: 20000,
      transportTries: 2,
      onText: (text) => {
        const m = partialMessage(text);
        if (m !== lastShown) send({ type: 'delta', message: (lastShown = m) });
      },
      onEvent: (e) => e.type === 'validation_retry' && send({ type: 'retry', errors: e.errors })
    });
    if (!result.ok) return fallback(`Reply failed validation twice: ${result.errors[0]}`);
    const byUrl = new Map(candidates.map((c) => [c.url, c]));
    send({
      type: 'done',
      message: result.data.message,
      offline_idea: result.data.offline_idea,
      picks: result.data.picks.map((p) => ({ ...p, source: (byUrl.get(p.url) || {}).source || '' })),
      meta: { model, attempts: result.attempts, ttftMs: result.ttftMs, totalMs: result.totalMs, costUSD: result.costUSD }
    });
  } catch (e) {
    if (!signal.aborted) fallback(`Gemini unavailable (${String(e.message || e).slice(0, 80)})`);
  }
}

// ---------- Session 3: the agent ----------
// The agent loop runs in Python (python/server.py). This service worker is its client: it sends the
// goal, runs the browser tools when the agent asks for them, and forwards every step to the card.
const AGENT_SERVER = 'http://127.0.0.1:8765';
const siteName = (site) => (site === 'instagram' ? 'Instagram' : 'X (Twitter)');

async function agentServerUp() {
  try {
    const r = await fetch(`${AGENT_SERVER}/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

// Chrome stops an extension's service worker after ~30 s without extension events, even in the middle of a
// fetch. A slow Gemini step can take longer than that, so while the agent runs we make a cheap extension
// API call every 20 s, which resets that timer.
let activeRuns = 0;
let keepAliveTimer = null;
function keepAlive(on) {
  activeRuns += on ? 1 : -1;
  if (activeRuns > 0 && !keepAliveTimer) keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20_000);
  if (activeRuns <= 0 && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
    activeRuns = 0;
  }
}

// Runs one agent task. `send` gets {type:'agent', ev} for each step and {type:'picks'} from show_picks.
async function runAgent(opts) {
  keepAlive(true);
  try {
    return await runAgentInner(opts);
  } finally {
    keepAlive(false);
  }
}

async function runAgentInner({ query, label, send, signal }) {
  let picksShown = false;
  let finished = false;
  const res = await fetch(`${AGENT_SERVER}/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, label }),
    signal
  });
  if (!res.ok) throw new Error(`agent server HTTP ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const handle = async (ev) => {
    if (ev.type === 'browser_tool') {
      let result;
      if (ev.name === 'show_picks') {
        send({ type: 'picks', picks: ev.args.picks });
        picksShown = true;
        result = { shown: ev.args.picks.length, status: 'shown on the card as clickable links' };
      } else if (agentTools[ev.name]) {
        result = await serial(() => agentTools[ev.name](ev.args || {})).catch((e) => ({ error: `${ev.name} failed in the extension: ${e.message}` }));
      } else {
        result = { error: `Unknown browser tool "${ev.name}".` };
      }
      await fetch(`${AGENT_SERVER}/tool_result`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ call_id: ev.call_id, result }),
        signal
      });
      return;
    }
    if (ev.type === 'final') finished = true;
    console.log('[ScrollBreak agent]', ev.type, ev);
    send({ type: 'agent', ev });
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) await handle(JSON.parse(line));
    }
  }
  return { picksShown, finished };
}

const lockReasonText = (settings, day) =>
  day.lockReason && day.lockReason.type === 'session'
    ? `the ${day.lockReason.minutes}-minute window the agent gave them for "${day.lockReason.intent}" is over`
    : `they scrolled for their ${settings.thresholdMin}-minute limit`;

const breakGoal = (settings, day, site, minutes) => {
  const intent = day.intent && day.intent.text ? `When they opened the app they said they came to: "${day.intent.text}".` : '';
  return `ScrollBreak just locked the user's ${siteName(site)} feed: ${lockReasonText(settings, day)} (${minutes} min scrolled today). They now have a ${settings.breakMin}-minute break. Their interests: ${settings.interests || 'not given (pick broadly interesting topics)'}. ${intent}
Plan their break, and be quick (the user is waiting):
1. search_articles for their interests (one search per interest is enough) and check reading times with get_reading_time (at most 4 URLs in total).
2. Call show_picks with 2 articles that clearly match their interests and that they can finish within ${settings.breakMin} minutes (only 1 if you really cannot find a second). Not Wikipedia.
3. get_scroll_stats(7) and use calculate to compare today with their average per tracked day.
Final answer: a short, warm 1-2 sentence message for the lock card that uses the real numbers. Not preachy.`;
};

const intentGoal = (settings, day, site, text) => `The user just opened ${siteName(site)}. Before showing the feed, ScrollBreak asked what they are here for. They answered: "${text}".
Today: ${Math.round(totalOf(day) / 60)} min scrolled (Instagram + X). Normally they get a break after every ${settings.thresholdMin} min of scrolling; breaks last ${settings.breakMin} min. Their interests: ${settings.interests || 'not given'}.
Your job: give this visit a fair time window with set_session_limit. When it runs out, the feed locks and they get reading suggestions picked from their interests (not now).
1. get_scroll_stats(1) to see how much they have already scrolled today.
2. Decide the window. If their answer names a time ("just for a minute", "5 mins", "half an hour", "a sec"), use exactly that many minutes: convert it to whole minutes (a few seconds or "a sec" = 1, "a couple of minutes" = 2, "half an hour" = 30, anything over 30 = 30) and do NOT shorten it, even if they have scrolled a lot today (you may mention that in your message). Otherwise: a specific, quick purpose (reply to a message, look something up, post something) gets the minutes it needs (usually 3-10); no real purpose (bored, procrastinating, "just scrolling") gets a short window (2-3 min). If they have already scrolled more than ${settings.thresholdMin} min today, make it shorter. Use calculate if you combine numbers.
3. Call set_session_limit with that number.
Final answer: 1-2 short, friendly sentences to the user saying how many minutes they have and why, using the real numbers.`;

// One break-coach run per break, shared by every locked tab (and replayed if a tab reloads).
// It can start up to 2 minutes BEFORE the lock (lockUntil = 'pending'), so the links are ready when the card appears.
let breakRun = null; // { lockUntil, startedAt, events, ports:Set, done, abort }

const isDelta = (m) => m.type === 'agent' && m.ev.type === 'llm_delta';
async function persistRun(run) {
  // Survives the service worker being stopped: a reloaded tab replays this instead of running the agent again.
  if (run.done && typeof run.lockUntil === 'number') {
    await chrome.storage.local.set({ breakCache: { lockUntil: run.lockUntil, events: run.events.filter((m) => !isDelta(m)) } });
  }
}

function startBreakRun(settings, day, site, lockUntil, minutes) {
  const run = { lockUntil, startedAt: Date.now(), events: [], ports: new Set(), done: false, abort: new AbortController() };
  const send = (m) => {
    run.events.push(m);
    for (const p of run.ports) {
      try { p.postMessage(m); } catch { run.ports.delete(p); }
    }
  };
  (async () => {
    try {
      if (!settings.aiEnabled) throw Object.assign(new Error('AI is turned off'), { quick: true });
      if (!(await agentServerUp())) throw Object.assign(new Error('agent server not running'), { quick: true });
      send({ type: 'agent_start', mode: 'break' });
      const r = await runAgent({ query: breakGoal(settings, day, site, minutes), label: 'break coach', send, signal: run.abort.signal });
      if (!r.picksShown) {
        const { suggestions } = await getSuggestions();
        send({ type: 'fallback', reason: 'the agent did not choose any picks', suggestions, keepCoach: true });
      }
    } catch (e) {
      if (run.abort.signal.aborted) return;
      if (e.quick) {
        send({ type: 'agent_offline', reason: e.message });
        await quickAiPicks(send, settings, day, site, run.abort.signal);
      } else {
        const { suggestions } = await getSuggestions();
        send({ type: 'fallback', reason: `agent error: ${String(e.message || e).slice(0, 80)}`, suggestions });
      }
    } finally {
      run.done = true;
      send({ type: 'end' });
      persistRun(run);
    }
  })();
  return run;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ai-coach') return;
  let intentAbort = null;
  let joined = null;
  let open = true;
  port.onDisconnect.addListener(() => {
    open = false;
    if (intentAbort) intentAbort.abort();
    // The break coach keeps running when a card closes or reloads, so the reloaded card gets the finished plan.
    if (joined) joined.ports.delete(port);
  });

  port.onMessage.addListener(async (msg) => {
    const { settings, day } = await load();

    // The feed is locked: join the break coach (already running, finished, or start it now).
    if (msg.type === 'start') {
      const usable = breakRun && breakRun.lockUntil === day.lockUntil && !(breakRun.abort.signal.aborted && !breakRun.done);
      if (!usable) {
        const { breakCache } = await chrome.storage.local.get('breakCache');
        breakRun =
          breakCache && breakCache.lockUntil === day.lockUntil
            ? { lockUntil: day.lockUntil, startedAt: 0, events: breakCache.events, ports: new Set(), done: true, abort: new AbortController() }
            : startBreakRun(settings, day, msg.site, day.lockUntil, Math.round(totalOf(day) / 60));
      }
      if (!open) return;
      joined = breakRun;
      for (const m of breakRun.events) if (!isDelta(m)) port.postMessage(m); // catch up instantly
      breakRun.ports.add(port);
      return;
    }

    // Opening Instagram/X: the intention check.
    if (msg.type === 'intent') {
      const text = String(msg.text || '').replace(/["\n\r]/g, ' ').trim().slice(0, 200);
      await serial(async () => {
        const fresh = await load();
        fresh.day.intent = { text, at: Date.now() };
        await chrome.storage.local.set({ day: fresh.day });
      });
      const send = (m) => open && port.postMessage(m);
      if (!settings.aiEnabled || !(await agentServerUp())) {
        send({ type: 'agent_offline', reason: settings.aiEnabled ? 'agent server not running' : 'AI is turned off' });
        return send({ type: 'end' });
      }
      intentAbort = new AbortController();
      send({ type: 'agent_start', mode: 'intent' });
      try {
        await runAgent({ query: intentGoal(settings, day, msg.site, text), label: 'intention check', send, signal: intentAbort.signal });
      } catch (e) {
        if (!intentAbort.signal.aborted) send({ type: 'agent', ev: { type: 'fatal', message: String(e.message || e) } });
      }
      send({ type: 'end' });
    }
  });
});

// ---------- Agent tools that need browser data ----------
// The Python agent (python/agent.py) asks for these through the server; runAgent() runs them here.
// Arguments were already checked against the schema in python/tools.py, but we check again.
const toMin = (sec) => Math.round((sec || 0) / 6) / 10; // one decimal

const agentTools = {
  async get_scroll_stats({ days = 7 }) {
    days = Math.max(1, Math.min(30, Number(days) || 7));
    const { settings, day } = await load();
    const { history = {} } = await chrome.storage.local.get('history');
    const out = [];
    for (let i = 0; i < days; i++) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toLocaleDateString('en-CA');
      const rec = i === 0 ? day.seconds : history[key];
      out.push(
        rec
          ? { date: key, instagram_min: toMin(rec.instagram), x_min: toMin(rec.twitter), total_min: toMin((rec.instagram || 0) + (rec.twitter || 0)), tracked: true }
          : { date: key, tracked: false, note: 'no data (ScrollBreak was not tracking yet)' }
      );
    }
    const tracked = out.filter((d) => d.tracked);
    return {
      today: today(),
      days: out,
      total_min: Math.round(tracked.reduce((a, d) => a + d.total_min, 0) * 10) / 10,
      tracked_days: tracked.length,
      nudge_after_min: settings.thresholdMin
    };
  },

  // Monitoring: lock the feed after `minutes` more minutes of active scrolling (checked on every tick).
  async set_session_limit({ minutes }) {
    const m = Number(minutes);
    if (!Number.isInteger(m) || m < 1 || m > 30) return { error: `"minutes" must be a whole number 1-30, got ${JSON.stringify(minutes)}.` };
    const { day } = await load();
    const t = totalOf(day);
    day.nextNudgeAt = t + m * 60;
    day.session = { minutes: m, intent: (day.intent && day.intent.text) || '', endsAtSec: day.nextNudgeAt };
    await chrome.storage.local.set({ day });
    return {
      minutes: m,
      today_min: toMin(t),
      locks_at_min: toMin(day.nextNudgeAt),
      status: `monitoring: the feed locks after ${m} more minutes of scrolling, then the break starts with reading suggestions`
    };
  }
};

const handlers = {

  // From content script every few seconds while the user is actively on the site.
  tick: (msg) =>
    serial(async () => {
      const { settings, day, stats } = await load();
      const site = msg.site === 'instagram' ? 'instagram' : 'twitter';
      // During a break the feed stays locked everywhere; don't count time.
      if (settings.enabled && day.lockUntil && Date.now() < day.lockUntil) {
        return { nudge: true, lockUntil: day.lockUntil, lockReason: day.lockReason, totalSec: totalOf(day), seconds: day.seconds, breakMin: settings.breakMin };
      }
      day.seconds[site] = (day.seconds[site] || 0) + Math.min(msg.seconds || 0, 10);
      const t = totalOf(day);
      let nudge = false;
      if (settings.enabled && t >= day.nextNudgeAt) {
        nudge = true;
        // Why it locked: the agent's intention window ran out, or the daily limit was reached.
        day.lockReason =
          day.session && t >= day.session.endsAtSec
            ? { type: 'session', minutes: day.session.minutes, intent: day.session.intent }
            : { type: 'limit' };
        day.session = null;
        // After this break the normal rule applies again: the next break after "Nudge me after every" more minutes.
        day.lastLockAtSec = t;
        day.nextNudgeAt = t + settings.thresholdMin * 60;
        day.lockUntil = Date.now() + settings.breakMin * 60_000;
        stats.nudges++;
        if (breakRun && breakRun.lockUntil === 'pending' && Date.now() - breakRun.startedAt < 10 * 60_000) {
          breakRun.lockUntil = day.lockUntil; // the plan made in advance belongs to this break
          persistRun(breakRun);
        }
      } else if (settings.enabled && settings.aiEnabled && day.nextNudgeAt - t <= 120) {
        // Under 2 minutes until the lock: start planning the break now so the links are ready when it locks
        // (even if Gemini is slow and needs retries).
        const fresh = breakRun && breakRun.lockUntil === 'pending' && Date.now() - breakRun.startedAt < 10 * 60_000;
        if (!fresh) {
          const reason =
            day.session && day.nextNudgeAt === day.session.endsAtSec
              ? { type: 'session', minutes: day.session.minutes, intent: day.session.intent }
              : { type: 'limit' };
          breakRun = startBreakRun(settings, { ...day, lockReason: reason }, site, 'pending', Math.round(day.nextNudgeAt / 60));
        }
      }
      await chrome.storage.local.set({ day, stats });
      setBadge(day, settings);
      return { nudge, lockUntil: day.lockUntil, lockReason: day.lockReason, totalSec: t, seconds: day.seconds, breakMin: settings.breakMin };
    }),

  getSuggestions: () => getSuggestions(),

  // Content scripts ask on page load whether the feed is currently locked.
  lockStatus: () =>
    serial(async () => {
      const { settings, day } = await load();
      const locked = settings.enabled && !!day.lockUntil && Date.now() < day.lockUntil;
      // Ask for an intention when the app opens, at most once every 30 minutes.
      const askIntent = !locked && settings.enabled && settings.intentCheck && (!day.intent || Date.now() - day.intent.at > 30 * 60_000);
      const nextBreakInSec = Math.max(0, (day.nextNudgeAt || 0) - totalOf(day));
      return { locked, askIntent, thresholdMin: settings.thresholdMin, nextBreakInSec, lockUntil: day.lockUntil, lockReason: day.lockReason, totalSec: totalOf(day), seconds: day.seconds, breakMin: settings.breakMin };
    }),

  openLink: (msg, sender) =>
    serial(async () => {
      const { stats } = await load();
      stats.reads++;
      await chrome.storage.local.set({ stats });
      const opts = { url: msg.url, active: true };
      if (sender.tab) opts.index = sender.tab.index + 1;
      await chrome.tabs.create(opts);
      return { ok: true };
    }),

  closeTab: (msg, sender) =>
    serial(async () => {
      const { stats } = await load();
      stats.closes++;
      await chrome.storage.local.set({ stats });
      if (sender.tab) await chrome.tabs.remove(sender.tab.id);
      return { ok: true };
    }),

  status: () =>
    serial(async () => {
      const { settings, day, stats } = await load();
      const lockLeftSec = day.lockUntil && Date.now() < day.lockUntil ? Math.ceil((day.lockUntil - Date.now()) / 1000) : 0;
      return { settings, day, stats, totalSec: totalOf(day), lockLeftSec, aiReady: keyLooksSet(), models: Object.keys(PRICES) };
    }),

  saveSettings: (msg) =>
    serial(async () => {
      if (breakRun && breakRun.done) breakRun = null; // settings changed: next lock card plans afresh
      const { settings, day } = await load();
      const next = { ...settings, ...msg.settings };
      next.thresholdMin = Math.max(1, Math.min(240, Number(next.thresholdMin) || DEFAULTS.thresholdMin));
      next.breakMin = Math.max(MIN_BREAK_MIN, Math.min(60, Number(next.breakMin) || DEFAULTS.breakMin));
      next.interests = String(next.interests || '').slice(0, 300);
      next.aiEnabled = next.aiEnabled !== false;
      next.intentCheck = next.intentCheck !== false;
      if (!PRICES[next.aiModel]) next.aiModel = DEFAULT_MODEL;
      if (!day.session) day.nextNudgeAt = (day.lastLockAtSec || 0) + next.thresholdMin * 60; // keep an agent-set visit window
      await chrome.storage.local.set({ settings: next, day });
      setBadge(day, next);
      return { settings: next };
    }),

  // Makes the next tick on Instagram/X show the nudge (handy for demos).
  testNudge: () =>
    serial(async () => {
      const { day } = await load();
      day.nextNudgeAt = 0;
      await chrome.storage.local.set({ day });
      return { ok: true };
    }),

  resetToday: () =>
    serial(async () => {
      const { settings } = await load();
      const day = { date: today(), seconds: { instagram: 0, twitter: 0 }, nextNudgeAt: settings.thresholdMin * 60 };
      await chrome.storage.local.set({ day });
      setBadge(day, settings);
      return { ok: true };
    })
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const h = handlers[msg && msg.type];
  if (!h) return false;
  Promise.resolve(h(msg, sender)).then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true; // keep channel open for async response
});

chrome.runtime.onStartup.addListener(async () => {
  const { settings, day } = await load();
  setBadge(day, settings);
});
