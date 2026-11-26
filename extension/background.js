// Up Handler — background service worker.
// Drives the linked tab itself (navigate / click / type / scroll / wait).
// Only image analysis goes to AI: the local bridge (Claude Code session) or,
// once an API key is saved, the Anthropic API directly.

const BRIDGE = 'http://127.0.0.1:8765';
const MODEL = 'claude-opus-5-5';

// status: idle | running | paused | stopped
// human: human-like browsing (curved pointer, uneven scrolls, typing, random breaks); speed scales all delays.
// autoSend: click "Send for N Connects" by itself after filling (off = stop there for review).
let S = { linkedTabId: null, linkedTitle: '', status: 'idle', step: '', apiKey: '', human: { on: true, speed: 1 }, telegram: { chatId: '', token: '' }, autoSend: false, connectsCheck: true, lowConnects: 300, pauseReason: '' };
// With the Connects check off, sending still stops below this many Connects left.
const CONNECTS_FLOOR = 30;
let loopActive = false;
const ready = chrome.storage.local.get('state').then(({ state }) => {
  if (state) S = { ...S, ...state, human: { ...S.human, ...(state.human || {}) }, telegram: { ...S.telegram, ...(state.telegram || {}) } };
  // A worker restart kills any in-flight run; keep it resumable via the command loop,
  // and put a job that was mid-way back in the queue.
  chrome.storage.local.get('inbox').then(({ inbox: items = [] }) => {
    if (items.some((m) => m.state === 'applying')) {
      items.forEach((m) => { if (m.state === 'applying') m.state = 'new'; });
      chrome.storage.local.set({ inbox: items });
    }
  });
  // Give onInstalled (extension reload/update → idle) a moment to run first.
  setTimeout(() => {
    if (S.status === 'running' || S.status === 'paused') startCommandLoop();
  }, 1500);
});

class Stopped extends Error {}

function save() {
  return chrome.storage.local.set({ state: S });
}

// reason (paused only): 'lowConnects' → popup offers "Still bid", 'noConnects' → "Charged?".
function setStatus(status, step, reason = '') {
  S.status = status;
  S.pauseReason = status === 'paused' ? reason : '';
  if (step !== undefined) S.step = step;
  save();
  postBridge('/status', { status: S.status, step: S.step, tabId: S.linkedTabId });
}

async function log(msg, level = 'info') {
  const line = { ts: new Date().toISOString(), level, msg };
  console[level === 'error' ? 'error' : 'log']('[up-handler]', msg);
  const { logs = [] } = await chrome.storage.session.get('logs');
  logs.push(line);
  await chrome.storage.session.set({ logs: logs.slice(-150) });
  postBridge('/log', line);
}

function postBridge(path, body) {
  return fetch(BRIDGE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Blocks while paused, throws when stopped. Called between every step.
async function checkpoint() {
  while (S.status === 'paused') await sleep(300);
  if (S.status === 'stopped' || S.status === 'idle') throw new Stopped();
}

async function step(name, fn) {
  await checkpoint();
  S.step = name;
  save();
  await log(`▶ ${name}`);
  const res = await fn();
  await log(`✓ ${name}${res && res.info ? ' — ' + res.info : ''}`);
  return res;
}

// ---------- tab helpers ----------

async function linkedTab() {
  if (S.linkedTabId == null) throw new Error('No tab linked');
  try {
    return await chrome.tabs.get(S.linkedTabId);
  } catch {
    throw new Error('Linked tab was closed');
  }
}

function waitForLoad(tabId, timeout = 30000) {
  return new Promise((resolve) => {
    const done = () => {
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') done();
    };
    const timer = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function navigate(url) {
  const tab = await linkedTab();
  const loaded = waitForLoad(tab.id);
  await chrome.tabs.update(tab.id, { url });
  await loaded;
  await sleep(1500); // let SPA hydrate
  return { info: url };
}

async function inPage(func, ...args) {
  const tab = await linkedTab();
  const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
  return r && r.result;
}

// Calls a function of the page helpers, injected on demand: "HU.x" from human.js
// (human-like pointer/scroll/typing), plain "x" from upwork-page.js (Upwork knowledge).
async function up(fn, ...args) {
  const tab = await linkedTab();
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['human.js', 'upwork-page.js'] });
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: (path, a, human) => {
      Object.assign(window.__HU, human);
      const [obj, name] = path.startsWith('HU.') ? [window.__HU, path.slice(3)] : [window.__UP, path];
      return obj[name](...a);
    },
    args: [fn, args, S.human],
  });
  return r && r.result;
}

const rand = (a, b) => a + Math.random() * (b - a);

// A human pause before each step: a short think, now and then a longer break.
// The pointer drifts meanwhile; pause/stop still take effect within a second or two.
async function think() {
  if (!S.human.on) return;
  let ms = rand(500, 1800) * S.human.speed;
  if (Math.random() < 0.07) {
    ms = rand(4000, 12000) * S.human.speed;
    await log(`☕ short break (${Math.round(ms / 1000)}s)`);
  }
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await checkpoint();
    const slice = Math.min(1500, end - Date.now());
    try { await up('HU.idle', slice); } catch { await sleep(slice); }
  }
}

