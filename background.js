// ScrollBreak background service worker (ES module)
// Tracks active time on Instagram / X, decides when to nudge, and asks Gemini to pick reads.

import { GEMINI_API_KEY } from './config.js'; // git-ignored; copy config.example.js to create it
import { getAiSuggestions, partialMessage, DEFAULT_MODEL, PRICES } from './ai.js';

const DEFAULTS = {
  enabled: true,
  thresholdMin: 15,
  snoozeMin: 5,
  breakMin: 5,
  myLinks: '',
  aiEnabled: true,
  aiModel: DEFAULT_MODEL,
  interests: ''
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
  { title: 'A random Wikipedia rabbit hole', url: 'https://en.wikipedia.org/wiki/Special:Random', source: 'Wikipedia' }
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
  const d = await chrome.storage.local.get(['settings', 'day', 'stats']);
  const settings = { ...DEFAULTS, ...(d.settings || {}) };
  let day = d.day;
  if (!day || day.date !== today()) {
    day = { date: today(), seconds: { instagram: 0, twitter: 0 }, nextNudgeAt: settings.thresholdMin * 60 };
  }
  const stats = { nudges: 0, reads: 0, closes: 0, ...(d.stats || {}) };
  return { settings, day, stats };
}

function setBadge(day, settings) {
  const t = totalOf(day);
  const m = Math.floor(t / 60);
  chrome.action.setBadgeText({ text: m > 0 ? `${m}m` : '' });
  chrome.action.setBadgeBackgroundColor({ color: t >= settings.thresholdMin * 60 ? '#e5484d' : '#6e56cf' });
}

function parseMyLinks(text) {
  return (text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const i = l.lastIndexOf('|');
      const title = i >= 0 ? l.slice(0, i).trim() : '';
      const url = (i >= 0 ? l.slice(i + 1) : l).trim();
      if (!/^https?:\/\//i.test(url)) return null;
      return { title: title || url.replace(/^https?:\/\/(www\.)?/, ''), url, source: 'From your reading list' };
    })
    .filter(Boolean);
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
  const { settings } = await load();
  const mine = shuffle(parseMyLinks(settings.myLinks)).slice(0, 1);
  const hn = await fetchHN(1);
  const out = [];
  const seen = new Set();
  for (const s of [...mine, ...hn, ...shuffle(CURATED)]) {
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

async function buildCandidates(settings) {
  const mine = parseMyLinks(settings.myLinks).slice(0, 10);
  const hn = await fetchHN(6);
  const out = [];
  const seen = new Set();
  for (const c of [...mine, ...hn, ...CURATED]) {
    if (seen.has(c.url)) continue;
    seen.add(c.url);
    out.push({ title: c.title, url: c.url, source: c.source });
  }
  return out.slice(0, 30);
}

// One AI answer per break: reloading a locked tab reuses it instead of paying for another call.
let cachedAi = null; // { lockUntil, payload }

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ai-coach') return;
  const abort = new AbortController();
  let closed = false;
  port.onDisconnect.addListener(() => {
    closed = true;
    abort.abort(); // card closed mid-stream: stop paying for tokens
  });
  const send = (m) => {
    if (!closed) port.postMessage(m);
  };

  port.onMessage.addListener(async (msg) => {
    if (msg.type !== 'start') return;
    const { settings, day } = await load();
    const fallback = async (reason) => {
      const { suggestions } = await getSuggestions();
      send({ type: 'fallback', reason, suggestions });
    };

    if (!settings.aiEnabled) return fallback('AI suggestions are turned off');
    if (!keyLooksSet()) return fallback('No Gemini API key in config.js');
    if (cachedAi && day.lockUntil && cachedAi.lockUntil === day.lockUntil) {
      return send({ ...cachedAi.payload, meta: { ...cachedAi.payload.meta, cached: true } });
    }

    const candidates = await buildCandidates(settings);
    const site = msg.site === 'instagram' ? 'Instagram' : 'X (Twitter)';
    const minutes = Math.round((day.seconds.instagram + day.seconds.twitter) / 60);
    const model = PRICES[settings.aiModel] ? settings.aiModel : DEFAULT_MODEL;
    send({ type: 'thinking', model });

    let lastShown = '';
    try {
      const result = await getAiSuggestions({
        apiKey: GEMINI_API_KEY,
        model,
        input: { site, minutes, interests: settings.interests, candidates },
        signal: abort.signal,
        timeoutMs: 20000, // nobody waits longer than this on a lock card
        transportTries: 2,
        onText: (text) => {
          const m = partialMessage(text);
          if (m !== lastShown) {
            lastShown = m;
            send({ type: 'delta', message: m });
          }
        },
        onEvent: (e) => {
          console.log('[ScrollBreak AI]', e);
          if (e.type === 'validation_retry') send({ type: 'retry', errors: e.errors });
        }
      });
      console.log('[ScrollBreak AI] result', result);

      if (!result.ok) return fallback(`Reply failed validation twice: ${result.errors[0]}`);

      // Attach the source label from our candidate list (the model only returns url/title/why).
      const byUrl = new Map(candidates.map((c) => [c.url, c]));
      const picks = result.data.picks.map((p) => ({ ...p, source: (byUrl.get(p.url) || {}).source || '' }));
      const payload = {
        type: 'done',
        message: result.data.message,
        offline_idea: result.data.offline_idea,
        picks,
        meta: {
          model,
          attempts: result.attempts,
          ttftMs: result.ttftMs,
          totalMs: result.totalMs,
          costUSD: result.costUSD
        }
      };
      if (day.lockUntil) cachedAi = { lockUntil: day.lockUntil, payload };
      send(payload);
    } catch (e) {
      if (abort.signal.aborted) return;
      console.warn('[ScrollBreak AI] failed', e);
      fallback(`Gemini unavailable (${String(e.message || e).slice(0, 80)})`);
    }
  });
});

