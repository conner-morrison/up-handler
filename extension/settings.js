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
  if (changes.reg || changes.state) send('get');
});

send('get');

// ---------- tabs ----------

function showTab() {
  const tab = { '#history': 'history', '#queue': 'queue' }[location.hash.split(':')[0]] || 'settings';
  for (const t of ['settings', 'queue', 'history']) {
    $('tab-' + t).hidden = tab !== t;
    $(`tab-${t}-link`).className = tab === t ? 'on' : '';
  }
  if (tab === 'history') renderHistory();
  if (tab === 'queue') renderQueue();
}
window.addEventListener('hashchange', showTab);

// ---------- history ----------

const el = (tag, props = {}, ...kids) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids.filter((k) => k != null));
  return e;
};
const mark = (on) => (on ? el('span', { className: 'yes', textContent: '✓' }) : el('span', { className: 'none', textContent: '—' }));

// Day and hour:minute in Japan time, e.g. "26 15:42".
function jst(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tokyo', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.day} ${p.hour}:${p.minute}`;
}

// Newest first: by date, then by when the record was last touched.
const sortKey = (h) => Date.parse(h.date || '') || Date.parse(h.updatedAt || '') || 0;

async function renderHistory() {
  const { history = [], historyUpdatedAt } = await chrome.storage.local.get(['history', 'historyUpdatedAt']);
  // Sent with a boost time: stays in the Queue until the boost is ticked there.
  const rows = history.filter((h) => !h.pendingBoost).sort((a, b) => sortKey(b) - sortKey(a));
  const body = $('histrows');
  body.replaceChildren(...rows.map((h, i) => {
    const toggle = (field) => el('input', {
      type: 'checkbox',
      checked: !!h[field],
      onchange: (e) => setHistoryField(h.key, field, e.target.checked),
    });
    const status = h.status ?? '';
    const statusCell = status ? el('span', { className: 'tag ' + status, textContent: status === 'outbid' ? 'Outbid' : 'Boosted' }) : null;
    const when = status && h.boostedAt
      ? el('span', { textContent: (h.boostedAtExact ? '' : '~') + jst(h.boostedAt), title: h.boostedAtExact ? 'sent by the extension' : 'first seen by Refresh' })
      : null;
    return el('tr', {},
      el('td', { className: 'n', textContent: String(i + 1) }),
      el('td', {},
        h.url ? el('a', { href: h.url, target: '_blank', rel: 'noopener', textContent: h.title }) : h.title,
        h.date ? el('div', { className: 'date', textContent: h.date }) : null),
      el('td', { className: 'c' }, h.connects != null
        ? el('span', { textContent: String(h.connects), title: h.boostConnects ? `${h.proposalConnects ?? '?'} proposal + ${h.boostConnects} boost` : '' })
        : mark(false)),
      el('td', { className: 'c' }, statusCell),
      el('td', { className: 'c time' }, when),
      el('td', { className: 'c' }, mark(h.viewed)),
      el('td', { className: 'c' }, mark(h.interview)),
      el('td', { className: 'c' }, toggle('call')),
      el('td', { className: 'c' }, toggle('hire')));
  }));
  $('histempty').hidden = rows.length > 0;
  const n = (f) => rows.filter((h) => h[f]).length;
  $('histmeta').textContent = rows.length
    ? `${rows.length} proposals · ${n('viewed')} viewed · ${n('interview')} interview · ${n('call')} call · ${n('hire')} hire${historyUpdatedAt ? ' · updated ' + new Date(historyUpdatedAt).toLocaleString() : ''}`
    : '';
}

async function setHistoryField(key, field, value) {
  const { history = [] } = await chrome.storage.local.get('history');
  const h = history.find((x) => x.key === key);
  if (h) h[field] = value;
  await chrome.storage.local.set({ history });
}