// Retries a page action until it reports ok or the timeout passes.
async function retry(fn, timeout = 15000, every = 700) {
  const end = Date.now() + timeout;
  let res;
  while (true) {
    await checkpoint();
    res = await fn();
    if ((res && (res.ok || res.blocked)) || Date.now() > end) return res;
    await sleep(every);
  }
}

async function screenshot() {
  const tab = await linkedTab();
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(300);
  }
  return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
}

// ---------- functions injected into the page (must be self-contained) ----------

function pageClick(q, onlyCheck) {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\s+/g, ' ');
  let els;
  if (q.selector) {
    els = [...document.querySelectorAll(q.selector)];
  } else {
    const t = String(q.text).trim().toLowerCase();
    const cands = [...document.querySelectorAll('button, a, [role=button], input[type=submit], input[type=button], label, [role=tab], [role=option], [role=menuitem]')];
    const exactHits = cands.filter((el) => label(el) === t);
    els = q.exact || exactHits.length ? exactHits : cands.filter((el) => label(el).includes(t));
  }
  const el = els.filter(visible)[q.index || 0];
  if (onlyCheck) return { ok: !!el };
  if (!el) return { ok: false, info: `not found: ${q.selector || q.text}` };
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, info: 'element disabled' };
  // Buttons that spend Connects or change a live proposal need an explicit confirm.
  const danger = /^(send for .*connects|submit.*|withdraw.*|save|set bid|apply with vollna|accept.*offer.*|decline.*)$/;
  if (danger.test(label(el)) && !q.confirm) return { ok: false, blocked: true, info: `blocked "${label(el)}": resend with confirm:true to really click it` };
  el.scrollIntoView({ block: 'center' });
  const p = document.getElementById('__uh_pointer');
  if (p) {
    const r = el.getBoundingClientRect();
    p.style.transform = `translate(${r.left + r.width / 2}px, ${r.top + r.height / 2}px)`;
  }
  el.click();
  return { ok: true, info: `clicked <${el.tagName.toLowerCase()}> "${label(el).slice(0, 60)}"` };
}

function pageScan() {
  const out = [];
  const sel = 'a[href], button, input, textarea, select, [role=button], [contenteditable=true]';
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const id = el.id ? `#${el.id}` : '';
    const name = el.getAttribute('name') ? `[name="${el.getAttribute('name')}"]` : '';
    const aria = el.getAttribute('aria-label') ? ` aria="${el.getAttribute('aria-label')}"` : '';
    const text = (el.innerText || el.value || el.placeholder || '').trim().replace(/\s+/g, ' ').slice(0, 70);
    out.push(`${el.tagName.toLowerCase()}${id}${name}${el.type ? `(${el.type})` : ''}${aria} "${text}"`);
    if (out.length >= 200) break;
  }
  return { ok: true, url: location.href, title: document.title, elements: out };
}

// Draws a visible fake mouse pointer (real cursor can't be moved by extensions).
function pageShowPointer({ x, y, hide }) {
  let p = document.getElementById('__uh_pointer');
  if (hide) {
    if (p) p.remove();
    return { ok: true, info: 'pointer hidden' };
  }
  if (!p) {
    p = document.createElement('div');
    p.id = '__uh_pointer';
    p.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24"><path d="M4 2l16 10-7 1.5L9.5 21z" fill="#ffc107" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    Object.assign(p.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none', left: '0', top: '0', transition: 'transform .35s ease', filter: 'drop-shadow(0 1px 2px #0006)' });
    document.documentElement.appendChild(p);
  }
  const px = x ?? innerWidth / 2;
  const py = y ?? innerHeight / 2;
  p.style.transform = `translate(${px}px, ${py}px)`;
  return { ok: true, info: `pointer at ${Math.round(px)},${Math.round(py)}` };
}

function pageText() {
  return { ok: true, url: location.href, text: document.body.innerText.slice(0, 30000) };
}

const click = (q) => up('HU.click', q);
const exists = (q) => inPage(pageClick, q, true);

// ---------- AI image analysis ----------

async function analyzeImage(question, imageDataUrl) {
  const image = imageDataUrl || (await screenshot());
  if (S.apiKey) return analyzeWithAnthropic(question, image);
  return analyzeWithBridge(question, image);
}

let knowledge = null;
async function upworkKnowledge() {
  if (knowledge == null) knowledge = await fetch(chrome.runtime.getURL('knowledge.md')).then((r) => r.text()).catch(() => '');
  return knowledge;
}

// What kind of Upwork page the linked tab shows, as context for the model.
async function pageContext() {
  try {
    const d = await up('detect');
    return `Current page: ${d.page}${d.jobType ? ' (' + d.jobType + ')' : ''}${d.editMode ? ', edit mode' : ''} — ${d.url}`;
  } catch {
    return '';
  }
}