const handlers = {
  // From content script every few seconds while the user is actively on the site.
  tick: (msg) =>
    serial(async () => {
      const { settings, day, stats } = await load();
      const site = msg.site === 'instagram' ? 'instagram' : 'twitter';
      // During a break the feed stays locked everywhere; don't count time.
      if (settings.enabled && day.lockUntil && Date.now() < day.lockUntil) {
        return { nudge: true, lockUntil: day.lockUntil, totalSec: totalOf(day), seconds: day.seconds, breakMin: settings.breakMin };
      }
      day.seconds[site] = (day.seconds[site] || 0) + Math.min(msg.seconds || 0, 10);
      const t = totalOf(day);
      let nudge = false;
      if (settings.enabled && t >= day.nextNudgeAt) {
        nudge = true;
        day.nextNudgeAt = t + settings.snoozeMin * 60;
        day.lockUntil = Date.now() + settings.breakMin * 60_000;
        stats.nudges++;
      }
      await chrome.storage.local.set({ day, stats });
      setBadge(day, settings);
      return { nudge, lockUntil: day.lockUntil, totalSec: t, seconds: day.seconds, breakMin: settings.breakMin };
    }),

  getSuggestions: () => getSuggestions(),

  // Content scripts ask on page load whether the feed is currently locked.
  lockStatus: () =>
    serial(async () => {
      const { settings, day } = await load();
      const locked = settings.enabled && !!day.lockUntil && Date.now() < day.lockUntil;
      return { locked, lockUntil: day.lockUntil, totalSec: totalOf(day), seconds: day.seconds, breakMin: settings.breakMin };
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
      const { settings, day } = await load();
      const next = { ...settings, ...msg.settings };
      next.thresholdMin = Math.max(1, Math.min(240, Number(next.thresholdMin) || DEFAULTS.thresholdMin));
      next.snoozeMin = Math.max(1, Math.min(120, Number(next.snoozeMin) || DEFAULTS.snoozeMin));
      next.breakMin = Math.max(1, Math.min(60, Number(next.breakMin) || DEFAULTS.breakMin));
      next.interests = String(next.interests || '').slice(0, 300);
      next.aiEnabled = next.aiEnabled !== false;
      if (!PRICES[next.aiModel]) next.aiModel = DEFAULT_MODEL;
      day.nextNudgeAt = next.thresholdMin * 60;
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
