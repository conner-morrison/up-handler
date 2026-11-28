// Up Handler — background service worker.
// Drives the linked tab itself (navigate / click / type / scroll / wait).
// Only image analysis goes to AI: the local bridge (Claude Code session) or,
// once an API key is saved, the Anthropic API directly.

const BRIDGE = 'http://127.0.0.1:8765';
const MODEL = 'claude-opus-5-5';

// status: idle | running | paused | stopped | teaching (bridge commands only, queue untouched)
// human: human-like browsing (curved pointer, uneven scrolls, typing, random breaks); speed scales all delays.
// autoSend: click "Send for N Connects" by itself after filling (off = stop there for review).
const S_DEFAULT = { linkedTabId: null, linkedTitle: '', status: 'idle', step: '', apiKey: '', human: { on: true, speed: 1 }, telegram: { chatId: '', token: '' }, autoSend: false, connectsCheck: true, stillBid: false, lowConnects: 300, pauseReason: '' };
let S = structuredClone(S_DEFAULT);
// With the Connects check off, sending still stops below this many Connects left.
const CONNECTS_FLOOR = 30;
// "Boost or no": clients who spent less than this get their past freelancers checked.
const BOOST_SPENT_MAX = 10000;
const BOOST_PROFILES_MAX = 5;
const ODD_COUNTRIES = /^(India|Pakistan|Philippines)$/i;
// Boost section on the proposal form: top bid over this → no boost; from BOOST_NOW_MIN up to it
// → boost right after sending; below → the boost timeset time stands.
const BOOST_TOP_MAX = 300;
const BOOST_NOW_MIN = 200;

// "Boost timeset" (user's table): when the job was created, in the client's clock → when to
// boost. Ranges are [from, to); boost is that day's time, or 45 min after created. New clients
// (flag from the server) are type A: 45 min after created.
const BOOST_TIMES = [
  ['B', '03:00', '07:00', '07:40'],
  ['C', '07:00', '08:30', '12:00'],
  ['D', '08:30', '11:00', '11:30'],
  ['E', '11:00', '12:30', '13:20'],
  ['F', '12:30', '13:00', '16:30'],
  ['G', '13:00', '15:30', '16:00'],
  ['H', '15:30', '16:00', '+45'],
  ['I', '16:00', '17:00', '20:15'],
  ['J', '17:00', '19:30', '20:15'],
  ['K', '19:30', '22:30', '23:00'],
  ['L', '22:30', '23:30', '+45'],
  ['M', '23:30', '03:00', '04:00'], // across midnight: the coming 4 am
];
let loopActive = false;
// Saved state over the defaults; a linked tab that closed while the worker was asleep
// (onRemoved missed) is let go.
function loadState(state) {
  const d = structuredClone(S_DEFAULT);
  S = state ? { ...d, ...state, human: { ...d.human, ...(state.human || {}) }, telegram: { ...d.telegram, ...(state.telegram || {}) } } : d;
  if (S.linkedTabId != null) chrome.tabs.get(S.linkedTabId).catch(() => {
    S.linkedTabId = null;
    S.linkedTitle = '';
    if (active()) S.status = 'stopped';
    save();
  });
}

const ready = chrome.storage.local.get('state').then(({ state }) => {
  loadState(state);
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
    if (active()) startCommandLoop();
  }, 1500);
});

class Stopped extends Error {}

// Database file (Settings → Database / Load database): all of chrome.storage.local plus the log.
const DB_FORMAT = 'up-handler-db';

// Run / Teach / Stop cut off the loop before them, even one stuck in a page call that never
// returns (e.g. a scroll animation in a hidden tab): its pending waits reject with Stopped.
let loopGen = 0;
let abortLoop;
let loopAborted;
function armAbort() {
  loopAborted = new Promise((_, reject) => (abortLoop = () => reject(new Stopped())));
  loopAborted.catch(() => {});
}
armAbort();
const cancellable = (p) => Promise.race([p, loopAborted]);

async function cutOffLoop() {
  abortLoop();
  armAbort();
  loopGen++;
  loopActive = false;
  // Jobs left mid-way or at review go back to Waiting.
  const items = await inbox();
  const stuck = items.filter((m) => m.state === 'applying' || m.state === 'ready');
  if (!stuck.length) return;
  const now = new Date().toISOString();
  stuck.forEach((m) => Object.assign(m, { state: 'new', note: '', updatedAt: now }));
  await chrome.storage.local.set({ inbox: items });
  await log(`↩ ${stuck.length} job(s) back to Waiting: ${stuck.map((m) => m.body?.title || 'job').join(', ')}`);
}

const DAY = 86400000;
const hm = (t) => +t.slice(0, 2) * 60 + +t.slice(3);

// Day and time in Japan, e.g. "Nov 27 14:05".
const jstText = (iso) => new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

// The server's "client is new" flag (accepts a few spellings).
function clientIsNew(b) {
  const v = b.client_new ?? b.new_client ?? b.clientNew ?? b.client?.new ?? b.client?.is_new;
  return v === true || /^(true|yes|new|1)$/i.test(String(v ?? ''));
}