async function analyzeWithAnthropic(question, image) {
  const context = await pageContext();
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': S.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 1024,
      system: await upworkKnowledge(),
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.split(',')[1] } },
          { type: 'text', text: context ? `${context}\n\n${question}` : question },
        ],
      }],
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Anthropic API: ${data.error ? data.error.message : res.status}`);
  return data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function analyzeWithBridge(question, image) {
  const id = 'img-' + Date.now();
  const tab = await linkedTab();
  const r = await postBridge('/analyze', { id, question, image, url: tab.url, context: await pageContext() });
  if (!r || !r.ok) throw new Error('Bridge not reachable at ' + BRIDGE);
  await log(`⏳ waiting for analysis ${id}: ${question}`);
  while (true) {
    await checkpoint();
    const res = await fetch(`${BRIDGE}/answer?id=${id}`).then((x) => x.json()).catch(() => null);
    if (res && res.ready) return res.answer;
    await sleep(1500);
  }
}

// ---------- commands (sent from the bridge, one by one) ----------

async function execCommand(cmd) {
  switch (cmd.type) {
    case 'navigate':
      return navigate(cmd.url);
    case 'click': {
      const r = await retry(() => click(cmd), cmd.timeout ?? 10000);
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'type': {
      const r = await up('HU.type', cmd);
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'scroll':
      return up('HU.scroll', cmd);
    case 'wait':
      await sleep(cmd.ms ?? 1000);
      return { info: `${cmd.ms ?? 1000}ms` };
    case 'waitFor': {
      const r = await retry(() => exists(cmd), cmd.timeout ?? 15000);
      if (!r.ok) throw new Error(`timed out waiting for ${cmd.selector || cmd.text}`);
      return { info: 'found' };
    }
    case 'scan': {
      const r = await inPage(pageScan);
      await postBridge('/report', { id: cmd.id, kind: 'scan', data: r });
      return { info: `${r.elements.length} elements on ${r.url}` };
    }
    case 'text': {
      const r = await inPage(pageText);
      await postBridge('/report', { id: cmd.id, kind: 'text', data: r });
      return { info: `${r.text.length} chars from ${r.url}` };
    }
    case 'screenshot': {
      const tab = await linkedTab();
      await postBridge('/image', { id: cmd.id || 'shot-' + Date.now(), image: await screenshot(), url: tab.url });
      return { info: 'sent to bridge' };
    }
    case 'pointer':
      if (cmd.hide || cmd.x == null) return inPage(pageShowPointer, cmd);
      await up('HU.moveTo', cmd.x, cmd.y);
      return { info: `pointer moved to ${cmd.x},${cmd.y}` };
    case 'scrollCapture': {
      // One screenshot per full viewport, so every capture shows entirely new content.
      const tab = await linkedTab();
      const id = cmd.id || 'sc-' + Date.now();
      let m = await up('HU.scrollStep', { to: cmd.fromTop === false ? null : 'top' });
      let n = 0;
      while (true) {
        await checkpoint();
        await sleep(cmd.settle ?? 900); // lazy content + captureVisibleTab rate limit
        n++;
        await postBridge('/image', { id: `${id}-${String(n).padStart(2, '0')}`, image: await screenshot(), url: `${tab.url} (scrollTop=${m.top}/${m.height})` });
        if (m.atEnd || n >= (cmd.max ?? 30)) break;
        m = await up('HU.scrollStep', { to: 'next' });
      }
      return { info: `${n} screens captured (page height ${m.height}px, viewport ${m.view}px)` };
    }
    // ----- Upwork knowledge (upwork-page.js) -----
    case 'detect': {
      const d = await up('detect');
      return { info: `${d.page}${d.jobType ? ' / ' + d.jobType : ''}${d.editMode ? ' / edit mode' : ''}` };
    }
    case 'extract': {
      const r = await up('extract');
      await postBridge('/report', { id: cmd.id, kind: 'json', data: r });
      return { info: `extracted ${r.page}${r.jobType ? ' / ' + r.jobType : ''}` };
    }
    case 'collectProposals': {
      // Active + every page of Submitted proposals.
      const tab = await linkedTab();
      if (!/\/nx\/proposals\/?$/.test(new URL(tab.url).pathname)) await navigate('https://www.upwork.com/nx/proposals/');
      let r = await retry(async () => {
        const x = await up('proposalsList');
        return { ok: x.submitted.length > 0 || x.submittedCount === 0, x };
      }, 15000);
      if (r.x.page.current !== 1) await up('goToPage', 1);
      const first = await up('proposalsList');
      const all = { ...first, submitted: [...first.submitted] };
      for (let p = 2; p <= first.page.total; p++) {
        await checkpoint();
        const n = await up('nextPage');
        if (!n.ok) throw new Error(n.info);
        await sleep(500);
        all.submitted.push(...(await up('proposalsList')).submitted);
      }
      delete all.page;
      await postBridge('/report', { id: cmd.id, kind: 'json', data: all });
      return { info: `${all.active.length} active, ${all.submitted.length}/${all.submittedCount} submitted collected` };
    }
    case 'page': {
      const r = await up('goToPage', cmd.n);
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'nextPage': {
      const r = await up('nextPage');
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'setField': {
      const r = await up('setField', cmd.selector, cmd.value);
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'fixedMode': {
      const r = await up('setFixedMode', cmd.mode || 'project');
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'select': {
      const r = await up('chooseOption', cmd.question, cmd.option || null);
      if (!r.ok) throw new Error(r.info);
      return r;
    }
    case 'fillProposal': {
      // {bid | hourlyRate, duration, coverLetter, answers: [...], fixedMode}. Never submits.
      const r = await up('fillApply', cmd);
      if (r.form) await postBridge('/report', { id: cmd.id, kind: 'json', data: r.form });
      if (!r.ok) throw new Error(r.info);
      return { info: r.info };
    }
    case 'analyze': {
      const answer = await analyzeImage(cmd.question || 'Describe this page.');
      return { info: 'answer: ' + answer };
    }
    default:
      throw new Error('unknown command type: ' + cmd.type);
  }
}

async function commandLoop() {
  await log('Listening for commands from bridge…');
  while (true) {
    await checkpoint();
    const res = await fetch(`${BRIDGE}/commands`).then((x) => x.json()).catch(() => null);
    for (const cmd of (res && res.commands) || []) {
      try {
        if (!['wait', 'detect', 'extract', 'text', 'scan'].includes(cmd.type)) await think();
        const r = await step(`${cmd.type} ${cmd.url || cmd.selector || cmd.text || cmd.question || ''}`.trim(), () => execCommand(cmd));
        postBridge('/result', { id: cmd.id, ok: true, info: r && r.info });
      } catch (e) {
        if (e instanceof Stopped) throw e;
        await log(`✗ ${cmd.type}: ${e.message}`, 'error');
        postBridge('/result', { id: cmd.id, ok: false, info: e.message });
      }
    }
    await processNextJob();
    await sleep(1000);
  }
}

function startCommandLoop() {
  if (loopActive) return;
  loopActive = true;
  commandLoop()
    .catch((e) => !(e instanceof Stopped) && log('Command loop error: ' + e.message, 'error'))
    .finally(() => (loopActive = false));
}

// ---------- the task ----------

// ---------- Telegram ----------

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Sends an alert headed with the extension's name. Returns false when not configured or refused.
async function telegram(lines) {
  const { chatId, token } = S.telegram;
  const text = [`<b>${esc(chrome.runtime.getManifest().name)}</b>${R.name ? ' · ' + esc(R.name) : ''}`, ...lines].join('\n');
  if (!chatId || !token) {
    await log('Telegram not configured — alert not sent', 'error');
    return false;
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(data.description || res.status);
    await log('Telegram alert sent');
    return true;
  } catch (e) {
    await log('Telegram failed: ' + e.message, 'error');
    return false;
  }
}

// ---------- job queue: messages from the channel, applied to one by one ----------
// Inbox items get a state: new -> applying -> sent | ready (filled, waiting for review)
// | skipped (can't apply) | failed. Items from before states existed count as new.

async function inbox() {
  return (await chrome.storage.local.get('inbox')).inbox || [];
}

async function setJobState(seq, state, note) {
  const items = await inbox();
  const it = items.find((m) => m.seq === seq);
  if (it) Object.assign(it, { state, note: note || '', updatedAt: new Date().toISOString() });
  await chrome.storage.local.set({ inbox: items });
}

async function processNextJob() {
  if (S.status !== 'running') return;
  const next = (await inbox()).find((m) => !m.state || m.state === 'new');
  if (!next) return;
  const title = next.body?.title || next.fields?.title || 'job';
  await setJobState(next.seq, 'applying');
  try {
    const [state, note] = await applyJob(next);
    await setJobState(next.seq, state, note);
    await log(`${state === 'sent' ? '✅' : state === 'ready' ? '📝' : '⏭'} ${title}: ${note}`);
    postBridge('/result', { id: 'job-' + next.seq, ok: true, info: `${state}: ${note}` });
  } catch (e) {
    if (e instanceof Stopped) {
      await setJobState(next.seq, 'new');
      throw e;
    }
    await setJobState(next.seq, 'failed', e.message);
    await log(`✗ ${title}: ${e.message}`, 'error');
    postBridge('/result', { id: 'job-' + next.seq, ok: false, info: e.message });
  }
}

// Opens the job, applies, checks Connects, fills the form; sends only with auto-send on.
async function applyJob(msg) {
  const b = msg.body || {};
  const url = b.url || msg.fields?.url;
  if (!url) return ['skipped', 'message has no job link'];

  await step(`Open job: ${b.title || url}`, () => navigate(url));
  const job = await step('Read job page', async () => {
    const r = await up('extract');
    return { ...r.data, info: `${r.data.jobType || '?'}, ${r.data.connectsRequired} Connects` };
  });
  if (!job.canApply) return ['skipped', 'no Apply now button (already applied or closed)'];

  await think();
  await step('Click "Apply now"', async () => {
    const r = await retry(() => click({ text: 'Apply now', exact: true }), 15000);
    if (!r.ok) throw new Error('Apply now button not found');
    return r;
  });
  await step('Wait for the proposal form', async () => {
    const r = await retry(() => exists({ selector: '#step-rate, input[name="milestoneMode"]' }), 25000);
    if (!r.ok) throw new Error('proposal form did not load');
    return { info: 'loaded' };
  });
  let form = (await up('apply'));

  // Connects left after sending: the form's "you'll have M Connects remaining" already has the
  // required N taken off (it equals the job page's "Available Connects" − N); fall back to that.
  const left = form.connectsAfter ?? (job.connectsAvailable != null && form.connectsRequired != null ? job.connectsAvailable - form.connectsRequired : null);
  await log(`Connects: requires ${form.connectsRequired}, left after sending ${left}${form.connectsWarning ? ' — ' + form.connectsWarning : ''}`);
  // Can't be sent at all: stop before filling.
  if (form.connectsWarning || (left != null && left < 0)) {
    await telegram([
      '⚠️ <b>Not enough Connects</b>',
      `Required: ${form.connectsRequired ?? '?'} · Available: ${job.connectsAvailable ?? '?'}`,
      form.connectsWarning ? esc(form.connectsWarning) : '',
      `Job: <a href="${esc(url)}">${esc(b.title || job.title)}</a>`,
    ].filter(Boolean));
    setStatus('paused', 'not enough Connects', 'noConnects');
    await log('Paused: not enough Connects. Top up, then press "Charged?".', 'error');
    return ['failed', `not enough Connects (requires ${form.connectsRequired}, available ${job.connectsAvailable})`];
  }

  const budget = b.budget || {};
  const fill = { coverLetter: b.proposal || '', answers: (b.screening_answers || []).map((a) => (typeof a === 'string' ? a : a.answer || a.text || '')) };
  if (form.jobType === 'hourly') {
    if (budget.amount != null) fill.hourlyRate = budget.amount;
    fill.rateIncrease = 'Never';
  } else if (form.jobType === 'fixed') {
    fill.fixedMode = 'project';
    if (budget.amount != null) fill.bid = budget.amount;
    if (job.duration) fill.duration = job.duration;
  }
  await think();
  await step('Fill the proposal', async () => {
    const r = await up('fillApply', fill);
    if (!r.ok) throw new Error(r.info);
    form = r.form;
    return { info: r.info.slice(0, 200) };
  });

  // Check before sending: amounts, cover letter, every screening question answered, rate increase.
  const problems = [];
  if (!form.textareas[0] || form.textareas[0].filled < 50) problems.push('cover letter empty');
  const unanswered = form.textareas.slice(1).filter((t) => !t.filled).map((t) => t.label);
  if (unanswered.length) problems.push(`${unanswered.length} screening question(s) unanswered`);
  if (form.jobType === 'hourly' && !/^\$[1-9]/.test(form.hourlyRate || '')) problems.push(`hourly rate is ${form.hourlyRate}`);
  if (form.jobType === 'hourly' && form.rateIncrease !== 'Never') problems.push(`rate increase is "${form.rateIncrease}"`);
  if (form.jobType === 'fixed' && !/^\$[1-9]/.test(form.bid || '')) problems.push(`bid is ${form.bid}`);
  if (form.jobType === 'fixed' && form.hasDurationQuestion && /^Select/.test(form.duration || 'Select')) problems.push('duration not chosen');
  if (problems.length) {
    await telegram(['📝 <b>Proposal needs attention</b>', esc(problems.join('; ')), `Job: <a href="${esc(url)}">${esc(b.title || job.title)}</a>`]);
    setStatus('paused', 'proposal needs attention');
    return ['ready', 'filled but needs attention: ' + problems.join('; ')];
  }

  if (!S.autoSend) {
    setStatus('paused', 'proposal ready — review and send');
    return ['ready', `filled (${form.jobType}, ${form.hourlyRate || form.bid}); auto-send is off — waiting for review`];
  }

  await think();
  await step(`Click "${form.sendButton}"`, async () => {
    const r = await click({ text: 'Send for', confirm: true });
    if (!r.ok) throw new Error(r.info);
    return r;
  });
  const sent = await retry(async () => {
    const t = await linkedTab();
    return { ok: !/\/apply\/?/.test(new URL(t.url).pathname) };
  }, 20000, 1000);
  if (!sent.ok) {
    const tab = await linkedTab();
    await postBridge('/image', { id: 'send-check-' + msg.seq, image: await screenshot(), url: tab.url });
    await telegram(['❓ <b>Send not confirmed</b>', 'Still on the proposal form after clicking Send.', `Job: <a href="${esc(url)}">${esc(b.title || job.title)}</a>`]);
    setStatus('paused', 'send not confirmed');
    return ['failed', 'clicked Send but the form did not close'];
  }
  const note = `sent for ${form.connectsRequired} Connects at ${form.hourlyRate || form.bid}`;
  // Connects left after sending: with the check on, alert and pause below the threshold
  // ("Still bid" carries on without it); with it off, only below the floor ("Charged?" turns it back on).
  const limit = S.connectsCheck ? S.lowConnects : CONNECTS_FLOOR;
  if (left != null && left < limit) {
    const sentLine = `Just sent: <a href="${esc(url)}">${esc(b.title || job.title)}</a> · ${form.connectsRequired} Connects`;
    if (S.connectsCheck) {
      await telegram(['🔻 <b>Connects running low</b>', `Left after this proposal: <b>${left}</b> (check: at least ${limit})`, sentLine]);
      setStatus('paused', `Connects low (${left} left)`, 'lowConnects');
      await log(`Paused: ${left} Connects left (check: at least ${limit}). "Still bid" carries on without the check.`, 'error');
    } else {
      await telegram(['🛑 <b>Connects almost out</b>', `Left after this proposal: <b>${left}</b> (below ${limit})`, sentLine]);
      setStatus('paused', `Connects almost out (${left} left)`, 'noConnects');
      await log(`Paused: ${left} Connects left (below ${limit}). Top up, then press "Charged?".`, 'error');
    }
    return ['sent', `${note} — ${left} Connects left, paused`];
  }
  return ['sent', `${note} — ${left ?? '?'} Connects left`];
}

// ---------- registration with the relay server ----------
// enrol (name) -> ticket; ask about the ticket until a person approves -> worker id;
// then ask for messages with that id until a channel is allocated. The extension
// cannot run before that. Every server answer ({status, message}) is kept in R.log.

const DEFAULT_SERVER = 'https://relay-production-7643.up.railway.app/upwork';
// state: unregistered | requesting | pending | waiting_channel | ready | rejected | error
let R = { server: DEFAULT_SERVER, name: '', state: 'unregistered', ticket: '', fingerprint: '', workerId: '', channels: [], log: [] };
let regRun = 0; // bumped to cancel a running loop
const regReady = chrome.storage.local.get('reg').then(({ reg }) => {
  if (reg) R = { ...R, ...reg };
  if (!R.name) R.name = 'up-handler-' + Math.random().toString(36).slice(2, 6);
  if (['requesting', 'pending', 'waiting_channel', 'ready'].includes(R.state)) startRegLoop();
});

function saveReg() {
  return chrome.storage.local.set({ reg: R });
}

async function regEvent(text, level = 'info') {
  R.log = [...R.log, { ts: new Date().toISOString(), level, text }].slice(-60);
  await saveReg();
  log(`[registration] ${text}`, level);
}

async function regSet(state, text, level) {
  R.state = state;
  await regEvent(text, level);
}

async function serverCall(method, path, body, auth, quiet = false) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (auth) headers.authorization = `Bearer ${auth}`;
  const res = await fetch(R.server.replace(/\/+$/, '') + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  const empty = !(data.messages || []).length && !(data.notices || []).length;
  if (!(quiet && res.ok && empty)) postBridge('/log', { level: 'info', msg: `[server] ${method} ${path} -> ${res.status} ${JSON.stringify(data).slice(0, 500)}` });
  return { code: res.status, ok: res.ok, data };
}

const serverText = (d) => [d.status, d.message || (typeof d.detail === 'string' ? d.detail : '')].filter(Boolean).join(': ');

// Channels a /messages answer shows this worker is in; null when it says nothing about it.
function channelsFrom(d) {
  if (Array.isArray(d.channels)) return d.channels.map((c) => (typeof c === 'string' ? c : c.name || c.channel)).filter(Boolean);
  if (d.channel) return [d.channel];
  const msgs = d.messages || d.items;
  if (Array.isArray(msgs) && msgs.length) return [...new Set(msgs.map((m) => m.channel).filter(Boolean))];
  return null;
}

async function regLoop(run) {
  let last = '';
  // Logs a server answer only when it says something new, so long-polls don't flood the log.
  const note = async (d) => {
    const t = serverText(d);
    if (t && t !== last) await regEvent('server — ' + t);
    last = t || last;
  };
  while (run === regRun) {
    await chrome.storage.local.set({ regHeartbeat: Date.now() }); // API call keeps the worker awake
    try {
      if (R.state === 'requesting') {
        const r = await serverCall('POST', '/enrol', { name: R.name, label: 'Up Handler Chrome extension' });
        if (run !== regRun) return;
        if (!r.ok) {
          await regSet('error', `enrol failed (${r.code}) ${serverText(r.data) || JSON.stringify(r.data)}`, 'error');
          return;
        }
        R.ticket = r.data.ticket || r.data.id || r.data.ref || '';
        R.fingerprint = r.data.fingerprint || r.data.code || '';
        await regSet('pending', `request sent — waiting for approval${R.fingerprint ? ` (fingerprint ${R.fingerprint})` : ''}`);
        await note(r.data);
        if (!R.ticket) {
          await regSet('error', 'server gave no ticket: ' + JSON.stringify(r.data), 'error');
          return;
        }
      } else if (R.state === 'pending') {
        const r = await serverCall('GET', `/enrol/${encodeURIComponent(R.ticket)}?wait=20`);
        if (run !== regRun) return;
        if (r.code === 404) {
          await regSet('rejected', 'server — ' + (serverText(r.data) || 'request declined or expired'), 'error');
          return;
        }
        await note(r.data);
        const id = r.data.worker_id || r.data.id;
        if (id) {
          R.workerId = id;
          await regSet('waiting_channel', `approved as "${r.data.name || R.name}" — waiting for a channel`);
        } else if (/reject|declin|refus/i.test(r.data.status || '')) {
          await regSet('rejected', 'server — ' + serverText(r.data), 'error');
          return;
        }
      } else if (R.state === 'waiting_channel') {
        const r = await serverCall('GET', '/messages?wait=20&limit=1', null, R.workerId);
        if (run !== regRun) return;
        if (r.code === 401 || r.code === 403) {
          await regSet('error', 'server — ' + (serverText(r.data) || 'worker id no longer accepted'), 'error');
          return;
        }
        await note(r.data);
        // Membership changes arrive once, as notices: {kind: "joined"|..., channel, message}.
        for (const n of r.data.notices || []) {
          await regEvent('server — ' + (n.message || `${n.kind} #${n.channel}`));
          if (n.kind === 'joined' && n.channel && !R.channels.includes(n.channel)) R.channels.push(n.channel);
          if (/left|removed/.test(n.kind || '')) R.channels = R.channels.filter((c) => c !== n.channel);
        }
        const ch = R.channels.length ? R.channels : channelsFrom(r.data);
        if (r.ok && ((ch && ch.length) || /^(ok|ready|active|assigned|member|joined)$/i.test(r.data.status || ''))) {
          R.channels = ch || [];
          await regSet('ready', `channel allocated${R.channels.length ? ': #' + R.channels.join(', #') : ''} — ready to run`);
        }
      } else if (R.state === 'ready') {
        // The server counts a worker as online while it holds a /messages request open,
        // so a registered worker keeps asking, for as long as it is registered.
        const r = await serverCall('GET', '/messages?wait=25&limit=50', null, R.workerId, true);
        if (run !== regRun) return;
        if (r.code === 401 || r.code === 403) {
          await regSet('error', 'server — ' + (serverText(r.data) || 'worker id no longer accepted'), 'error');
          return;
        }
        if (!r.ok) throw new Error(`messages ${r.code}`);
        for (const n of r.data.notices || []) {
          await regEvent('server — ' + (n.message || `${n.kind} #${n.channel}`));
          if (n.kind === 'joined' && n.channel && !R.channels.includes(n.channel)) R.channels.push(n.channel);
          if (/left|removed/.test(n.kind || '')) R.channels = R.channels.filter((c) => c !== n.channel);
        }
        if ((r.data.notices || []).length) {
          await saveReg();
          if (!R.channels.length) await regSet('waiting_channel', 'no channel left — waiting for a channel');
        }
        await receive(r.data.messages || []);
      } else return;
    } catch (e) {
      await regEvent('server unreachable: ' + e.message + ' — retrying', 'error');
      await sleep(5000);
    }
    await sleep(1000);
  }
}

