const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
const mins = (sec) => Math.floor(sec / 60);

function flash(text) {
  $('msg').textContent = text;
  setTimeout(() => ($('msg').textContent = ''), 2500);
}

async function render(fillSettings) {
  const { settings, day, stats, totalSec, lockLeftSec, aiReady, models } = await send({ type: 'status' });
  const limit = settings.thresholdMin * 60;
  $('total').textContent = mins(totalSec);
  $('ig').textContent = `${mins(day.seconds.instagram || 0)} min`;
  $('tw').textContent = `${mins(day.seconds.twitter || 0)} min`;
  const pct = Math.min(100, (totalSec / limit) * 100);
  $('bar').style.width = pct + '%';
  $('bar').classList.toggle('over', totalSec >= limit);
  $('hint').textContent = lockLeftSec
    ? `On a break: feed unlocks in ${Math.floor(lockLeftSec / 60)}:${String(lockLeftSec % 60).padStart(2, '0')}`
    : totalSec >= limit
      ? `Past your ${settings.thresholdMin} min limit for today`
      : `${Math.ceil((limit - totalSec) / 60)} min left before a nudge`;
  $('nudges').textContent = stats.nudges;
  $('reads').textContent = stats.reads;
  $('closes').textContent = stats.closes;
  if (fillSettings) {
    $('enabled').checked = settings.enabled;
    $('threshold').value = settings.thresholdMin;
    $('snooze').value = settings.snoozeMin;
    $('break').value = settings.breakMin;
    $('links').value = settings.myLinks;
    $('aiEnabled').checked = settings.aiEnabled;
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
      snoozeMin: $('snooze').value,
      breakMin: $('break').value,
      myLinks: $('links').value,
      aiEnabled: $('aiEnabled').checked,
      aiModel: $('aiModel').value,
      interests: $('interests').value
    }
  });
  await render(true);
}

$('save').addEventListener('click', async () => { await save(); flash('Saved'); });
$('aiEnabled').addEventListener('change', async () => {
  await save();
  flash($('aiEnabled').checked ? 'AI picks on' : 'AI picks off');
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
