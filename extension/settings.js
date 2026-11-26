const $ = (id) => document.getElementById(id);
const ORDER = ['requesting', 'pending', 'waiting_channel', 'ready'];
const LABELS = {
  unregistered: 'unregistered',
  requesting: 'sending request…',
  pending: 'waiting for approval',
  waiting_channel: 'approved — waiting for channel',
  ready: 'ready',
  rejected: 'rejected',
  error: 'error',
};

function send(action, extra = {}) {
  return chrome.runtime.sendMessage({ action, ...extra }).then((r) => {
    if (r && !r.ok) alert(r.error);
    if (r && r.reg) renderReg(r.reg);
    if (r && r.state) {
      $('keystate').textContent = r.state.apiKey ? `(saved ${r.state.apiKey})` : '(not set)';
      $('human').checked = r.state.human.on;
      $('speed').value = String(r.state.human.speed);
      $('speed').disabled = !r.state.human.on;
      if (document.activeElement !== $('tgchat')) $('tgchat').value = r.state.telegram.chatId;
      $('tgstate').textContent = r.state.telegram.token ? `(saved ${r.state.telegram.token})` : '(not set)';
      $('autosend').checked = r.state.autoSend;
      if (document.activeElement !== $('lowconn')) $('lowconn').value = r.state.lowConnects;
      $('conncheck').checked = r.state.connectsCheck;
    }
    return r;
  });
}

function renderReg(reg) {
  if (document.activeElement !== $('server')) $('server').value = reg.server;
  if (document.activeElement !== $('name')) $('name').value = reg.name;
  const busy = ['requesting', 'pending', 'waiting_channel'].includes(reg.state);
  $('server').disabled = $('name').disabled = busy || reg.state === 'ready';
  $('register').disabled = busy || reg.state === 'ready';
  $('register').textContent = reg.state === 'unregistered' ? 'Register' : 'Register again';

  $('badge').textContent = LABELS[reg.state] || reg.state;
  $('badge').className = 'badge ' + reg.state;
  $('fpwrap').hidden = !reg.fingerprint || reg.state === 'ready';
  $('fp').textContent = reg.fingerprint;

  const at = ORDER.indexOf(reg.state);
  for (const li of $('steps').children) {
    const i = ORDER.indexOf(li.dataset.s);
    li.className = reg.state === 'ready' || i < at ? 'done' : i === at ? 'now' : '';
  }

  const box = $('reglog');
  box.innerHTML = '';
  for (const l of reg.log || []) {
    const div = document.createElement('div');
    div.className = l.level;
    div.textContent = `${new Date(l.ts).toLocaleTimeString()}  ${l.text}`;
    box.appendChild(div);
  }
  box.scrollTop = box.scrollHeight;
}

$('register').onclick = () => send('register', { server: $('server').value, name: $('name').value });
$('reset').onclick = () => {
  if (confirm('Forget this device\'s registration? You will need to register and be approved again.')) send('unregister');
};
$('savekey').onclick = async () => {
  const key = $('apikey').value.trim();
  if (!key) return;
  await send('settings', { apiKey: key });
  $('apikey').value = '';
  $('keysaved').textContent = 'Saved';
  setTimeout(() => ($('keysaved').textContent = ''), 2000);
};
$('clearkey').onclick = () => send('settings', { apiKey: '' });
const flash = (id, text) => {
  $(id).textContent = text;
  setTimeout(() => ($(id).textContent = ''), 2000);
};
$('tgsave').onclick = async () => {
  await send('telegram', { chatId: $('tgchat').value, token: $('tgtoken').value });
  $('tgtoken').value = '';
  flash('tgsaved', 'Saved');
};
$('conncheck').onchange = () => send('connectsCheck', { on: $('conncheck').checked });
$('lowconn').onchange = async () => {
  await send('lowConnects', { value: $('lowconn').value });
  flash('tgsaved', 'Threshold saved');
};
$('tgtest').onclick = async () => {
  const r = await send('telegramTest');
  if (r && r.ok) flash('tgsaved', 'Test sent');
};
$('autosend').onchange = () => {
  if ($('autosend').checked && !confirm('Send proposals automatically? Each one spends Connects without your review.')) {
    $('autosend').checked = false;
    return;
  }
  send('autoSend', { on: $('autosend').checked });
};
$('human').onchange = $('speed').onchange = async () => {
  await send('humanize', { on: $('human').checked, speed: $('speed').value });
  $('humansaved').textContent = 'Saved';
  setTimeout(() => ($('humansaved').textContent = ''), 1500);
};

chrome.storage.onChanged.addListener((changes) => {
  if (changes.reg) send('get');
});

send('get');