// Messages from the channel are kept in a local inbox (and shown in the bridge log) before
// being acknowledged, so the server moves this worker's cursor on without losing anything.
async function receive(msgs) {
  if (!msgs.length) return;
  const { inbox = [] } = await chrome.storage.local.get('inbox');
  inbox.push(...msgs.map((m) => ({ ...m, state: 'new', receivedAt: new Date().toISOString() })));
  await chrome.storage.local.set({ inbox: inbox.slice(-300) });
  await log(`📨 ${msgs.length} message(s) from #${[...new Set(msgs.map((m) => m.channel))].join(', #')}`);
  postBridge('/report', { id: 'inbox-' + Date.now(), kind: 'json', data: msgs });
  const top = {};
  for (const m of msgs) if (m.channel && m.seq != null) top[m.channel] = Math.max(top[m.channel] ?? -Infinity, m.seq);
  for (const [channel, seq] of Object.entries(top)) await serverCall('POST', '/ack', { channel, seq }, R.workerId);
}

function startRegLoop() {
  const run = ++regRun;
  regLoop(run).catch((e) => regSet('error', e.message, 'error'));
}

function regPublic() {
  const { log: regLog, workerId, ...rest } = R;
  return { ...rest, log: regLog, workerId: workerId ? '••••' + workerId.slice(-4) : '' };
}