// Boost type and time (ISO) for a job, from job.created (needs clientOffset unless type A).
function boostPlan(created, clientNew) {
  const at = Date.parse(created?.iso || '');
  if (!at) return null;
  const plus45 = new Date(at + 45 * 60000).toISOString();
  if (clientNew) return { type: 'A', at: plus45, rule: 'new client → 45 min after created' };
  const off = created.clientOffset;
  if (off == null) return null;
  const local = at + off * 60000; // the client's wall clock, as if it were UTC
  const sinceMidnight = ((local % DAY) + DAY) % DAY;
  const m = Math.floor(sinceMidnight / 60000);
  for (const [type, from, to, boost] of BOOST_TIMES) {
    const a = hm(from), z = hm(to);
    if (!(a < z ? m >= a && m < z : m >= a || m < z)) continue;
    const rule = `created ${from}–${to} client time → ${boost === '+45' ? '45 min after created' : boost}`;
    if (boost === '+45') return { type, at: plus45, rule };
    let t = local - sinceMidnight + hm(boost) * 60000;
    if (t <= local) t += DAY;
    return { type, at: new Date(t - off * 60000).toISOString(), rule };
  }
  return null;
}

// "$1.2K" / "$350" / "$2M" → dollars (null if no amount).
function dollars(t) {
  const m = String(t || '').match(/\$([\d.,]+)\s*([KM])?/i);
  return m ? Math.round(parseFloat(m[1].replace(/,/g, '')) * ({ K: 1e3, M: 1e6 }[(m[2] || '').toUpperCase()] || 1)) : null;
}

const active = () => ['running', 'paused', 'teaching'].includes(S.status);

function save() {
  return chrome.storage.local.set({ state: S });
}

// reason (paused only): 'lowConnects' → popup offers "Still bid", 'noConnects' → "Charged?".
// 'boosting' (a person is boosting a job from the Queue) → "Boosted?".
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
  while (S.status === 'paused') await cancellable(sleep(300));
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
  await humanGate(url);
  return { info: url };
}

// Login page, logged-out header or a "verify you are human" check in place of the page.
function pageGate() {
  const u = location.href;
  const t = `${document.title}\n${(document.body?.innerText || '').slice(0, 4000)}`;
  if (/^\/(ab\/account-security\/login|login)\b/i.test(location.pathname) || /^accounts\./i.test(location.host) || /^Log in to Upwork$/im.test(t)) return { kind: 'login page', url: u };
  if (/^(Verify you are human|Just a moment\.\.\.|Press (and|&) hold)/im.test(t) || /Checking (if the site connection is secure|your browser)|needs to review the security of your connection/i.test(t) ||
    document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #challenge-form, [name="cf-turnstile-response"]')) return { kind: 'human check', url: u };
  if (/^Log in$/im.test(t) && /^Sign up$/im.test(t)) return { kind: 'logged out', url: u };
  return null;
}

// On a gate: Telegram alert; while running, pause until a person has dealt with it and resumes.
async function humanGate(url) {
  let g = await inPage(pageGate);
  while (g) {
    await telegram(['🔐 <b>Login / human check</b>', `${esc(g.kind)} on <a href="${esc(g.url)}">${esc(url)}</a>`, S.status === 'running' ? 'Paused — sort it out in the linked tab, then Resume.' : '']);
    await log(`🔐 ${g.kind} on ${g.url}`, 'error');
    if (S.status !== 'running') return; // teach mode / idle: alert only
    setStatus('paused', `${g.kind} — sort it out, then Resume`, 'humanCheck');
    await checkpoint();
    // Logging in can land elsewhere: open the page again, then look once more.
    const tab = await linkedTab();
    const loaded = waitForLoad(tab.id);
    await chrome.tabs.update(tab.id, { url });
    await loaded;
    await sleep(1500);
    g = await inPage(pageGate);
  }
}

async function inPage(func, ...args) {
  const tab = await linkedTab();
  const [r] = await cancellable(chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args }));
  return r && r.result;
}

// Calls a function of the page helpers, injected on demand: "HU.x" from human.js
// (human-like pointer/scroll/typing), plain "x" from upwork-page.js (Upwork knowledge).
async function up(fn, ...args) {
  const tab = await linkedTab();
  await cancellable(chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['human.js', 'upwork-page.js'] }));
  const [r] = await cancellable(chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: (path, a, human) => {
      Object.assign(window.__HU, human);
      const [obj, name] = path.startsWith('HU.') ? [window.__HU, path.slice(3)] : [window.__UP, path];
      return obj[name](...a);
    },
    args: [fn, args, S.human],
  }));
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
    try { await up('HU.idle', slice); } catch (e) { if (e instanceof Stopped) throw e; await sleep(slice); }
  }
}