$('histrefresh').onclick = async () => {
  $('histrefresh').disabled = true;
  $('histrefresh').textContent = 'Reading Upwork…';
  try {
    await send('refreshHistory');
  } finally {
    $('histrefresh').disabled = false;
    $('histrefresh').textContent = 'Refresh from Upwork';
  }
};

chrome.storage.onChanged.addListener((changes) => {
  if ((changes.history || changes.historyUpdatedAt) && location.hash === '#history') renderHistory();
  if (changes.inbox && location.hash.startsWith('#queue')) renderQueue();
});

// ---------- queue ----------

// datetime-local value in Japan time ↔ ISO.
function toJstInput(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
const fromJstInput = (v) => (v ? new Date(v + ':00+09:00').toISOString() : null);

const STATE_TEXT = { new: 'Waiting', applying: 'Working on it', ready: 'Ready for review', sent: 'Sent', failed: 'Failed' };

// Waiting/working/ready/failed jobs, and sent jobs whose boost is not ticked yet.
const inQueue = (m) => ['new', 'applying', 'ready', 'failed'].includes(m.state || 'new') || (m.state === 'sent' && m.boost?.at && !m.boostDone);

let dueTimer;
async function renderQueue() {
  // Don't redraw under a boost time being edited.
  if (document.activeElement?.matches?.('#queuelist input[type="datetime-local"]')) return;
  const { inbox = [] } = await chrome.storage.local.get('inbox');
  const items = inbox.filter(inQueue).sort((a, b) =>
    (b.state === 'sent') - (a.state === 'sent') ||
    (a.state === 'sent' ? Date.parse(a.boost.at) - Date.parse(b.boost.at) : (a.seq ?? 0) - (b.seq ?? 0)));
  $('queuelist').replaceChildren(...items.map(card));
  // #queue:<seq> (opened after a boost alert): bring that job's card into view, once.
  const focus = location.hash.split(':')[1];
  const c = focus && document.querySelector(`.card[data-seq="${CSS.escape(focus)}"]`);
  if (c) {
    c.classList.add('focus');
    c.scrollIntoView({ block: 'center', behavior: 'smooth' });
    history.replaceState(null, '', '#queue');
  }
  $('queueempty').hidden = items.length > 0;
  // Redraw the moment the next boost time passes, so its due marker shows on time.
  clearTimeout(dueTimer);
  const next = Math.min(...items.filter((m) => m.state === 'sent').map((m) => Date.parse(m.boost.at)).filter((t) => t > Date.now()));
  if (next < Infinity) dueTimer = setTimeout(renderQueue, Math.min(next - Date.now() + 500, 2 ** 31 - 1));
  const n = (st) => items.filter((m) => (m.state || 'new') === st).length;
  $('queuemeta').textContent = items.length ? `${n('new') + n('applying')} waiting · ${n('ready')} ready · ${n('failed')} failed · ${n('sent')} sent, waiting to boost` : '';
}

function card(m) {
  const b = m.body || {};
  const state = m.state || 'new';
  const sent = state === 'sent';
  const due = sent && Date.parse(m.boost.at) <= Date.now();
  const c = m.created;
  const time = el('input', {
    type: 'datetime-local',
    value: m.boost?.at ? toJstInput(m.boost.at) : '',
    onchange: (e) => send('setBoost', { seq: m.seq, at: fromJstInput(e.target.value) }),
    onblur: () => setTimeout(renderQueue, 0),
  });
  const box = el('div', { className: 'card' + (due ? ' due' : '') },
    el('div', { className: 'top' },
      el('a', { href: m.proposalUrl || b.url, target: '_blank', rel: 'noopener', textContent: b.title || b.url || 'job' }),
      el('span', { className: 'tag ' + (m.boostPhase === 'skipped' ? 'failed' : state), textContent: m.boostPhase === 'skipped' ? 'Boost skipped' : STATE_TEXT[state] || state })),
    el('div', { className: 'meta' },
      el('span', { textContent: [b.budget?.text, b.location?.text].filter(Boolean).join(' · ') }),
      el('span', { textContent: m.clientNew == null ? '' : m.clientNew ? 'New client' : 'Existing client' }),
      c ? el('span', { textContent: `Created ${c.clientLocal ? c.clientLocal + ' ' + c.clientZone + ' (client) · ' : ''}${c.jst}` }) : null,
      m.receivedAt ? el('span', { textContent: 'Received ' + jst(m.receivedAt) + ' JST' }) : null),
    el('div', { className: 'boost' },
      el('b', { textContent: 'Boost' }),
      m.boost?.type ? el('span', { className: 'tag type', textContent: { manual: 'set by hand', now: 'right after sending' }[m.boost.type] || m.boost.type + ' type' }) : null,
      time, el('span', { textContent: 'JST' }),
      el('span', { className: 'rule', textContent: m.boost?.edited ? (m.boost.at ? 'set by hand — this is the boost time' : 'no boost — set by hand') : m.boost?.rule || (state === 'new' ? 'set when the job is read' : 'no boost time') }),
      due && !m.boostChecked ? el('b', { textContent: '⏰ boost time — checked while running' }) : null),
    m.boostNote ? el('div', { className: 'meta', textContent: (m.boostNote.startsWith('confirmed') ? '🚀 ' : '') + m.boostNote }) : null,
    m.note ? el('div', { className: 'meta', textContent: m.note }) : null,
    el('div', { className: 'actions' },
      m.boostPhase === 'alerted' ? el('button', { className: 'primary', textContent: 'Handle', title: 'Boost it now: pauses the run', onclick: () => send('boostHandle', { seq: m.seq }) }) : null,
      m.boostPhase === 'handling' ? el('button', { className: 'primary', textContent: 'Done', title: 'Same boost time = boosted (to History); changed = stays here with the new time', onclick: () => send('boostHandled', { seq: m.seq }) }) : null,
      sent && !m.boostPhase ? el('label', { className: 'check' }, el('input', { type: 'checkbox', onchange: () => send('boostDone', { seq: m.seq }) }), 'Boosted') : null,
      el('button', { className: 'drop', textContent: 'Drop', disabled: state === 'applying', onclick: () => confirm(`Drop "${b.title || 'this job'}"?`) && send('dropJob', { seq: m.seq }) })));
  box.dataset.seq = String(m.seq);
  return box;
}

// Back on a page left in the background: catch up on anything missed.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  send('get');
  showTab();
});