// ---------- popup / settings / alarm wiring ----------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await ready;
    await regReady;
    switch (msg.action) {
      case 'register':
        if (msg.server) R.server = msg.server.trim();
        if (msg.name) R.name = msg.name.trim();
        Object.assign(R, { ticket: '', fingerprint: '', workerId: '', channels: [], log: [] });
        await regSet('requesting', `registering "${R.name}" with ${R.server}`);
        startRegLoop();
        break;
      case 'unregister':
        regRun++;
        Object.assign(R, { ticket: '', fingerprint: '', workerId: '', channels: [] });
        await regSet('unregistered', 'registration reset on this device');
        break;
      case 'link': {
        const tab = msg.tab;
        S.linkedTabId = tab.id;
        S.linkedTitle = tab.title;
        await save();
        await log(`Linked tab #${tab.id}: ${tab.title}`);
        break;
      }
      case 'run':
        if (R.state !== 'ready') throw new Error('Not registered yet: register in Settings and wait for a channel to be allocated.');
        await linkedTab();
        await chrome.storage.session.set({ logs: [] });
        setStatus('running', 'working the job queue');
        await log(`Run — ${(await inbox()).filter((m) => !m.state || m.state === 'new').length} job(s) queued`);
        startCommandLoop();
        break;
      case 'pause':
        setStatus('paused');
        await log('Paused');
        break;
      case 'stillBid':
        S.connectsCheck = false;
        setStatus('running', 'working the job queue');
        await log(`Still bid: Connects check off — carrying on until fewer than ${CONNECTS_FLOOR} are left`);
        startCommandLoop();
        break;
      case 'charged':
        S.connectsCheck = true;
        setStatus('running', 'working the job queue');
        await log(`Charged: Connects check back on (at least ${S.lowConnects})`);
        startCommandLoop();
        break;
      case 'connectsCheck':
        S.connectsCheck = !!msg.on;
        await save();
        await log(`Connects check ${S.connectsCheck ? `on (at least ${S.lowConnects} left after sending)` : `off (alert only below ${CONNECTS_FLOOR})`}`);
        break;
      case 'resume':
        setStatus('running');
        await log('Resumed');
        startCommandLoop();
        break;
      case 'stop':
        setStatus('stopped', '');
        await log('Stop requested');
        break;
      case 'humanize':
        S.human = { on: !!msg.on, speed: Number(msg.speed) || 1 };
        await save();
        await log(`Human-like browsing ${S.human.on ? `on (speed ×${S.human.speed})` : 'off'}`);
        break;
      case 'telegram':
        S.telegram = { chatId: (msg.chatId || '').trim(), token: (msg.token || '').trim() || S.telegram.token };
        await save();
        await log('Telegram settings saved');
        break;
      case 'telegramTest':
        if (!(await telegram(['✅ Test message: alerts from this extension will arrive here.']))) throw new Error('Telegram test failed — check chat ID and token (see the log).');
        break;
      case 'lowConnects':
        S.lowConnects = Math.max(0, parseInt(msg.value, 10) || 0);
        await save();
        await log(`Low-Connects alert below ${S.lowConnects}`);
        break;
      case 'autoSend':
        S.autoSend = !!msg.on;
        await save();
        await log(`Auto-send ${S.autoSend ? 'ON — proposals are sent without review' : 'off — stops before Send for review'}`);
        break;
      case 'settings':
        S.apiKey = msg.apiKey || '';
        await save();
        await log(S.apiKey ? 'API key saved — analysis via Anthropic API' : 'API key cleared — analysis via bridge');
        break;
    }
    const items = await inbox();
    const queue = { new: 0, ready: 0, sent: 0, failed: 0, skipped: 0 };
    for (const m of items) { const k = !m.state || m.state === 'applying' ? 'new' : m.state; if (k in queue) queue[k]++; }
    return {
      ok: true,
      state: { ...S, apiKey: S.apiKey ? '••••' + S.apiKey.slice(-4) : '', telegram: { chatId: S.telegram.chatId, token: S.telegram.token ? '••••' + S.telegram.token.slice(-4) : '' } },
      reg: regPublic(),
      queue,
    };
  })()
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== S.linkedTabId) return;
  S.linkedTabId = null;
  S.linkedTitle = '';
  if (S.status === 'running' || S.status === 'paused') setStatus('stopped', '');
  save();
  log('Linked tab closed', 'error');
});

// A reload or update of the extension starts idle; only a plain worker restart (Chrome
// suspending it) carries on with a run.
chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  if (S.status === 'running' || S.status === 'paused') {
    setStatus('idle', '');
    await log('Extension reloaded — press Run to start working the queue');
  }
});

// Keeps the worker waking up while a run is active.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async () => {
  await ready;
  await regReady;
  if (S.status === 'running' || S.status === 'paused') startCommandLoop();
  // Restart registration polling if the worker was killed mid-wait.
  const beat = (await chrome.storage.local.get('regHeartbeat')).regHeartbeat || 0;
  if (['requesting', 'pending', 'waiting_channel', 'ready'].includes(R.state) && Date.now() - beat > 45000) startRegLoop();
});