// Retries a page action until it reports ok or the timeout passes.
async function retry(fn, timeout = 15000, every = 700, guard = checkpoint) {
  const end = Date.now() + timeout;
  let res;
  while (true) {
    await guard();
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
  } catch (e) {
    if (e instanceof Stopped) throw e;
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
      const all = await collectAllProposals();
      await mergeHistory(all);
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

async function commandLoop(gen) {
  await log('Listening for commands from bridge…');
  while (gen === loopGen) {
    await checkpoint();
    const res = await fetch(`${BRIDGE}/commands`).then((x) => x.json()).catch(() => null);
    for (const cmd of (res && res.commands) || []) {
      if (gen !== loopGen) {
        postBridge('/result', { id: cmd.id, ok: false, info: 'cut off by Run/Teach/Stop — send it again' });
        continue;
      }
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
    await processDueBoost();
    await processNextJob(gen);
    await sleep(1000);
  }
}

function startCommandLoop() {
  if (loopActive) return;
  loopActive = true;
  const gen = loopGen;
  commandLoop(gen)
    .catch((e) => !(e instanceof Stopped) && log('Command loop error: ' + e.message, 'error'))
    .finally(() => gen === loopGen && (loopActive = false));
}

// ---------- the task ----------

// ---------- proposals history ----------
// One record per proposal: {key, proposalId, jobId, title, url, date, connects, status, boostedAt,
// boostedAtExact, sentAt, viewed, interview, call, hire}. Filled from the proposals list (Refresh) and
// from the extension's own sends; call / hire are ticked by hand on the History tab.
// status: 'boosted' | 'outbid' | '' from Upwork's badge. boostedAt: when it was boosted — the send
// time for the extension's own proposals (exact), else when a Refresh first saw the badge.

const boostStatus = (badge) => (/outbid/i.test(badge || '') ? 'outbid' : /^Boosted/i.test(badge || '') ? 'boosted' : '');

// Active + every page of Submitted proposals, read in the linked tab.
async function collectAllProposals(guard = checkpoint) {
  const tab = await linkedTab();
  if (!/\/nx\/proposals\/?$/.test(new URL(tab.url).pathname)) await navigate('https://www.upwork.com/nx/proposals/');
  const r = await retry(async () => {
    const x = await up('proposalsList');
    return { ok: x.submitted.length > 0 || x.submittedCount === 0, x };
  }, 15000, 700, guard);
  if (r.x.page.current !== 1) await up('goToPage', 1);
  const first = await up('proposalsList');
  const all = { ...first, submitted: [...first.submitted] };
  for (let p = 2; p <= first.page.total; p++) {
    await guard();
    const n = await up('nextPage');
    if (!n.ok) throw new Error(n.info);
    await sleep(500);
    all.submitted.push(...(await up('proposalsList')).submitted);
  }
  delete all.page;
  return all;
}

async function historyItems() {
  return (await chrome.storage.local.get('history')).history || [];
}

function findRecord(items, r) {
  return items.find((h) => (r.proposalId && h.proposalId === r.proposalId) || (r.jobId && h.jobId === r.jobId) || h.title === r.title);
}

// Upwork's lists into the history: viewed and interview only ever switch on.
async function mergeHistory(all) {
  const items = await historyItems();
  const rows = [...all.active.map((r) => ({ ...r, interview: true })), ...all.submitted.map((r) => ({ ...r, interview: false }))];
  for (const r of rows) {
    let h = findRecord(items, r);
    if (!h) items.push((h = { key: r.proposalId || r.title, connects: null, call: false, hire: false, viewed: false, interview: false }));
    const status = boostStatus(r.boost);
    if (!status) Object.assign(h, { boostedAt: null, boostedAtExact: false });
    else if (!h.boostedAt) Object.assign(h, { boostedAt: h.sentAt || new Date().toISOString(), boostedAtExact: !!h.sentAt });
    Object.assign(h, {
      proposalId: r.proposalId || h.proposalId || null,
      title: r.title,
      url: r.url || h.url,
      date: r.date || h.date,
      status,
      viewed: h.viewed || !!r.viewedByClient,
      interview: h.interview || r.interview,
      updatedAt: new Date().toISOString(),
    });
  }
  await chrome.storage.local.set({ history: items, historyUpdatedAt: new Date().toISOString() });
  return items.length;
}

// A proposal the extension just sent, with the Connects it cost.
async function recordSent(rec) {
  const items = await historyItems();
  let h = findRecord(items, rec);
  if (!h) items.push((h = { key: rec.proposalId || rec.jobId || rec.title, call: false, hire: false, viewed: false, interview: false, status: '', boostedAt: null }));
  Object.assign(h, rec, { updatedAt: new Date().toISOString() });
  await chrome.storage.local.set({ history: items });
}

// A sent job leaves the Queue: its History record becomes visible.
// patch: fields, or a function of the record returning them.
async function releaseToHistory(it, patch) {
  const items = await historyItems();
  const h = findRecord(items, { jobId: it.jobId, title: it.body?.title });
  if (h) Object.assign(h, { pendingBoost: false }, typeof patch === 'function' ? patch(h) : patch, { updatedAt: new Date().toISOString() });
  await chrome.storage.local.set({ history: items });
}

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
// | skipped (can't apply) | dropped (activity rules) | failed. Items from before states existed count as new.

async function inbox() {
  return (await chrome.storage.local.get('inbox')).inbox || [];
}

async function setJobState(seq, state, note) {
  const items = await inbox();
  const it = items.find((m) => m.seq === seq);
  if (it) Object.assign(it, { state, note: note || '', updatedAt: new Date().toISOString() });
  await chrome.storage.local.set({ inbox: items });
}

async function updateJob(seq, patch) {
  const items = await inbox();
  const it = items.find((m) => m.seq === seq);
  if (it) Object.assign(it, patch, { updatedAt: new Date().toISOString() });
  await chrome.storage.local.set({ inbox: items });
  return it;
}

// "Boost confirm": at boost time a sent job is checked in the linked tab before any alert. Any "no" → no boost,
// moved to History. All passed → Telegram "Boost now" (the job stays until "Boosted" is ticked).
const BOOST_MIN_PROPOSALS = 30;

async function processDueBoost() {
  if (S.status !== 'running') return;
  const it = (await inbox()).find((m) => m.state === 'sent' && m.boost?.at && !m.boostDone && !m.boostChecked && Date.parse(m.boost.at) <= Date.now());
  if (!it) return;
  const title = it.body?.title || it.body?.url || 'job';
  try {
    const [boost, why, boostTop] = await boostCheck(it);
    if (!boost) {
      await updateJob(it.seq, { boostDone: true, boostChecked: true, boostNote: 'no boost: ' + why });
      await releaseToHistory(it, {});
      await log(`⏭ No boost — ${why}: ${title}`);
      return;
    }
    // The top bid read here is what a boost costs: added to the proposal's Connects on "Done".
    await updateJob(it.seq, { boostChecked: true, boostPhase: 'alerted', boostNote: 'confirmed: ' + why, boostTop: boostTop ?? null });
    await telegram(['🚀 <b>Boost now</b>', `<a href="${esc(it.proposalUrl || it.body?.url)}">${esc(title)}</a>`, esc(why)]);
    await log(`🚀 Boost confirm passed — alert sent: ${title}`);
    await showInQueue(it.seq);
  } catch (e) {
    if (e instanceof Stopped) throw e;
    // Not retried in a loop: say so once and leave it in the Queue for a person.
    await updateJob(it.seq, { boostChecked: true, boostNote: 'boost confirm failed: ' + e.message });
    await telegram(['⚠️ <b>Boost confirm could not finish</b>', `<a href="${esc(it.proposalUrl || it.body?.url)}">${esc(title)}</a>`, esc(e.message)]);
    await log(`✗ Boost confirm: ${title}: ${e.message}`, 'error');
  }
}

// Opens Settings → Queue on one job. Never over the linked tab: a background tab is throttled,
// so if the Settings tab would share its window, Settings gets a window of its own.
async function showInQueue(seq) {
  const url = chrome.runtime.getURL(`settings.html#queue:${seq}`);
  const linked = S.linkedTabId != null ? await chrome.tabs.get(S.linkedTabId).catch(() => null) : null;
  const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL('settings.html') + '*' });
  const tab = tabs.find((t) => !linked || t.windowId !== linked.windowId);
  if (tab) {
    await chrome.tabs.update(tab.id, { url, active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.windows.create({ url, focused: true, width: 1100, height: 900 });
  }
}

// Returns [true, summary] when every check passes, else [false, reason].
async function boostCheck(it) {
  const b = it.body || {};
  await log(`— Boost confirm: ${b.title || b.url}`);
  await step(`Open job: ${b.title || b.url}`, () => navigate(b.url));
  const job = await readJob();
  if (job.unavailable) return [false, job.unavailable === 'closed' ? 'job is no longer available' : 'job is not viewable (private)'];
  const rules = await activityRules(job);
  if (rules.drop) return [false, rules.drop];
  if (rules.total < BOOST_MIN_PROPOSALS) return [false, `${rules.total} proposals (under ${BOOST_MIN_PROPOSALS})`];

  await act('Open "Proposals and offers"', () => navigate('https://www.upwork.com/nx/proposals/'));
  const all = await step('Find the proposal in Active / Submitted', async () => {
    const x = await collectAllProposals();
    return { ...x, info: `${x.active.length} active, ${x.submitted.length} submitted` };
  });
  const pid = (it.proposalUrl || '').match(/proposals\/(\d+)/)?.[1];
  const match = (r) => (pid && r.proposalId === pid) || (r.title && r.title === b.title);
  if (all.active.some(match)) return [false, 'in Active proposals (client is chatting)'];
  const row = all.submitted.find(match);
  if (!row) throw new Error('not found in Active or Submitted proposals');
  if (row.viewedByClient) return [false, 'viewed by client'];

  await act('Open the proposal', () => navigate(row.url || it.proposalUrl));
  await act('Click "Edit proposal"', async () => {
    const r = await retry(() => click({ text: 'Edit proposal', exact: true }), 15000);
    if (!r.ok) throw new Error('Edit proposal button not found');
    return r;
  });
  const top = await step('Read the top boost bid', async () => {
    const r = await retry(() => up('editBoost'), 15000, 700);
    if (!r.ok) throw new Error(r.info);
    return r;
  });
  // Leave edit mode without saving anything.
  await act('Click "Cancel" (nothing saved)', () => click({ text: 'Cancel', exact: true }));
  if (top.top > BOOST_TOP_MAX) return [false, `top boost ${top.top} Connects (over ${BOOST_TOP_MAX})`];
  return [true, `${rules.total} proposals · not viewed · top boost ${top.top} Connects`, top.top];
}

async function processNextJob(gen) {
  if (S.status !== 'running') return;
  const next = (await inbox()).find((m) => !m.state || m.state === 'new');
  if (!next) return;
  const title = next.body?.title || next.fields?.title || 'job';
  await setJobState(next.seq, 'applying');
  try {
    const [state, note] = await applyJob(next);
    await setJobState(next.seq, state, note);
    await log(`${state === 'sent' ? '✅' : state === 'ready' ? '📝' : state === 'dropped' ? '🗑' : '⏭'} ${title}: ${note}`);
    postBridge('/result', { id: 'job-' + next.seq, ok: true, info: `${state}: ${note}` });
  } catch (e) {
    if (e instanceof Stopped) {
      // A cut-off loop leaves the job to cutOffLoop (a fresh loop may already be on it).
      if (gen === loopGen) await setJobState(next.seq, 'new');
      throw e;
    }
    await setJobState(next.seq, 'failed', e.message);
    await log(`✗ ${title}: ${e.message}`, 'error');
    postBridge('/result', { id: 'job-' + next.seq, ok: false, info: e.message });
  }
}

// One visible action: a human pause first, then the step (logged on its own).
async function act(name, fn) {
  await think();
  return step(name, fn);
}

// A page call that must report ok.
async function upOk(fn, ...args) {
  const r = await up(fn, ...args);
  if (!r || !r.ok) throw new Error((r && r.info) || `${fn} failed`);
  return r;
}

// Reads the open job page; "Activity on this job" renders a moment after the rest.
async function readJob() {
  return step('Read the job details', async () => {
    const r = await retry(async () => {
      const j = await up('job');
      return { ok: !!j.activity || !!j.unavailable, j };
    }, 8000, 500);
    const j = r.j;
    if (j.unavailable) return { ...j, info: j.note };
    return { ...j, info: `${j.jobType || '?'}, ${j.connectsRequired} Connects, posted ${j.posted || '?'}` };
  });
}

// Drop rules from "Activity on this job", one look at a time. Returns { drop: reason | null,
// total: proposals (unopened + opened + shortlisted + archived) }.
async function activityRules(job) {
  const interviews = job.activity?.interviews ?? 0;
  const invites = job.activity?.invites ?? 0;
  await act('Go to "Activity on this job"', () => up('HU.scroll', { selector: '[data-test="proposals-insights-v2-job-activity-section"]' }));
  const pr = await act('Open "Proposals" and read shortlisted', async () => {
    const rows = (await up('activityDetails', ['proposals'])).proposals || [];
    const n = {};
    for (const k of ['unopened', 'opened', 'shortlisted', 'archived']) {
      const i = rows.indexOf(k);
      if (i > 0) n[k] = Number(String(rows[i - 1]).replace(/[^0-9]/g, ''));
    }
    if (n.shortlisted == null) throw new Error('could not read the shortlisted number');
    const total = Object.values(n).reduce((a, x) => a + x, 0);
    return { n: n.shortlisted, total, info: `${n.shortlisted} shortlisted · ${total} proposals` };
  });
  const out = { drop: null, total: pr.total };
  if (pr.n > 0) return { ...out, drop: `${pr.n} shortlisted` };
  if (interviews > 0) {
    if (!invites) return { ...out, drop: `${interviews} interview(s) with no invites` };
    const accepted = await act('Open "Invites" and read accepted', async () => {
      const rows = (await up('activityDetails', ['invites'])).invites || [];
      const m = rows.map((l) => l.match(/^Accepted:\s*(\d+)/i)).find(Boolean);
      if (!m) throw new Error('could not read accepted invites');
      return { n: +m[1], info: `${+m[1]} accepted of ${invites} invites, ${interviews} interviews` };
    });
    if (interviews > accepted.n) return { ...out, drop: `${interviews} interviews > ${accepted.n} accepted invites` };
  }
  return out;
}

// Two stages per job: "bid or no bid" (open the job, read it, drop rules) and
// "bid" (Apply now → fill the form → Send, sent only with auto-send on).
async function applyJob(msg) {
  const b = msg.body || {};
  const url = b.url || msg.fields?.url;
  if (!url) return ['skipped', 'message has no job link'];

  await log(`— Bid or no bid: ${b.title || url}`);
  await step(`Open job: ${b.title || url}`, () => navigate(url));

  // Like a person: look over the post, then read it.
  await act('Look over the job post', async () => {
    const u = (await up('job')).unavailable;
    if (u) return { info: u === 'closed' ? '"This job is no longer available."' : 'no job post shown' };
    const n = Math.round(rand(1, 3));
    for (let i = 0; i < n; i++) {
      await up('HU.scroll', { y: rand(250, 650) });
      await sleep(rand(700, 2200) * S.human.speed);
    }
    return { info: `scrolled ${n}×` };
  });
  const job = await readJob();
  // When the job was created (from "Posted … ago" and the client's local time), kept with the job.
  if (job.created) {
    const items = await inbox();
    const it = items.find((m) => m.seq === msg.seq);
    if (it) it.created = job.created;
    await chrome.storage.local.set({ inbox: items });
    await log(`Job created ${job.created.clientLocal ? job.created.clientLocal + ' ' + job.created.clientZone + ' (client, ' + job.created.clientPlace + ') · ' : ''}${job.created.jst} — from "${job.created.from}"`);
  }
  if (job.unavailable === 'private') return ['dropped', 'private job — only invited freelancers can view it'];
  if (job.unavailable === 'closed') return ['dropped', 'job is no longer available'];
  if (!job.canApply) return ['skipped', 'no Apply now button (already applied or closed)'];

  const rules = await activityRules(job);
  if (rules.drop) return ['dropped', rules.drop];

  // Last check of bid or no bid: any preferred qualification marked with the red "!" → drop.
  const quals = await act('Check "Preferred qualifications"', async () => {
    const q = await up('qualifications');
    if (q.items.length) await up('HU.scroll', { selector: 'ul.qualification-items' });
    return { ...q, info: q.items.length ? q.items.map((x) => `${x.label}: ${x.value} ${x.met ? '✓' : '❗'}`).join(' · ') : 'none listed' };
  });
  if (quals.unmet.length) return ['dropped', `qualification not met — ${quals.unmet.map((x) => `${x.label}: ${x.value}`).join('; ')}`];

  // Boost or no: who this client hired before (client spent < $10K). All new freelancers →
  // drop; every experienced one from India/Pakistan/Philippines → "Odd job." alert and pause.
  await log('— Boost or no');
  const spent = dollars(job.client?.totalSpent) ?? 0;
  if (spent >= BOOST_SPENT_MAX) {
    await log(`Client spent ${job.client.totalSpent} — profiles not checked`);
  } else {
    const links = (await up('historyFreelancers')).slice(0, BOOST_PROFILES_MAX);
    await log(`Client spent ${job.client?.totalSpent || '$0'} — ${links.length} freelancer profile(s) to check`);
    const seen = [];
    for (const f of links) {
      try {
        await act(`Open ${f.name}'s profile`, async () => {
          const r = await retry(() => click({ text: f.name, exact: true }), 10000);
          if (!r.ok) throw new Error(`${f.name} link not found`);
          return r;
        });
        seen.push(await step(`Read ${f.name}'s profile`, async () => {
          const r = await retry(() => up('profile'), 15000, 500);
          if (!r.ok) throw new Error(r.info);
          return r;
        }));
      } catch (e) {
        if (e instanceof Stopped) throw e;
        await log(`✗ ${f.name}: ${e.message}`, 'error');
      }
      await act('Back to the job', () => navigate(url));
    }
    const vets = seen.filter((p) => !p.isNew);
    if (seen.length && !vets.length) return ['dropped', `client spent ${job.client?.totalSpent || '$0'}; all ${seen.length} past freelancers are new`];
    if (vets.length && vets.every((p) => ODD_COUNTRIES.test(p.country || ''))) {
      await telegram([
        'Odd job.',
        `<a href="${esc(url)}">${esc(b.title || url)}</a>`,
        ...vets.map((p) => `${esc(p.name)} · ${esc(p.country)} · ${p.totalJobs} jobs · ${esc(p.totalEarnings || '?')}`),
      ]);
      setStatus('paused', 'odd job — Resume to bid, Stop to leave it');
      await log('Odd job: every experienced freelancer this client hired is from India, Pakistan or the Philippines — paused');
    }
  }

  await log('— Boost timeset');
  await step('Set the boost time', async () => {
    const it = (await inbox()).find((m) => m.seq === msg.seq);
    if (it?.boost?.edited) return { info: it.boost.at ? `keeping your time: ${jstText(it.boost.at)} JST` : 'no boost (cleared by hand)' };
    const plan = boostPlan(job.created, clientIsNew(b));
    await updateJob(msg.seq, { clientNew: clientIsNew(b), boost: plan });
    return { info: plan ? `${plan.type} type — boost at ${jstText(plan.at)} JST (${plan.rule})` : 'created time unknown — no boost time' };
  });

  await log('— Bid');
  await act('Click "Apply now"', async () => {
    const r = await retry(() => click({ text: 'Apply now', exact: true }), 15000);
    if (!r.ok) throw new Error('Apply now button not found');
    return r;
  });
  await step('Wait for the proposal form', async () => {
    const r = await retry(() => exists({ selector: '#step-rate, input[name="milestoneMode"]' }), 25000);
    if (!r.ok) throw new Error('proposal form did not load');
    return { info: 'loaded' };
  });
  let form = await act('Read the Connects', async () => {
    const f = await up('apply');
    return { ...f, info: `requires ${f.connectsRequired}, ${f.connectsAfter} left after sending` };
  });

  // Connects left after sending: the form's "you'll have M Connects remaining" already has the
  // required N taken off (it equals the job page's "Available Connects" − N); fall back to that.
  const left = form.connectsAfter ?? (job.connectsAvailable != null && form.connectsRequired != null ? job.connectsAvailable - form.connectsRequired : null);
  // After "Still bid" the limit follows the Connects on every job: back to the threshold (300)
  // once there are at least that many left, the floor (30) while there are fewer.
  if (S.stillBid && left != null && left >= S.lowConnects) {
    S.connectsCheck = true;
    S.stillBid = false;
    await save();
    await log(`Connects: ${left} left after this one — limit back to ${S.lowConnects}`);
  } else if (S.stillBid) {
    await log(`Connects: ${left ?? '?'} left after this one — limit stays ${CONNECTS_FLOOR} (Still bid)`);
  }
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

  // Fill the form one field at a time.
  const amount = b.budget?.amount;
  if (form.jobType === 'hourly') {
    if (amount != null) await act(`Set hourly rate $${amount}`, () => upOk('setField', '#step-rate', amount));
    await act('Rate increase: Never', () => upOk('chooseOption', 'How often do you want a rate increase?', 'Never'));
  } else if (form.jobType === 'fixed') {
    await act('Choose "By project"', () => upOk('setFixedMode', 'project'));
    if (amount != null) await act(`Set bid $${amount}`, () => upOk('setField', '#charged-amount-id', amount));
    if (job.duration && form.hasDurationQuestion) await act(`Duration: ${job.duration}`, () => upOk('chooseOption', 'How long will this project take?', job.duration));
  }
  if (b.proposal) await act('Put in the cover letter', () => upOk('fillTextarea', 0, b.proposal));
  const answers = (b.screening_answers || []).map((x) => (typeof x === 'string' ? x : x.answer || x.text || ''));
  for (const [i, text] of answers.entries()) {
    if (text) await act(`Answer question ${i + 1}`, () => upOk('fillTextarea', i + 1, text));
  }
  form = await act('Check the filled form', async () => {
    const f = await up('apply');
    return { ...f, info: `${f.jobType}, ${f.hourlyRate || f.bid}, cover letter ${f.textareas[0]?.filled || 0} chars` };
  });

  // Boost section: no section or top bid > 300 → no boost; 200–300 → right after sending;
  // under 200 → the boost timeset time. A time changed by hand in the Queue is kept.
  await step('Read the boost section', async () => {
    const bx = form.boost || {};
    const top = bx.topBids?.find((x) => x.rank === 1)?.connects ?? (bx.topBids?.length ? Math.max(...bx.topBids.map((x) => x.connects)) : bx.firstPlaceBid);
    const it = (await inbox()).find((m) => m.seq === msg.seq);
    const topText = top == null ? 'no boost section' : `top boost ${top} Connects`;
    if (it?.boost?.edited) return { info: `${topText} — keeping your ${it.boost.at ? 'time ' + jstText(it.boost.at) + ' JST' : 'no boost'} (set by hand)` };
    if (top == null || top > BOOST_TOP_MAX) {
      await updateJob(msg.seq, { boost: null, boostNote: `no boost: ${topText}` });
      return { info: `${topText} → no boost` };
    }
    if (top >= BOOST_NOW_MIN) {
      const boost = { type: 'now', at: new Date().toISOString(), afterSend: true, rule: `${topText} → right after sending` };
      await updateJob(msg.seq, { boost, boostNote: '' });
      return { info: boost.rule };
    }
    return { info: `${topText} → boost timeset stands${it?.boost?.at ? ': ' + jstText(it.boost.at) + ' JST' : ''}` };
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
  const after = new URL((await linkedTab()).url);
  const boostNow = (await inbox()).find((m) => m.seq === msg.seq)?.boost;
  if (boostNow?.afterSend) boostNow.at = new Date().toISOString();
  const boostAt = boostNow?.at || null;
  await updateJob(msg.seq, { jobId: job.jobId, proposalUrl: /\/proposals\/\d+/.test(after.pathname) ? after.href : null, boost: boostNow || null });
  await recordSent({
    pendingBoost: !!boostAt, // shown in History once the boost is ticked in the Queue
    proposalId: (after.pathname.match(/\/proposals\/(\d+)/) || [])[1] || null,
    jobId: job.jobId,
    title: b.title || job.title,
    url: (after.pathname.match(/\/proposals\/\d+/) ? after.href : url),
    date: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
    connects: form.connectsRequired,
    sentAt: new Date().toISOString(),
    created: job.created || null,
  });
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
  return ['sent', `${note} — ${left ?? '?'} Connects left${boostAt ? ' · boost ' + (boostNow.afterSend ? 'now' : jstText(boostAt) + ' JST') : ' · no boost'}`];
}

// ---------- registration with the relay server ----------
// enrol (name) -> ticket; ask about the ticket until a person approves -> worker id;
// then ask for messages with that id until a channel is allocated. The extension
// cannot run before that. Every server answer ({status, message}) is kept in R.log.

const DEFAULT_SERVER = 'https://relay-production-7643.up.railway.app/upwork';
// state: unregistered | requesting | pending | waiting_channel | ready | rejected | error
const R_DEFAULT = { server: DEFAULT_SERVER, name: '', state: 'unregistered', ticket: '', fingerprint: '', workerId: '', channels: [], log: [] };
let R = structuredClone(R_DEFAULT);
let regRun = 0; // bumped to cancel a running loop
function loadReg(reg) {
  R = { ...structuredClone(R_DEFAULT), ...(reg || {}) };
  if (!R.name) R.name = 'up-handler-' + Math.random().toString(36).slice(2, 6);
  if (['requesting', 'pending', 'waiting_channel', 'ready'].includes(R.state)) startRegLoop();
}
const regReady = chrome.storage.local.get('reg').then(({ reg }) => loadReg(reg));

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
        await cutOffLoop();
        setStatus('running', 'working the job queue');
        await log(`Run — ${(await inbox()).filter((m) => !m.state || m.state === 'new').length} job(s) queued`);
        startCommandLoop();
        break;
      case 'teach':
        await linkedTab();
        await cutOffLoop();
        setStatus('teaching', 'taking commands from the bridge — job queue on hold');
        await log('Teach mode — the job queue is left alone');
        startCommandLoop();
        break;
      case 'pause':
        setStatus('paused');
        await log('Paused');
        break;
      case 'stillBid':
        S.connectsCheck = false;
        S.stillBid = true;
        setStatus('running', 'working the job queue');
        await log(`Still bid: limit ${CONNECTS_FLOOR} while under ${S.lowConnects} Connects, back to ${S.lowConnects} once there are that many`);
        startCommandLoop();
        break;
      case 'charged':
        S.connectsCheck = true;
        S.stillBid = false;
        setStatus('running', 'working the job queue');
        await log(`Charged: Connects check back on (at least ${S.lowConnects})`);
        startCommandLoop();
        break;
      case 'connectsCheck':
        S.connectsCheck = !!msg.on;
        S.stillBid = false;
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
        await cutOffLoop();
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
      case 'refreshHistory': {
        if (S.status === 'running') throw new Error('A run is in progress — pause or stop it first, then refresh.');
        await log('History: reading Upwork proposals…');
        const n = await mergeHistory(await collectAllProposals(async () => {}));
        await log(`History: ${n} proposals`);
        break;
      }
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
      case 'setBoost': {
        // Boost time edited in the Queue (JST in the page, ISO here); empty clears it.
        const it = (await inbox()).find((m) => m.seq === msg.seq);
        if (!it) throw new Error('job not in the queue');
        // A time set by hand is the real boost time (cleared = no boost); no rule overrides it.
        const { afterSend, ...prev } = it.boost || {};
        const boost = { ...prev, type: msg.at ? prev.type || 'manual' : 'manual', at: msg.at || null, edited: true };
        await updateJob(msg.seq, { boost, boostChecked: false, boostNote: '' });
        if (!boost.at && it.state === 'sent') await releaseToHistory(it, {});
        await log(boost.at ? `Boost time set by hand: ${jstText(boost.at)} JST — ${it.body?.title || ''}` : `Boost cleared by hand (no boost) — ${it.body?.title || ''}`);
        break;
      }
      // Queue card "Handle": a person boosts the job now; the run pauses ("Boosted?" in the popup).
      case 'boostHandle': {
        const it = (await inbox()).find((m) => m.seq === msg.seq);
        if (!it) throw new Error('job not in the queue');
        await updateJob(msg.seq, { boostPhase: 'handling', handleBoostAt: it.boost?.at || null });
        if (S.status === 'running') setStatus('paused', `boosting: ${it.body?.title || 'job'}`, 'boosting');
        await log(`Handling the boost by hand — ${it.body?.title || ''}`);
        break;
      }
      // Popup "Boosted?": the boost was skipped; run carries on, the job stays marked in the Queue.
      case 'boostSkipped': {
        for (const it of (await inbox()).filter((m) => m.boostPhase === 'handling')) {
          await updateJob(it.seq, { boostPhase: 'skipped', boostNote: 'boost skipped' });
          await log(`Boost skipped — ${it.body?.title || ''}`);
        }
        if (S.status === 'paused') { setStatus('running', 'working the job queue'); startCommandLoop(); }
        break;
      }
      // Queue card "Done": same boost time → boosted (to History); changed → stays with the new time.
      case 'boostHandled': {
        const it = (await inbox()).find((m) => m.seq === msg.seq);
        if (!it) throw new Error('job not in the queue');
        if ((it.boost?.at || null) === (it.handleBoostAt || null)) {
          await updateJob(msg.seq, { boostPhase: null, boostDone: true });
          // Boosted at the top bid read by boost confirm: that many Connects on top of the proposal's.
          const add = it.boostTop || 0;
          await releaseToHistory(it, (h) => ({
            status: 'boosted', boostedAt: new Date().toISOString(), boostedAtExact: true,
            ...(add && h.boostConnects == null ? { proposalConnects: h.connects, boostConnects: add, connects: (h.connects || 0) + add } : {}),
          }));
          await log(`Boosted — moved to History${add ? ` (+${add} boost Connects)` : ''}: ${it.body?.title || ''}`);
        } else {
          await updateJob(msg.seq, { boostPhase: null });
          await log(`Boost moved to ${jstText(it.boost.at)} JST — kept in the Queue: ${it.body?.title || ''}`);
        }
        if (S.status === 'paused' && S.pauseReason === 'boosting') { setStatus('running', 'working the job queue'); startCommandLoop(); }
        break;
      }
      case 'boostDone': {
        const it = (await inbox()).find((m) => m.seq === msg.seq);
        if (!it) throw new Error('job not in the queue');
        await updateJob(msg.seq, { boostDone: true });
        const now = new Date().toISOString();
        await releaseToHistory(it, { status: 'boosted', boostedAt: now, boostedAtExact: true });
        await log(`Boosted — moved to History: ${it.body?.title || ''}`);
        break;
      }
      case 'dropJob': {
        const it = (await inbox()).find((m) => m.seq === msg.seq);
        if (!it) throw new Error('job not in the queue');
        if (it.state === 'applying') throw new Error('this job is being worked on right now — pause or stop first');
        await updateJob(msg.seq, { state: 'dropped', note: 'dropped by hand' });
        await log(`🗑 Dropped by hand: ${it.body?.title || ''}`);
        break;
      }
      case 'loadDb': {
        // A database file from the Settings page replaces everything the extension keeps.
        const d = msg.data;
        if (d?.format !== DB_FORMAT || !d.local || typeof d.local !== 'object') throw new Error('This is not an Up Handler database file.');
        if (active()) setStatus('stopped', '');
        await cutOffLoop();
        regRun++; // the registration loop restarts from the loaded registration
        const local = { ...d.local };
        if (local.state) local.state = { ...local.state, status: 'idle', step: '', pauseReason: '' };
        if (Array.isArray(local.inbox)) local.inbox = local.inbox.map((m) => (m.state === 'applying' ? { ...m, state: 'new' } : m));
        await chrome.storage.local.clear();
        await chrome.storage.local.set(local);
        await chrome.storage.session.set({ logs: d.session?.logs || [] });
        loadState(local.state);
        loadReg(local.reg);
        await save();
        await saveReg();
        await log(`Database loaded — saved ${d.exportedAt || '?'} by v${d.extensionVersion || '?'} · ${(local.inbox || []).length} queue jobs · ${(local.history || []).length} history records`);
        break;
      }
      case 'settings':
        S.apiKey = msg.apiKey || '';
        await save();
        await log(S.apiKey ? 'API key saved — analysis via Anthropic API' : 'API key cleared — analysis via bridge');
        break;
    }
    const items = await inbox();
    const queue = { new: 0, ready: 0, sent: 0, failed: 0, skipped: 0, dropped: 0 };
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

// The linked tab's title follows its page, so the popup shows where it really is.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId !== S.linkedTabId || info.title == null || info.title === S.linkedTitle) return;
  S.linkedTitle = info.title;
  save();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== S.linkedTabId) return;
  S.linkedTabId = null;
  S.linkedTitle = '';
  if (active()) setStatus('stopped', '');
  save();
  log('Linked tab closed', 'error');
});

// A reload or update of the extension starts idle; only a plain worker restart (Chrome
// suspending it) carries on with a run.
chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  if (active()) {
    setStatus('idle', '');
    await log('Extension reloaded — press Run to start working the queue');
  }
});

// Keeps the worker waking up while a run is active.
chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async () => {
  await ready;
  await regReady;
  if (active()) startCommandLoop();
  // Restart registration polling if the worker was killed mid-wait.
  const beat = (await chrome.storage.local.get('regHeartbeat')).regHeartbeat || 0;
  if (['requesting', 'pending', 'waiting_channel', 'ready'].includes(R.state) && Date.now() - beat > 45000) startRegLoop();
});