showTab();

// ---------- database file ----------
// One JSON file with everything the extension keeps: chrome.storage.local (settings and keys,
// registration, queue, history) and the session log. Load database puts it all back.

$('dbsave').onclick = async () => {
  const data = {
    format: 'up-handler-db',
    extensionVersion: chrome.runtime.getManifest().version,
    exportedAt: new Date().toISOString(),
    local: await chrome.storage.local.get(null),
    session: await chrome.storage.session.get('logs'),
  };
  const stamp = data.exportedAt.slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
  const a = el('a', { href: URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' })), download: `up-handler-db-${stamp}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

$('dbload').onclick = () => $('dbfile').click();
$('dbfile').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    return alert('This file is not valid JSON.');
  }
  if (data?.format !== 'up-handler-db' || !data.local) return alert('This is not an Up Handler database file.');
  const L = data.local;
  const msg = `Load "${file.name}"?\n\nSaved ${data.exportedAt ? new Date(data.exportedAt).toLocaleString() : '?'} by v${data.extensionVersion || '?'}:\n` +
    `· ${(L.inbox || []).length} queue jobs, ${(L.history || []).length} history records\n· registration: ${L.reg?.name || '—'} (${L.reg?.state || '—'})\n\n` +
    'This replaces everything the extension keeps now, and stops a run in progress.';
  if (!confirm(msg)) return;
  const r = await send('loadDb', { data });
  if (r?.ok) {
    showTab();
    alert('Database loaded.');
  }
};

