const $ = (id) => document.getElementById(id);

function send(action, extra = {}) {
  return chrome.runtime.sendMessage({ action, ...extra }).then((r) => {
    if (r && !r.ok) alert(r.error);
    if (r && r.state) render(r.state, r.reg, r.queue);
    return r;
  });
}

const REG_TEXT = {
  unregistered: ['Not registered — register in Settings', 'bad'],
  requesting: ['Registering…', 'wait'],
  pending: ['Waiting for server approval', 'wait'],
  waiting_channel: ['Approved — waiting for channel', 'wait'],
  ready: ['Registered', 'ready'],
  rejected: ['Registration rejected', 'bad'],
  error: ['Registration error — see Settings', 'bad'],
};

function render(s, reg, q) {
  const [text, cls] = REG_TEXT[reg.state] || [reg.state, 'bad'];
  $('regtext').textContent = reg.state === 'ready' && reg.channels.length ? `${text} · #${reg.channels.join(', #')}` : text;
  $('reg').className = cls;
  $('linked').textContent = s.linkedTabId != null ? `Linked: #${s.linkedTabId} — ${s.linkedTitle}` : 'No tab linked';
  $('queue').textContent = `Job queue: ${q.new} waiting · ${q.ready} ready for review · ${q.sent} sent · ${q.dropped} dropped · ${q.failed + q.skipped} failed/skipped${s.autoSend ? ' · auto-send ON' : ''}`;
  $('status').innerHTML = `Status: <b>${s.status}</b>${s.step ? ' — ' + s.step : ''}`;
  const busy = ['running', 'paused', 'teaching'].includes(s.status);
  $('teach').disabled = busy || s.linkedTabId == null;
  $('run').disabled = busy || s.linkedTabId == null || reg.state !== 'ready';
  $('run').title = reg.state !== 'ready' ? 'Register in Settings first' : '';
  $('pause').disabled = s.status !== 'running';
  $('resume').disabled = s.status !== 'paused';
  const special = s.status === 'paused' && { lowConnects: ['Still bid', 'stillBid'], noConnects: ['Charged?', 'charged'], boosting: ['Boosted?', 'boostSkipped'] }[s.pauseReason];
  $('resume').textContent = special ? special[0] : 'Resume';
  $('resume').dataset.action = special ? special[1] : 'resume';
  $('resume').title = special ? { stillBid: 'Turn the Connects check off and keep bidding', charged: 'Turn the Connects check back on and carry on', boostSkipped: 'Mark the boost as skipped and carry on' }[special[1]] : '';
  $('stop').disabled = !busy;
}

function renderLogs(logs = []) {
  const box = $('logs');
  box.innerHTML = '';
  for (const l of logs) {
    const div = document.createElement('div');
    div.className = l.level;
    div.textContent = `${l.ts.slice(11, 19)} ${l.msg}`;
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

$('link').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  send('link', { tab: { id: tab.id, title: tab.title } });
};
$('run').onclick = () => send('run');
$('teach').onclick = () => send('teach');
$('pause').onclick = () => send('pause');
$('resume').onclick = () => send($('resume').dataset.action || 'resume');
$('stop').onclick = () => send('stop');
$('settings').onclick = $('regopen').onclick = () => chrome.runtime.openOptionsPage();

chrome.storage.onChanged.addListener((changes) => {
  if (changes.logs) renderLogs(changes.logs.newValue);
  if (changes.state || changes.reg || changes.inbox) send('get');
});

send('get');
chrome.storage.session.get('logs').then(({ logs }) => renderLogs(logs));
fetch('http://127.0.0.1:8765/ping')
  .then(() => { $('bridge').textContent = 'bridge on'; $('bridge').className = 'on'; })
  .catch(() => { $('bridge').textContent = 'bridge off'; });
