// ScrollBreak content script: runs on instagram.com, x.com, twitter.com
//
// Two cards, both driven by the AI agent (python/agent.py via background.js):
//   1. Intention check: when you open the site, "What are you here for?" The agent plans around your answer.
//   2. Break coach: when you reach your daily limit the feed locks and the agent plans your break.
// While the agent works, a little buddy animates with a friendly status line and the agent's message streams in.
// The full reasoning chain (every LLM call, tool call and result) is in the server terminal and in logs/.
(() => {
  if (window.__scrollBreakLoaded) return;
  window.__scrollBreakLoaded = true;

  const site = location.hostname.includes('instagram') ? 'instagram' : 'twitter';
  const siteLabel = site === 'instagram' ? 'Instagram' : 'X';
  const TICK_SEC = 5;
  const IDLE_MS = 60_000;

  let lastActivity = Date.now();
  let overlayOpen = false; // while any card is open, time isn't counted
  let closeCurrent = null;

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
    if (res && res.nudge) showBreakCard(res);
  }, TICK_SEC * 1000);

  // On page load: lock right away if a break is running, otherwise maybe ask for an intention.
  chrome.runtime
    .sendMessage({ type: 'lockStatus' })
    .then((res) => {
      if (!res) return;
      if (res.locked) showBreakCard(res);
      else if (res.askIntent) showIntentCard(res);
    })
    .catch(() => {});

  // ---------- helpers ----------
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
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  function prettyModel(id) {
    return String(id || 'Gemini').replace(/^gemini-/, 'Gemini ').replace(/-lite$/, ' Lite').replace(/-flash/, ' Flash');
  }

  // ---------- the card shell ----------
  function openCard(innerHtml) {
    overlayOpen = true;
    document.querySelectorAll('video').forEach((v) => { try { v.pause(); } catch {} });
    const host = document.createElement('div');
    host.id = 'scrollbreak-root';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${CSS}</style><div class="backdrop" role="dialog" aria-modal="true" aria-label="ScrollBreak"><div class="card">${innerHtml}</div></div>`;
    document.documentElement.appendChild(host);
    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    // Keep the site's keyboard shortcuts (j/k, space...) from firing while typing in the card.
    for (const t of ['keydown', 'keyup', 'keypress']) root.addEventListener(t, (e) => e.stopPropagation());
    const cleanups = [];
    const close = () => {
      cleanups.forEach((f) => f());
      host.remove();
      document.documentElement.style.overflow = prevOverflow;
      overlayOpen = false;
      closeCurrent = null;
      lastActivity = Date.now();
    };
    closeCurrent = close;
    return { root, close, onClose: (f) => cleanups.push(f) };
  }

  // The buddy: a cute looping character + one friendly line about what the agent is doing right now.
  // (No raw chain for the user; the full chain is logged by the server.)
  const IDLE_LINES = [
    'Still here! Good reads take a sec…',
    'Roll your shoulders while I look 🙆',
    'Sip some water? I\'m nearly done 💧',
    'Picking only the good stuff…',
    'Almost there, promise ✨'
  ];
  function buddyRenderer(root) {
    const box = root.querySelector('.buddy');
    const line = root.querySelector('.buddy-line');
    let lastSet = Date.now();
    let idle = 0;
    let stopped = false;
    const say = (t) => {
      if (stopped) return;
      line.textContent = t;
      lastSet = Date.now();
    };
    // If nothing new happens for a while, keep the user company with a rotating line.
    const iv = setInterval(() => {
      if (!stopped && Date.now() - lastSet > 7000) say(IDLE_LINES[idle++ % IDLE_LINES.length]);
    }, 1000);
    const toolLine = (name, args) => {
      switch (name) {
        case 'get_scroll_stats': return 'Peeking at how long you\'ve scrolled…';
        case 'search_articles': return `Hunting for reads about ${args && args.topic ? args.topic : 'your interests'}…`;
        case 'get_reading_time': return 'Checking a read fits your break…';
        case 'calculate': return 'Doing a little math…';
        case 'show_picks': return 'Found something good!';
        case 'set_session_limit': return 'Setting your timer…';
        default: return 'Working on it…';
      }
    };
    return {
      show(t) {
        if (stopped) return;
        box.hidden = false;
        say(t || 'Waking up…');
      },
      status(t) { say(t); },
      stop() {
        stopped = true;
        clearInterval(iv);
        box.hidden = true;
      },
      event(ev) {
        switch (ev.type) {
          case 'start': this.show('Waking up…'); break;
          case 'llm_call': if (ev.step === 1) say('Thinking about you…'); break;
          case 'llm_retry': say('Gemini is a bit busy, trying again…'); break;
          case 'stalled': say('Still working on it, hang tight…'); break;
          case 'tool_call': say(toolLine(ev.name, ev.args)); break;
          case 'tool_result': if (!ev.ok) say('That one didn\'t work, trying another…'); break;
          case 'final': case 'fatal': case 'done': this.stop(); break;
        }
      }
    };
  }

  // Watches a port: if nothing arrives for a while, or the connection drops, tell the user instead of freezing.
  function watchPort(port, chain, onLost, onClose) {
    let last = Date.now();
    let ended = false;
    let warned = false;
    const iv = setInterval(() => {
      if (!ended && !warned && Date.now() - last > 45_000) {
        warned = true;
        chain.event({ type: 'stalled' });
      }
    }, 5000);
    onClose(() => clearInterval(iv));
    port.onDisconnect.addListener(() => {
      clearInterval(iv);
      if (!ended) onLost();
    });
    return (m) => {
      last = Date.now();
      warned = false;
      if (m.type === 'end') {
        ended = true;
        clearInterval(iv);
      }
    };
  }

  function renderPicks(list, items, onOpen) {
    if (!items || !items.length) {
      list.innerHTML = '<div class="loading">Couldn\'t load suggestions, but a walk outside is always a good one.</div>';
      return;
    }
    items = items.slice(0, 2); // at most 2: fewer choices, easier to actually start reading
    list.innerHTML = items
      .map((s, i) => {
        const src = s.minutes != null ? `📖 ${s.minutes} min read` : s.source || '';
        return `
        <button class="item" data-i="${i}">
          ${src ? `<div class="src">${esc(src)}</div>` : ''}
          <div class="title">${esc(s.title)}</div>
          ${s.why ? `<div class="why">${esc(s.why)}</div>` : ''}
          <div class="dom">${esc(domain(s.url))} →</div>
        </button>`;
      })
      .join('');
    list.querySelectorAll('.item').forEach((b) =>
      b.addEventListener('click', () => {
        const s = items[Number(b.dataset.i)];
        chrome.runtime.sendMessage({ type: 'openLink', url: s.url }).catch(() => {});
        if (onOpen) onOpen();
      })
    );
  }

  const AGENT_HTML = `
    <div class="buddy" hidden aria-live="polite">
      <svg class="buddy-svg" viewBox="0 0 80 80" aria-hidden="true">
        <ellipse class="b-shadow" cx="40" cy="74" rx="17" ry="3.5"/>
        <g class="b-body">
          <path class="b-sprout" d="M40 16c0-6 3-9 8-10-1 5-4 8-8 10zM40 16c0-5-2-8-7-9 1 5 3 7 7 9z"/>
          <path class="b-blob" d="M40 15c15 0 24 11 24 27 0 15-10 24-24 24S16 57 16 42c0-16 9-27 24-27z"/>
          <ellipse class="b-shine" cx="31" cy="27" rx="6" ry="3" transform="rotate(-25 31 27)"/>
          <g class="b-eyes"><ellipse cx="32" cy="40" rx="3.2" ry="4.2"/><ellipse cx="48" cy="40" rx="3.2" ry="4.2"/></g>
          <circle class="b-cheek" cx="25" cy="47" r="3.5"/><circle class="b-cheek" cx="55" cy="47" r="3.5"/>
          <path class="b-mouth" d="M36 48q4 4 8 0"/>
          <g class="b-book"><path d="M26 56l14 3 14-3v9l-14 3-14-3z"/><path class="b-page" d="M40 59v9"/></g>
        </g>
      </svg>
      <div class="buddy-line">Waking up…</div>
      <div class="buddy-dots"><i></i><i></i><i></i></div>
    </div>`;

  // ---------- 1. Intention check ----------
  function showIntentCard(info) {
    if (overlayOpen) return;
    const { root, close, onClose } = openCard(`
      <div class="eyebrow">ScrollBreak</div>
      <h1>What are you here for?</h1>
      <p class="sub">You've scrolled ${fmt(info.totalSec)} on Instagram + X today. ${info.nextBreakInSec > 0 ? `<b>Next break after ${Math.ceil(info.nextBreakInSec / 60)} more min of scrolling.</b>` : '<b>Your next break starts as soon as you scroll.</b>'} Say why you're opening ${siteLabel}, and the agent will help you stick to it.</p>
      <form class="ask">
        <input class="q" maxlength="200" placeholder="e.g. reply to a message from Riya" autocomplete="off">
        <button class="btn primary go" type="submit">Go</button>
      </form>
      <div class="chips">
        <button type="button" data-q="Reply to a message">💬 Reply to a message</button>
        <button type="button" data-q="Look up something specific">🔎 Look something up</button>
        <button type="button" data-q="Post something">📸 Post something</button>
        <button type="button" data-q="Nothing really, I'm just bored">🥱 Just bored</button>
      </div>
      <div class="coach" hidden>
        <div class="coach-label">ScrollBreak</div>
        <p class="coach-text"></p>
      </div>
      <div class="list" hidden></div>
      ${AGENT_HTML}
      <div class="actions" hidden>
        <button class="btn continue">Continue to ${siteLabel}</button>
        <button class="btn primary closetab">Close this tab</button>
      </div>`);

    const input = root.querySelector('.q');
    const form = root.querySelector('.ask');
    const chips = root.querySelector('.chips');
    const coach = root.querySelector('.coach');
    const coachText = root.querySelector('.coach-text');
    const list = root.querySelector('.list');
    const actions = root.querySelector('.actions');
    const chain = buddyRenderer(root);
    onClose(() => chain.stop());
    const streamAnswer = (t) => {
      coach.hidden = false;
      coachText.classList.add('typing');
      coachText.textContent = t;
    };
    setTimeout(() => input.focus(), 50);

    let port = null;
    onClose(() => port && port.disconnect());
    root.querySelector('.continue').addEventListener('click', close);
    root.querySelector('.closetab').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'closeTab' }).catch(() => {}));

    const submit = (text) => {
      text = text.trim();
      if (!text || port) return;
      input.value = text;
      input.disabled = true;
      root.querySelector('.go').disabled = true;
      chips.hidden = true;
      chain.show('Thinking about your plan…');
      try {
        port = chrome.runtime.connect({ name: 'ai-coach' });
      } catch {
        return close();
      }
      // Always offer a way out after a few seconds, even if the agent is slow.
      const escape = setTimeout(() => (actions.hidden = false), 8000);
      onClose(() => clearTimeout(escape));
      const seen = watchPort(port, chain, () => {
        chain.stop();
        coach.hidden = false;
        coachText.classList.remove('typing');
        coachText.textContent = `Noted: "${text}". Stick to that and keep it short.`;
        actions.hidden = false;
      }, onClose);
      port.onMessage.addListener((m) => {
        seen(m);
        if (m.type === 'agent_start') chain.show('Thinking about your plan…');
        else if (m.type === 'agent') {
          chain.event(m.ev);
          if (m.ev.type === 'llm_delta' && m.ev.answer) streamAnswer(m.ev.answer);
          if (m.ev.type === 'tool_result' && m.ev.name === 'set_session_limit' && m.ev.ok) {
            actions.hidden = false; // the window is set: they may go now
            root.querySelector('.continue').textContent = `Continue for ${m.ev.result.minutes} min →`;
          }
          if (m.ev.type === 'final') {
            coach.hidden = false;
            coachText.classList.remove('typing');
            coachText.textContent = m.ev.answer;
          }
        } else if (m.type === 'picks') {
          list.hidden = false;
          renderPicks(list, m.picks);
        } else if (m.type === 'agent_offline') {
          chain.stop();
          coach.hidden = false;
          coachText.classList.remove('typing');
          coachText.textContent = `Noted: "${text}". Keep it to that.`;
        } else if (m.type === 'end') {
          chain.stop();
          coachText.classList.remove('typing');
          actions.hidden = false;
        }
      });
      port.postMessage({ type: 'intent', site, text });
    };
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      submit(input.value);
    });
    chips.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => submit(b.dataset.q)));
  }

  // ---------- 2. Break coach (lock card) ----------
  function showBreakCard(info) {
    if (overlayOpen) {
      if (!closeCurrent) return;
      closeCurrent(); // the limit was hit while the intention card was open: the lock wins
    }
    const ig = info.seconds.instagram || 0;
    const tw = info.seconds.twitter || 0;
    const parts = [];
    if (ig >= 30) parts.push(`${fmt(ig)} on Instagram`);
    if (tw >= 30) parts.push(`${fmt(tw)} on X`);

    const { root, close, onClose } = openCard(`
      <div class="eyebrow">ScrollBreak</div>
      <h1>${info.lockReason && info.lockReason.type === 'session' ? `Your ${info.lockReason.minutes}-min window is up.` : `You've scrolled for ${fmt(info.totalSec)} today.`}</h1>
      <p class="sub">${info.lockReason && info.lockReason.type === 'session' && info.lockReason.intent ? `You came to: “${esc(info.lockReason.intent)}”. ` : ''}${parts.length ? esc(parts.join(' and ')) + ' today. ' : ''}The feed will still be there. Here's something worth your attention instead:</p>
      <div class="coach" hidden>
        <div class="coach-label">ScrollBreak</div>
        <p class="coach-text"></p>
      </div>
      ${AGENT_HTML}
      <div class="list-note" hidden></div>
      <div class="list"></div>
      <div class="offline" hidden></div>
      <div class="meta" hidden></div>
      <div class="actions">
        <button class="btn primary closetab">Close this tab</button>
      </div>
      <div class="timer">
        <div class="timer-label">Try something else for ${info.breakMin} min first</div>
        <div class="timer-clock">${clock(info.lockUntil - Date.now())}</div>
        <div class="timer-bar"><div></div></div>
      </div>`);

    // No dismiss button: the feed stays locked until the break timer runs out.
    const totalMs = info.breakMin * 60_000;
    const clockEl = root.querySelector('.timer-clock');
    const barEl = root.querySelector('.timer-bar div');
    const countdown = setInterval(() => {
      const left = info.lockUntil - Date.now();
      clockEl.textContent = clock(left);
      barEl.style.width = `${Math.min(100, (1 - left / totalMs) * 100)}%`;
      if (left <= 0) close();
    }, 500);
    onClose(() => clearInterval(countdown));
    root.querySelector('.closetab').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'closeTab' }).catch(() => {}));

    const list = root.querySelector('.list');
    const coach = root.querySelector('.coach');
    const coachText = root.querySelector('.coach-text');
    const coachLabel = root.querySelector('.coach-label');
    const offline = root.querySelector('.offline');
    const meta = root.querySelector('.meta');
    const chain = buddyRenderer(root);
    onClose(() => chain.stop());
    chain.show('Finding reads for your break…');
    const streamAnswer = (t) => {
      coach.hidden = false;
      coachText.classList.add('typing');
      coachText.textContent = t;
    };
    const note = root.querySelector('.list-note');
    let picked = false; // the agent's (or Session 2's) picks are on the card

    // Only the agent's picks are shown. Regular picks appear only if the agent can't finish.
    const fallbackPicks = (label) =>
      chrome.runtime.sendMessage({ type: 'getSuggestions' }).then((r) => {
        if (!picked && r && r.suggestions) showPicks(r.suggestions, label);
      }).catch(() => {});
    const showPicks = (items, label) => {
      picked = true;
      renderPicks(list, items);
      note.hidden = !label;
      note.textContent = label || '';
    };

    let port;
    try {
      port = chrome.runtime.connect({ name: 'ai-coach' });
    } catch {
      chain.stop();
      renderPicks(list, []);
      return;
    }
    onClose(() => port.disconnect());
    const seen = watchPort(port, chain, () => {
      chain.stop();
      coachText.classList.remove('typing');
      if (!picked) fallbackPicks('Picks for your break');
    }, onClose);
    port.onMessage.addListener((m) => {
      seen(m);
      // Session 3: agent events
      if (m.type === 'agent_start') {
        chain.show('Finding reads for your break…');
      } else if (m.type === 'agent') {
        chain.event(m.ev);
        if (m.ev.type === 'llm_delta' && m.ev.answer) streamAnswer(m.ev.answer);
        if (m.ev.type === 'final') {
          coach.hidden = false;
          coachText.classList.remove('typing');
          coachText.textContent = m.ev.answer;
        }
      } else if (m.type === 'picks') {
        showPicks(m.picks, '📚 Picked for your break');
        chain.status('Writing you a little note…');
      } else if (m.type === 'agent_offline') {
        meta.hidden = false;
        meta.textContent = `Agent unavailable (${m.reason}): showing quick picks instead. Start it with: python3 python/server.py`;
      // Session 2 fallback: one LLM call
      } else if (m.type === 'thinking') {
        chain.show('Picking reads for you…');
      } else if (m.type === 'delta') {
        streamAnswer(m.message);
      } else if (m.type === 'retry') {
        coachLabel.textContent = '✨ Reply failed validation, retrying once…';
        coachText.textContent = '';
      } else if (m.type === 'done') {
        chain.stop();
        coach.hidden = false;
        coachText.classList.remove('typing');
        coachText.textContent = m.message;
        coachLabel.textContent = `✨ Picked by ${prettyModel(m.meta.model)}`;
        offline.hidden = false;
        offline.textContent = `Or step away: ${m.offline_idea}`;
        showPicks(m.picks, '');
      } else if (m.type === 'fallback') {
        chain.stop();
        if (!m.keepCoach) coach.hidden = true;
        meta.hidden = false;
        meta.textContent = `Showing regular picks: ${m.reason}`;
        showPicks(m.suggestions, '');
      } else if (m.type === 'end') {
        chain.stop();
        coachText.classList.remove('typing');
        if (!picked) fallbackPicks('Regular picks');
      }
    });
    port.postMessage({ type: 'start', site });
  }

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
      width: 100%; max-width: 580px; max-height: calc(100vh - 32px); overflow: auto;
      background: #fff; color: #1a1523; border-radius: 20px; padding: 26px;
      box-shadow: 0 30px 80px rgba(0,0,0,.35); animation: rise .3s ease-out;
    }
    .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: #6e56cf; }
    h1 { font-size: 24px; line-height: 1.25; margin: 8px 0 6px; font-weight: 750; }
    .sub { font-size: 14px; color: #6f6e77; margin: 0 0 16px; line-height: 1.5; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .item {
      display: block; width: 100%; text-align: left; cursor: pointer; font: inherit; color: inherit;
      background: #f9f8fc; border: 1px solid #e9e8ef; border-radius: 14px; padding: 12px 16px;
      transition: border-color .15s, background .15s, transform .15s;
    }
    .item:hover { border-color: #6e56cf; background: #f5f2ff; transform: translateY(-1px); }
    .src { font-size: 11px; font-weight: 600; color: #6e56cf; text-transform: uppercase; letter-spacing: .04em; }
    .title { font-size: 15px; font-weight: 650; margin: 4px 0 2px; line-height: 1.35; }
    .dom { font-size: 12px; color: #8e8c99; }
    .loading { font-size: 14px; color: #8e8c99; padding: 14px 0; text-align: center; }
    [hidden] { display: none !important; }
    .coach { background: #f5f2ff; border: 1px solid #e2dcff; border-radius: 14px; padding: 12px 14px; margin: 0 0 12px; }
    .coach-label { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #6e56cf; }
    .coach-text { font-size: 15px; line-height: 1.45; margin: 6px 0 0; min-height: 22px; }
    .coach-text.typing::after { content: "▍"; color: #6e56cf; animation: blink 1s steps(1) infinite; }
    @keyframes blink { 50% { opacity: 0 } }
    .why { font-size: 13px; color: #4f4d59; margin: 2px 0 4px; line-height: 1.4; }
    .offline { font-size: 13px; margin-top: 12px; padding: 10px 12px; border-radius: 12px; background: #f1faf3; color: #1d5c32; }
    .meta { font-size: 11px; color: #8e8c99; margin-top: 10px; text-align: center; }
    .actions { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; }
    button.btn {
      flex: 1; min-width: 140px; font: inherit; font-size: 14px; font-weight: 600; cursor: pointer;
      border-radius: 12px; padding: 11px 14px; border: 1px solid #e0dee8; background: #fff; color: #1a1523;
    }
    button.btn:hover { background: #f4f3f8; }
    button.btn:disabled { opacity: .5; cursor: default; }
    button.primary { background: #1a1523; color: #fff; border-color: #1a1523; }
    button.primary:hover { background: #33294a; }

    .ask { display: flex; gap: 8px; margin-bottom: 10px; }
    .ask .q {
      flex: 1; font: inherit; font-size: 15px; padding: 11px 14px; border-radius: 12px;
      border: 1px solid #d9d6e4; background: #fff; color: #1a1523; outline: none;
    }
    .ask .q:focus { border-color: #6e56cf; box-shadow: 0 0 0 3px rgba(110,86,207,.18); }
    .ask .go { flex: 0 0 auto; min-width: 72px; }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
    .chips button {
      font: inherit; font-size: 13px; cursor: pointer; padding: 6px 12px; border-radius: 99px;
      border: 1px solid #e0dee8; background: #f9f8fc; color: #1a1523;
    }
    .chips button:hover { border-color: #6e56cf; }

    .list-note { font-size: 11px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #8e8c99; margin: 0 0 6px; }

    .buddy { display: flex; flex-direction: column; align-items: center; padding: 6px 0 14px; text-align: center; }
    .buddy-svg { width: 92px; height: 92px; overflow: visible; }
    .buddy-svg * { transform-box: fill-box; }
    .b-blob { fill: #8b74f0; }
    .b-shine { fill: #fff; opacity: .35; }
    .b-eyes ellipse { fill: #1a1523; }
    .b-cheek { fill: #ff8fb1; opacity: .7; }
    .b-mouth { fill: none; stroke: #1a1523; stroke-width: 2; stroke-linecap: round; }
    .b-sprout { fill: #3fbf7f; }
    .b-book path { fill: #fff3c4; stroke: #c99a2e; stroke-width: 1.2; stroke-linejoin: round; }
    .b-book .b-page { fill: none; }
    .b-body { transform-origin: 50% 100%; animation: hop 1.1s ease-in-out infinite; }
    .b-shadow { fill: #000; opacity: .12; transform-origin: center; animation: shadow 1.1s ease-in-out infinite; }
    .b-eyes { transform-origin: center; animation: blinkeye 3.6s infinite; }
    .b-sprout { transform-origin: 50% 100%; animation: wiggle 1.1s ease-in-out infinite; }
    .b-book { transform-origin: center; animation: read 2.2s ease-in-out infinite; }
    @keyframes hop {
      0%, 100% { transform: translateY(0) scale(1.06, .94); }
      40% { transform: translateY(-9px) scale(.96, 1.04); }
      60% { transform: translateY(-9px) scale(.98, 1.02); }
    }
    @keyframes shadow { 0%, 100% { transform: scale(1); opacity: .14; } 50% { transform: scale(.7); opacity: .07; } }
    @keyframes blinkeye { 0%, 92%, 100% { transform: scaleY(1); } 95% { transform: scaleY(.1); } }
    @keyframes wiggle { 0%, 100% { transform: rotate(-8deg); } 50% { transform: rotate(8deg); } }
    @keyframes read { 0%, 100% { transform: rotate(-4deg); } 50% { transform: rotate(4deg); } }
    .buddy-line { font-size: 14px; font-weight: 600; color: #4b3a9e; margin-top: 4px; min-height: 20px; transition: opacity .2s; }
    .buddy-dots { display: flex; gap: 5px; margin-top: 6px; }
    .buddy-dots i { width: 6px; height: 6px; border-radius: 50%; background: #8b74f0; animation: dot 1.2s infinite ease-in-out; }
    .buddy-dots i:nth-child(2) { animation-delay: .15s; }
    .buddy-dots i:nth-child(3) { animation-delay: .3s; }
    @keyframes dot { 0%, 80%, 100% { transform: translateY(0); opacity: .35; } 40% { transform: translateY(-5px); opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .buddy-svg *, .buddy-dots i { animation: none !important; } }

    .timer { margin-top: 16px; text-align: center; }
    .timer-label { font-size: 13px; color: #6f6e77; }
    .timer-clock { font-size: 34px; font-weight: 750; font-variant-numeric: tabular-nums; margin: 2px 0 8px; }
    .timer-bar { height: 6px; background: #e9e8ef; border-radius: 6px; overflow: hidden; }
    .timer-bar div { height: 100%; width: 0; background: #6e56cf; transition: width .5s linear; }

    @media (prefers-color-scheme: dark) {
      .card { background: #1c1a24; color: #ecebf1; }
      .sub, .dom, .timer-label { color: #a09fa8; }
      .coach { background: #2a2540; border-color: #3d3560; }
      .coach-label, .src, .eyebrow { color: #9e8cfc; }
      .why { color: #c9c7d1; }
      .offline { background: #1b2e22; color: #9fdcb0; }
      .item, .chips button { background: #24212e; border-color: #34303f; color: #ecebf1; }
      .item:hover { background: #2c2740; border-color: #9e8cfc; }
      .ask .q { background: #24212e; border-color: #34303f; color: #ecebf1; }
      .buddy-line { color: #c3b8ff; }
      .b-mouth { stroke: #1a1523; }
      .timer-bar { background: #34303f; }
      .timer-bar div { background: #9e8cfc; }
      button.btn { background: #24212e; color: #ecebf1; border-color: #34303f; }
      button.btn:hover { background: #2c2938; }
      button.primary { background: #ecebf1; color: #1a1523; border-color: #ecebf1; }
      button.primary:hover { background: #d8d6e0; }
    }
  `;
})();
