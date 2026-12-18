// ScrollBreak content script: runs on instagram.com, x.com, twitter.com
(() => {
  if (window.__scrollBreakLoaded) return;
  window.__scrollBreakLoaded = true;

  const site = location.hostname.includes('instagram') ? 'instagram' : 'twitter';
  const TICK_SEC = 5;
  const IDLE_MS = 60_000;

  let lastActivity = Date.now();
  let overlayOpen = false;

  for (const ev of ['scroll', 'wheel', 'mousemove', 'keydown', 'touchstart', 'click']) {
    window.addEventListener(ev, () => (lastActivity = Date.now()), { passive: true, capture: true });
  }

  const videoPlaying = () =>
    [...document.querySelectorAll('video')].some((v) => !v.paused && !v.ended && v.readyState > 2);

  const isActive = () =>
    document.visibilityState === 'visible' &&
    document.hasFocus() &&
    (Date.now() - lastActivity < IDLE_MS || videoPlaying());

  const timer = setInterval(async () => {
    if (overlayOpen || !isActive()) return;
    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'tick', site, seconds: TICK_SEC });
    } catch {
      clearInterval(timer); // extension was reloaded; this old script is orphaned
      return;
    }
    if (res && res.nudge) showOverlay(res);
  }, TICK_SEC * 1000);

  // If a break is already running (e.g. user opened a fresh Instagram/X tab), lock right away.
  chrome.runtime
    .sendMessage({ type: 'lockStatus' })
    .then((res) => { if (res && res.locked) showOverlay(res); })
    .catch(() => {});

  const clock = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const fmt = (sec) => {
    const m = Math.round(sec / 60);
    if (m < 60) return `${m} min`;
    return `${Math.floor(m / 60)} h ${m % 60} min`;
  };

  const domain = (url) => {
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
  };

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const CSS = `
    :host { all: initial; }
    .backdrop {
      position: fixed; inset: 0; z-index: 2147483647;
      background: rgba(12, 10, 20, 0.72);
      backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
      display: flex; align-items: center; justify-content: center; padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      animation: fade .25s ease-out;
    }
    @keyframes fade { from { opacity: 0 } to { opacity: 1 } }
    @keyframes rise { from { transform: translateY(16px); opacity: 0 } to { transform: none; opacity: 1 } }
    .card {
      width: 100%; max-width: 520px; max-height: calc(100vh - 32px); overflow: auto;
      background: #fff; color: #1a1523; border-radius: 20px; padding: 28px;
      box-shadow: 0 30px 80px rgba(0,0,0,.35); animation: rise .3s ease-out;
    }
    .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #6e56cf; }
    h1 { font-size: 24px; line-height: 1.25; margin: 8px 0 6px; font-weight: 750; }
    .sub { font-size: 14px; color: #6f6e77; margin: 0 0 18px; line-height: 1.5; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .item {
      display: block; width: 100%; text-align: left; cursor: pointer; font: inherit; color: inherit;
      background: #f9f8fc; border: 1px solid #e9e8ef; border-radius: 14px; padding: 14px 16px;
      transition: border-color .15s, background .15s, transform .15s;
    }
    .item:hover { border-color: #6e56cf; background: #f5f2ff; transform: translateY(-1px); }
    .src { font-size: 11px; font-weight: 600; color: #6e56cf; text-transform: uppercase; letter-spacing: .04em; }
    .title { font-size: 15px; font-weight: 650; margin: 4px 0 2px; line-height: 1.35; }
    .dom { font-size: 12px; color: #8e8c99; }
    .loading { font-size: 14px; color: #8e8c99; padding: 18px 0; text-align: center; }
    [hidden] { display: none !important; }
    .coach { background: #f5f2ff; border: 1px solid #e2dcff; border-radius: 14px; padding: 12px 14px; margin: 0 0 12px; }
    .coach-label { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #6e56cf; }
    .coach-text { font-size: 15px; line-height: 1.45; margin: 6px 0 0; min-height: 22px; }
    .coach-text.typing::after { content: "▍"; color: #6e56cf; animation: blink 1s steps(1) infinite; }
    @keyframes blink { 50% { opacity: 0 } }
    .why { font-size: 13px; color: #4f4d59; margin: 2px 0 4px; line-height: 1.4; }
    .offline { font-size: 13px; margin-top: 12px; padding: 10px 12px; border-radius: 12px; background: #f1faf3; color: #1d5c32; }
    .meta { font-size: 11px; color: #8e8c99; margin-top: 10px; text-align: center; }
    .actions { display: flex; gap: 10px; margin-top: 20px; flex-wrap: wrap; }
    button.btn {
      flex: 1; min-width: 140px; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer;
      border-radius: 12px; padding: 11px 14px; border: 1px solid #e0dee8; background: #fff; color: #1a1523;
    }
    button.btn:hover { background: #f4f3f8; }
    .timer { margin-top: 18px; text-align: center; }
    .timer-label { font-size: 13px; color: #6f6e77; }
    .timer-clock { font-size: 34px; font-weight: 750; font-variant-numeric: tabular-nums; margin: 2px 0 8px; }
    .timer-bar { height: 6px; background: #e9e8ef; border-radius: 6px; overflow: hidden; }
    .timer-bar div { height: 100%; width: 0; background: #6e56cf; transition: width .5s linear; }
    @media (prefers-color-scheme: dark) {
      .timer-label { color: #a09fa8; }
      .timer-bar { background: #34303f; }
      .timer-bar div { background: #9e8cfc; }
    }
    button.primary { background: #1a1523; color: #fff; border-color: #1a1523; }
    button.primary:hover { background: #33294a; }
    @media (prefers-color-scheme: dark) {
      .card { background: #1c1a24; color: #ecebf1; }
      .sub, .dom { color: #a09fa8; }
      .coach { background: #2a2540; border-color: #3d3560; }
      .coach-label { color: #9e8cfc; }
      .why { color: #c9c7d1; }
      .offline { background: #1b2e22; color: #9fdcb0; }
      .item { background: #24212e; border-color: #34303f; }
      .item:hover { background: #2c2740; border-color: #9e8cfc; }
      .src, .eyebrow { color: #9e8cfc; }
      button.btn { background: #24212e; color: #ecebf1; border-color: #34303f; }
      button.btn:hover { background: #2c2938; }
      button.primary { background: #ecebf1; color: #1a1523; border-color: #ecebf1; }
      button.primary:hover { background: #d8d6e0; }
    }
  `;

  async function showOverlay(info) {
    if (overlayOpen) return;
    overlayOpen = true;
    document.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch {} });

    const host = document.createElement('div');
    host.id = 'scrollbreak-root';
    const root = host.attachShadow({ mode: 'closed' });
    const ig = info.seconds.instagram || 0;
    const tw = info.seconds.twitter || 0;
    const parts = [];
    if (ig >= 30) parts.push(`${fmt(ig)} on Instagram`);
    if (tw >= 30) parts.push(`${fmt(tw)} on X`);

    root.innerHTML = `
      <style>${CSS}</style>
      <div class="backdrop" role="dialog" aria-modal="true" aria-label="ScrollBreak">
        <div class="card">
          <div class="eyebrow">ScrollBreak</div>
          <h1>You've scrolled for ${fmt(info.totalSec)} today.</h1>
          <p class="sub">${parts.length ? esc(parts.join(' and ')) + '. ' : ''}The feed will still be there. Here's something worth your attention instead:</p>
          <div class="coach" hidden>
            <div class="coach-label">✨ Gemini</div>
            <p class="coach-text"></p>
          </div>
          <div class="list"><div class="loading">Finding something good to read…</div></div>
          <div class="offline" hidden></div>
          <div class="meta" hidden></div>
          <div class="actions">
            <button class="btn primary" data-act="close">Close this tab</button>
          </div>
          <div class="timer">
            <div class="timer-label">Try something else for ${info.breakMin} min first</div>
            <div class="timer-clock">${clock(info.lockUntil - Date.now())}</div>
            <div class="timer-bar"><div></div></div>
          </div>
        </div>
      </div>`;
    document.documentElement.appendChild(host);

    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    // No dismiss button: the feed stays locked until the break timer runs out.
    // Switching tabs or reloading doesn't help: the lock lives in the background.
    const totalMs = info.breakMin * 60_000;
    const clockEl = root.querySelector('.timer-clock');
    const barEl = root.querySelector('.timer-bar div');
    const countdown = setInterval(() => {
      const left = info.lockUntil - Date.now();
      clockEl.textContent = clock(left);
      barEl.style.width = `${Math.min(100, (1 - left / totalMs) * 100)}%`;
      if (left <= 0) close();
    }, 500);

    const close = () => {
      clearInterval(countdown);
      host.remove();
      document.documentElement.style.overflow = prevOverflow;
      overlayOpen = false;
      lastActivity = Date.now();
    };

    // Stop the page from receiving keyboard shortcuts (e.g. j/k scrolling) while open.
    root.addEventListener('keydown', (e) => e.stopPropagation());

    root.querySelector('[data-act="close"]').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'closeTab' }).catch(() => {});
    });

    const list = root.querySelector('.list');
    const coach = root.querySelector('.coach');
    const coachText = root.querySelector('.coach-text');
    const coachLabel = root.querySelector('.coach-label');
    const offline = root.querySelector('.offline');
    const meta = root.querySelector('.meta');

    const renderList = (items) => {
      if (!items || !items.length) {
        list.innerHTML = '<div class="loading">Couldn\'t load suggestions, but a walk outside is always a good one.</div>';
        return;
      }
      list.innerHTML = items
        .map(
          (s, i) => `
          <button class="item" data-i="${i}">
            ${s.source ? `<div class="src">${esc(s.source)}</div>` : ''}
            <div class="title">${esc(s.title)}</div>
            ${s.why ? `<div class="why">${esc(s.why)}</div>` : ''}
            <div class="dom">${esc(domain(s.url))} →</div>
          </button>`
        )
        .join('');
      list.querySelectorAll('.item').forEach((el) =>
        el.addEventListener('click', () => {
          const s = items[Number(el.dataset.i)];
          chrome.runtime.sendMessage({ type: 'openLink', url: s.url }).catch(() => {});
        })
      );
    };

    // Stream the AI coach's reply over a long-lived port.
    let port;
    try {
      port = chrome.runtime.connect({ name: 'ai-coach' });
    } catch {
      renderList([]);
      return;
    }
    port.onMessage.addListener((m) => {
      if (m.type === 'thinking') {
        coach.hidden = false;
        coachLabel.textContent = `✨ ${prettyModel(m.model)} is picking reads for you`;
        coachText.classList.add('typing');
      } else if (m.type === 'delta') {
        coachText.textContent = m.message;
      } else if (m.type === 'retry') {
        coachLabel.textContent = '✨ Reply failed validation, retrying once…';
        coachText.textContent = '';
      } else if (m.type === 'done') {
        coachText.classList.remove('typing');
        coachText.textContent = m.message;
        coachLabel.textContent = `✨ Picked by ${prettyModel(m.meta.model)}`;
        offline.hidden = false;
        offline.textContent = `Or step away: ${m.offline_idea}`;
        meta.hidden = false;
        meta.textContent =
          `Validated JSON ✓ · ${m.meta.attempts === 1 ? 'first try' : 'after 1 retry'} · ` +
          `${(m.meta.totalMs / 1000).toFixed(1)}s · $${m.meta.costUSD.toFixed(5)}`;
        renderList(m.picks);
        port.disconnect();
      } else if (m.type === 'fallback') {
        coach.hidden = true;
        meta.hidden = false;
        meta.textContent = `Showing regular picks: ${m.reason}`;
        renderList(m.suggestions);
        port.disconnect();
      }
    });
    port.postMessage({ type: 'start', site });
  }

  function prettyModel(id) {
    return String(id || 'Gemini')
      .replace(/^gemini-/, 'Gemini ')
      .replace(/-lite$/, ' Lite')
      .replace(/-flash/, ' Flash');
  }
})();
