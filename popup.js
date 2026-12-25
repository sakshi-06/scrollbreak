const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const mins = (sec) => Math.floor(sec / 60);

function flash(text) {
  $('msg').textContent = text;
  setTimeout(() => ($('msg').textContent = ''), 2500);
}

async function render(fillSettings) {
  const { settings, day, stats, totalSec, lockLeftSec, aiReady, models } = await send({ type: 'status' });
  const leftSec = Math.max(0, (day.nextNudgeAt || 0) - totalSec); // until the next break
  const span = (day.session && day.session.minutes * 60) || settings.thresholdMin * 60;
  $('total').textContent = mins(totalSec);
  $('ig').textContent = `${mins(day.seconds.instagram || 0)} min`;
  $('tw').textContent = `${mins(day.seconds.twitter || 0)} min`;
  const pct = Math.min(100, ((span - leftSec) / span) * 100);
  $('bar').style.width = Math.max(0, pct) + '%';
  $('bar').classList.toggle('over', leftSec === 0);
  $('hint').textContent = lockLeftSec
    ? `On a break: feed unlocks in ${Math.floor(lockLeftSec / 60)}:${String(lockLeftSec % 60).padStart(2, '0')}`
    : leftSec === 0
      ? 'Your next break starts as soon as you scroll'
      : `${Math.ceil(leftSec / 60)} min of scrolling left before your next break`;
  const sessionLeft = day.session ? Math.max(0, day.session.endsAtSec - totalSec) : 0;
  $('alert').hidden = !sessionLeft;
  $('alert').textContent = sessionLeft
    ? `🎯 Agent window: ${Math.ceil(sessionLeft / 60)} min left for "${day.session.intent || 'this visit'}"`
    : '';
  $('nudges').textContent = stats.nudges;
  $('reads').textContent = stats.reads;
  $('closes').textContent = stats.closes;
  if (fillSettings) {
    $('enabled').checked = settings.enabled;
    $('threshold').value = settings.thresholdMin;
    $('break').value = settings.breakMin;
    $('aiEnabled').checked = settings.aiEnabled;
    $('intentCheck').checked = settings.intentCheck !== false;
    $('interests').value = settings.interests || '';
    $('aiModel').innerHTML = models
      .map((m) => `<option value="${m}"${m === settings.aiModel ? ' selected' : ''}>${m}</option>`)
      .join('');
  }
  $('keystatus').textContent = aiReady
    ? '🔑 Gemini key loaded from config.js'
    : '⚠️ No key: copy config.example.js to config.js and add your Gemini key';
  $('keystatus').classList.toggle('bad', !aiReady);
}

async function save() {
  await send({
    type: 'saveSettings',
    settings: {
      enabled: $('enabled').checked,
      thresholdMin: $('threshold').value,
      breakMin: $('break').value,
      aiEnabled: $('aiEnabled').checked,
      intentCheck: $('intentCheck').checked,
      aiModel: $('aiModel').value,
      interests: $('interests').value
    }
  });
  await render(true);
}

$('save').addEventListener('click', async () => {
  const tooShort = Number($('break').value) < 15;
  await save();
  flash(tooShort ? 'Saved. Break length is at least 15 min' : 'Saved');
});
$('aiEnabled').addEventListener('change', async () => {
  await save();
  flash($('aiEnabled').checked ? 'AI picks on' : 'AI picks off');
});
$('intentCheck').addEventListener('change', async () => {
  await save();
  flash($('intentCheck').checked ? 'Intention check on' : 'Intention check off');
});
$('aiModel').addEventListener('change', async () => { await save(); flash(`Using ${$('aiModel').value}`); });
$('interests').addEventListener('change', async () => { await save(); flash('Interests saved'); });
$('enabled').addEventListener('change', async () => {
  await save();
  flash($('enabled').checked ? 'Nudges on' : 'Nudges paused');
});
$('test').addEventListener('click', async () => {
  await send({ type: 'testNudge' });
  flash('Switch to Instagram or X and scroll: the nudge appears within 5 s');
});
$('reset').addEventListener('click', async () => {
  await send({ type: 'resetToday' });
  await render(false);
  flash("Today's time reset");
});

render(true);
setInterval(() => render(false), 5000);
