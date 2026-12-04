// Screen reading — loaded by background.js. Everything a run learns about a page comes from a
// screenshot of the visible part of the linked tab, read by Claude; clicks go to the screen
// positions it returns. The page's text and markup are never read. Allowed exceptions (user,
// 2026-11-29): the tab's address, typing into the field just clicked, the scroll position, and a
// safety check on the label of a button about to be clicked (Send / Withdraw / Save need confirm).
//
// Scroll memory: where each section was found last time ("job:activity" → 420 px from the top),
// so the next look scrolls straight there and takes one capture instead of paging through.

const VISION_MODEL = 'claude-sonnet-5-5';
// Image sent = the viewport at half its width and height (a quarter of the pixels, about a quarter
// of the image cost), whatever the screen's pixel density or zoom; answer positions are scaled
// back up to viewport pixels before clicking. Kept between these long-edge sizes so small windows
// stay readable and huge ones stay cheap.
const SHOT_SCALE = 0.5;
const SHOT_MIN = 800;
const SHOT_MAX = 1400;

const SCREENS = ['job', 'job_private', 'job_closed', 'apply_form', 'proposal', 'proposal_edit', 'proposals_list', 'profile', 'login', 'human_check', 'loading', 'other'];

// JSON-schema pieces for the answers. A value that isn't visible comes back as null.
const nul = (s, description) => ({ description, anyOf: [s, { type: 'null' }] });
const STR = (d) => nul({ type: 'string' }, d);
const INT = (d) => nul({ type: 'integer' }, d);
const BOOL = (d) => ({ type: 'boolean', description: d });
const ENUM = (values, d) => nul({ type: 'string', enum: values }, d);
const POINT = (d) => nul({ type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer' } }, required: ['x', 'y'], additionalProperties: false }, d);
const LIST = (d, props) => ({ type: 'array', description: d, items: { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false } });

const VISION_RULES = `You read screenshots of the user's own logged-in Upwork tab for a browser extension and answer
in the given JSON schema only. Read only what is visible in the image; never guess. A value that is
not visible is null. Positions (x, y) are the centre of the element in image pixels, origin top-left.
"screen" says which page this is: job (a job post), job_private ("Access denied — This job is
private"), job_closed (red "This job is no longer available."), apply_form ("Submit a proposal"),
proposal (proposal details), proposal_edit (proposal details in edit mode, Save / Cancel at the
bottom), proposals_list ("Proposals and offers"), profile (a freelancer profile), login (log-in page,
or a logged-out header with Log in / Sign up), human_check ("Verify you are human", Cloudflare
"Just a moment...", any captcha), loading (blank or still loading), other.
Never give the position of the floating blue "Apply with Vollna" button (another extension).

`;

let visionPrompt = null;
async function visionSystem() {
  if (visionPrompt == null) visionPrompt = VISION_RULES + (await upworkKnowledge());
  return visionPrompt;
}

// The visible part of the linked tab at SHOT_SCALE of its CSS-pixel size, with the extension's
// pointer hidden. Returns base64 PNG, its size and the scale (image px per viewport px).
async function shot() {
  const tab = await linkedTab();
  if (!tab.active) {
    await chrome.tabs.update(tab.id, { active: true });
    await sleep(300);
  }
  const vp = await inPage(() => {
    const p = document.getElementById('__uh_pointer');
    if (p) p.style.visibility = 'hidden';
    return { w: innerWidth, h: innerHeight };
  });
  await sleep(80);
  let png;
  try {
    // Chrome sometimes fails a capture while the page is changing ("image readback failed"),
    // and allows only a couple of captures a second: try again a few times.
    for (let i = 0; ; i++) {
      try {
        png = await cancellable(chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }));
        break;
      } catch (e) {
        if (e instanceof Stopped || i >= 3) throw e;
        await sleep(900 + i * 600);
      }
    }
  } finally {
    await inPage(() => {
      const p = document.getElementById('__uh_pointer');
      if (p) p.style.visibility = '';
    }).catch(() => {});
  }
  // The capture is in device pixels (2× on a Retina screen); sizing from the CSS viewport makes
  // the scale the same on every device.
  const long = Math.max(vp.w, vp.h);
  const s = Math.min(1, Math.max(SHOT_MIN / long, Math.min(SHOT_MAX / long, SHOT_SCALE)));
  const w = Math.round(vp.w * s);
  const h = Math.round(vp.h * s);
  const bmp = await createImageBitmap(await (await fetch(png)).blob());
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  const buf = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { data: btoa(bin), w, h, scale: s, url: tab.url };
}

// Image pixels → viewport pixels: every {x, y} and every "move" in the answer.
function unscale(v, s) {
  if (s === 1 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.forEach((x) => unscale(x, s)), v;
  if (typeof v.x === 'number' && typeof v.y === 'number') { v.x = Math.round(v.x / s); v.y = Math.round(v.y / s); }
  if (typeof v.move === 'number') v.move = Math.round(v.move / s);
  for (const k of Object.keys(v)) if (v[k] && typeof v[k] === 'object') unscale(v[k], s);
  return v;
}

// Asks about the current screen. `fields`: the JSON-schema properties wanted back; every answer
// also says which screen it is. A login page or human check pauses the run (see screenGate).
async function see(task, fields = {}) {
  await checkpoint();
  const img = await shot();
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['screen', ...Object.keys(fields)],
    properties: { screen: { type: 'string', enum: SCREENS }, ...fields },
  };
  const text = `Screenshot ${img.w}×${img.h} px of ${img.url}\n\n${task}`;
  const ans = unscale(S.apiKey ? await seeWithApi(img, text, schema) : await seeWithBridge(img, text, schema), img.scale);
  if (ans.screen === 'login' || ans.screen === 'human_check') {
    const again = await screenGate(ans.screen === 'login' ? 'login page' : 'human check', img.url);
    if (again) return see(task, fields);
  }
  return ans;
}

async function seeWithApi(img, text, schema) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': S.apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    body: JSON.stringify({
      model: VISION_MODEL,
      max_tokens: 8000,
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema } },
      system: [{ type: 'text', text: await visionSystem(), cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: img.data } },
          { type: 'text', text },
        ],
      }],
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Anthropic API: ${data.error ? data.error.message : res.status}`);
  if (data.stop_reason === 'refusal') throw new Error('screen read declined by the model');
  if (data.stop_reason === 'max_tokens') throw new Error('screen read cut off (max_tokens)');
  const out = data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(out);
}

// No API key: the image goes to the bridge and the Claude Code session answers with the JSON.
async function seeWithBridge(img, text, schema) {
  const id = 'see-' + Date.now();
  const question = `${text}\n\nAnswer with JSON only, matching this schema:\n${JSON.stringify(schema)}`;
  const r = await postBridge('/analyze', { id, question, image: `data:image/png;base64,${img.data}`, url: img.url, context: VISION_RULES });
  if (!r || !r.ok) throw new Error('No API key in Settings and the bridge is not reachable');
  await log(`⏳ waiting for the bridge to read the screen (${id})`);
  while (true) {
    await checkpoint();
    const res = await fetch(`${BRIDGE}/answer?id=${id}`).then((x) => x.json()).catch(() => null);
    if (res && res.ready) return JSON.parse(String(res.answer).match(/\{[\s\S]*\}/)[0]);
    await sleep(1500);
  }
}

// Login page / human check on screen: Telegram alert; while running, pause until a person has
// dealt with it and resumes, then open the page again. Returns true when it should be read again.
async function screenGate(kind, url) {
  await telegram(['🔐 <b>Login / human check</b>', `${esc(kind)} on <a href="${esc(url)}">${esc(url)}</a>`, S.status === 'running' ? 'Paused — sort it out in the linked tab, then Resume.' : '']);
  await log(`🔐 ${kind} on ${url}`, 'error');
  if (S.status !== 'running') return false; // teach mode / idle: alert only
  setStatus('paused', `${kind} — sort it out, then Resume`, 'humanCheck');
  await checkpoint();
  await navigate(url);
  return true;
}

// ---------- scroll memory ----------
// spots: { key: { from: 'top' | 'bottom', y } }. 'top' = scrolled y px from the top; 'bottom' =
// the viewport's top was y px above the end of the page (for parts near the end, whose distance
// from the top changes with the description's length).

async function spotsAll() {
  return (await chrome.storage.local.get('spots')).spots || {};
}

async function spotSave(key, from) {
  const m = await up('HU.metrics');
  const spots = await spotsAll();
  spots[key] = { from, y: from === 'bottom' ? m.height - m.top : m.top, at: new Date().toISOString() };
  await chrome.storage.local.set({ spots });
}

// Scrolls to where `what` was last found (or starts at the top / the end of the page), then
// looks; while it isn't fully in view, scrolls by the amount the model suggests and looks again.
// With `absent` (an optional part), a page that clearly has no such part returns { absent: true },
// and so does not finding it after every look.
async function lookAt(key, what, task, fields = {}, { from = 'top', absent = false, tries = 5, here = false } = {}) {
  // here: no remembered spot → start from where the page is now (e.g. the box after the last one).
  if (key && !(here && !(await spotsAll())[key])) {
    const spot = (await spotsAll())[key];
    await up('HU.scrollTo', spot || { from, y: from === 'bottom' ? (await up('HU.metrics')).view : 0 });
  }
  const extra = {
    inView: BOOL(`true when ${what} is fully visible`),
    move: { type: 'integer', description: `pixels to scroll so that ${what} is fully visible: positive = down, negative = up, 0 when it already is` },
    ...(absent ? { absent: BOOL(`true only when it is clear that the page has no ${what}`) } : {}),
  };
  let dir = from === 'bottom' ? -1 : 1;
  for (let i = 0; i < tries; i++) {
    const a = await see(`${task}\n\nThe part needed: ${what}.`, { ...fields, ...extra });
    if (a.inView) {
      if (key) await spotSave(key, from);
      return a;
    }
    if (absent && a.absent) return a;
    const m = await up('HU.metrics');
    const dy = Math.max(-m.view, Math.min(m.view, a.move || Math.round(m.view * 0.7) * dir));
    const after = await up('HU.scrollExact', dy);
    if (after.top === m.top) dir = -dir; // reached an end
  }
  if (absent) {
    await log(`${what}: not found after ${tries} looks — taken as not on this page`);
    return { absent: true };
  }
  throw new Error(`${what} not found on the screen`);
}

// ---------- acting on screen positions ----------

async function clickAt(pt, what, confirm = false) {
  if (!pt) throw new Error(`${what}: no position on screen`);
  const r = await up('HU.clickAt', { x: pt.x, y: pt.y, confirm });
  if (!r || !r.ok) throw new Error(`${what}: ${(r && r.info) || 'click failed'}`);
  return { ...r, info: `${what} at ${pt.x},${pt.y}` };
}

// Clicks a text box and types (long text goes in like a paste, a few chunks at a time).
async function typeAt(pt, what, text) {
  await clickAt(pt, what);
  await sleep(rand(150, 400));
  const r = await up('HU.type', { text: boldify(text) });
  if (!r || !r.ok) throw new Error(`${what}: ${(r && r.info) || 'typing failed'}`);
  return { info: `${what}: ${String(text).length} chars` };
}

// Money boxes reformat on every keystroke: a click, then the whole value at once.
async function putAt(pt, what, value) {
  await clickAt(pt, what);
  await sleep(rand(150, 400));
  const r = await up('HU.put', { value: String(value) });
  if (!r || !r.ok) throw new Error(`${what}: ${(r && r.info) || 'could not set the value'}`);
  return { info: `${what} = ${value}` };
}

// Opens a dropdown at `pt`, then clicks the option whose text matches. The list can take a
// moment to open (or the click can miss): up to 3 looks, opening it again when it isn't open.
async function chooseAt(pt, what, option) {
  await clickAt(pt, what);
  for (let i = 0; i < 3; i++) {
    await sleep(900 + i * 500);
    const a = await see(`The dropdown under "${what}" was just clicked. Find the option "${option}" (or the closest one in meaning) in its open list.`, {
      listOpen: BOOL('the dropdown\'s list of options is open'),
      option: POINT(`the "${option}" option in the open list`),
      optionText: STR('the text of that option'),
      choices: { type: 'array', items: { type: 'string' }, description: 'the options visible in the open list' },
    });
    if (a.option) {
      await clickAt(a.option, `${what}: ${a.optionText || option}`);
      return { info: `${what} → ${a.optionText || option}` };
    }
    if (!a.listOpen) await clickAt(pt, what);
    else if (i === 2) throw new Error(`${what}: option "${option}" not in the list (${(a.choices || []).join(' | ') || 'none seen'})`);
  }
  throw new Error(`${what}: the list did not open`);
}

// Waits for a page to show the expected screen: right after a click the old page can still be
// showing, and new pages render a moment after loading. Returns the last look either way.
async function seeScreen(want, task, fields, tries = 6) {
  let a;
  for (let i = 0; i < tries; i++) {
    a = await see(task, fields);
    if ([].concat(want).includes(a.screen)) return a;
    await sleep(1500);
  }
  return a;
}

// Upwork text boxes are plain text: **bold** becomes Unicode sans-serif bold letters
// (𝗹𝗶𝗸𝗲 𝘁𝗵𝗶𝘀), which show as bold anywhere. Other characters stay as they are.
function boldify(text) {
  const bold = (ch) => {
    const c = ch.codePointAt(0);
    if (c >= 65 && c <= 90) return String.fromCodePoint(0x1d5d4 + c - 65);
    if (c >= 97 && c <= 122) return String.fromCodePoint(0x1d5ee + c - 97);
    if (c >= 48 && c <= 57) return String.fromCodePoint(0x1d7ec + c - 48);
    return ch;
  };
  return String(text).replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, (_, t) => Array.from(t, bold).join(''));
}

// ---------- job created time ----------
// "Posted 3 hours ago" + the client's local time ("3:48 PM") → when the job was created, in the
// client's time zone and as an absolute moment. Both are read from the same visit, so "now" is
// the moment they describe.

const UNIT = { second: 1e3, minute: 6e4, hour: 36e5, day: 864e5, week: 6048e5, month: 2592e6, year: 31536e6 };

function parseAgo(text) {
  const t = String(text || '').toLowerCase().replace(/^posted\s*/, '').trim();
  if (/just now|moments? ago|few seconds/.test(t)) return { ms: 0, precision: 'minute' };
  if (t === 'yesterday') return { ms: UNIT.day, precision: 'day' };
  let m = t.match(/^last (week|month|year)$/);
  if (m) return { ms: UNIT[m[1]], precision: m[1] };
  m = t.match(/^(\d+|an?|one)\s+(second|minute|hour|day|week|month|year)s?\s+ago$/);
  if (!m) return null;
  const n = /^\d+$/.test(m[1]) ? +m[1] : 1;
  return { ms: n * UNIT[m[2]], precision: m[2] };
}

const pad2 = (n) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A Date shifted by `offsetMin`, read with UTC getters → wall-clock text in that zone.
const wall = (ms, offsetMin) => {
  const d = new Date(ms + offsetMin * 6e4);
  const h = d.getUTCHours();
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${((h + 11) % 12) + 1}:${pad2(d.getUTCMinutes())} ${h < 12 ? 'AM' : 'PM'}`;
};
const zone = (min) => `UTC${min < 0 ? '−' : '+'}${pad2(Math.floor(Math.abs(min) / 60))}:${pad2(Math.abs(min) % 60)}`;

function createdTime(posted, client) {
  const ago = parseAgo(posted);
  if (!ago) return null;
  const now = Date.now();
  const at = now - ago.ms;
  const out = { from: posted, precision: ago.precision, iso: new Date(at).toISOString(), jst: wall(at, 540) + ' JST' };
  const m = client && client.localTime && client.localTime.match(/(\d{1,2}):(\d{2})\s?([AP]M)/i);
  if (m) {
    // Client's UTC offset: their clock minus UTC now, wrapped into −12h…+14h, rounded to 15 min.
    const clientMin = ((+m[1] % 12) + (/p/i.test(m[3]) ? 12 : 0)) * 60 + +m[2];
    const d = new Date(now);
    let off = clientMin - (d.getUTCHours() * 60 + d.getUTCMinutes());
    while (off <= -720) off += 1440;
    while (off > 840) off -= 1440;
    off = Math.round(off / 15) * 15;
    Object.assign(out, {
      clientLocal: wall(at, off),
      clientZone: zone(off),
      clientOffset: off,
      clientPlace: [client.city, client.country].filter(Boolean).join(', '),
      clientTimeSeen: client.localTime,
    });
  }
  return out;
}

// ---------- Upwork pages, read from the screen ----------

// Top of a job post (scrolled to the top first).
async function readJobTop() {
  await up('HU.scrollTo', { y: 0 });
  return seeScreen(['job', 'job_private', 'job_closed'], 'This should be an Upwork job post, scrolled to the top.', {
    title: STR('the job title'),
    posted: STR('the "Posted …" text under the title exactly as shown, e.g. "Posted 3 hours ago", "Posted yesterday"'),
    applyNow: POINT('the green "Apply now" button in the right column; null when there is none'),
    connectsRequired: INT('N in "Send a proposal for: N Connects"'),
    connectsAvailable: INT('N in "Available Connects: N"'),
    jobType: ENUM(['hourly', 'fixed'], 'Hourly or Fixed-price, from the job facts'),
  });
}

async function readClient() {
  return lookAt('job:client', 'the "About the client" box in the right column, from its heading down to "Member since"',
    'Read the About the client box of this job post.', {
      country: STR('the client\'s country line'),
      city: STR('the city shown before the client\'s local time'),
      localTime: STR('the client\'s local time, e.g. "3:48 PM"'),
      totalSpent: STR('the amount before "total spent", e.g. "$12K"; null when not shown'),
      paymentVerified: BOOL('"Payment method verified" is shown'),
    });
}

// Activity on this job: the numbers, then the Proposals details (one click) and, when the drop
// rules need it, the Invites details (another click).
async function readActivity() {
  return lookAt('job:activity', 'the "Activity on this job" box, from its heading down to "Hires"',
    'Read Activity on this job: the number after each of Proposals, Invites, Interviews, Offers and Hires, and the positions of the small down-arrow toggles at the right end of the "Proposals" row and of the "Invites" row.', {
      proposals: STR('the Proposals value, e.g. "20 to 50" or "5"'),
      invites: INT('Invites (N)'),
      interviews: INT('Interviews (N)'),
      offers: INT('Offers (N)'),
      hires: INT('Hires (N)'),
      proposalsToggle: POINT('the down-arrow toggle at the right end of the Proposals row'),
      invitesToggle: POINT('the down-arrow toggle at the right end of the Invites row'),
    });
}

async function readProposalsDetails() {
  return lookAt(null, 'the opened Proposals details under the Proposals row ("unopened", "opened", "shortlisted", "archived" counts)',
    'The Proposals row of Activity on this job has just been opened. Read the counts of unopened, opened, shortlisted and archived proposals, and the position of the down-arrow toggle at the right end of the "Invites" row.', {
      unopened: INT('unopened'),
      opened: INT('opened'),
      shortlisted: INT('shortlisted'),
      archived: INT('archived'),
      invitesToggle: POINT('the down-arrow toggle at the right end of the Invites row'),
    });
}

// The Invites row after Proposals has been opened (it moves down): where its toggle is, and
// whether its details are already open.
async function findInvitesRow() {
  return lookAt(null, 'the "Invites (N)" row of Activity on this job, with its down-arrow toggle',
    'Proposals details are open above it, so the Invites row has moved down. Find the Invites row.', {
      invitesToggle: POINT('the down-arrow toggle at the right end of the Invites row'),
      invitesOpen: BOOL('the Invites details (Sent, Pending, Accepted, Declined) are already shown under it'),
    });
}

async function readInvitesDetails() {
  return lookAt(null, 'the opened Invites details under the Invites row (Sent, Pending, Accepted, Declined)',
    'The Invites row of Activity on this job has just been opened. Read the Sent, Pending, Accepted and Declined counts.', {
      sent: INT('Sent'),
      pending: INT('Pending'),
      accepted: INT('Accepted'),
      declined: INT('Declined'),
    });
}

async function readQualifications() {
  return lookAt('job:qualifications', 'the "Preferred qualifications" section, its heading and every row',
    'Read every row of Preferred qualifications, e.g. "Location: New Jersey, New York, Pennsylvania". A row the user does not meet has a small red circle with "!" right after it; a met row has a green check or no mark. The section, when a job has one, sits in the left column right after "Skills and Expertise" and before the "Client\'s recent history" card; if "Skills and Expertise" is followed directly by something else, the job has no Preferred qualifications (absent).', {
      rows: LIST('every qualification row', { text: { type: 'string' }, unmet: { type: 'boolean', description: 'red "!" after it' } }),
    }, { from: 'bottom', absent: true });
}

async function readHistoryNames() {
  return lookAt('job:history', 'the "Client\'s recent history" card near the end of the page',
    'List the freelancer names shown as underlined links in Client\'s recent history (e.g. "Connor O."), from the top, with the position of each name. Names only, not job titles.', {
      freelancers: LIST('freelancer name links, top to bottom', { name: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' } }),
    }, { from: 'bottom', absent: true });
}

async function readProfile() {
  const a = await seeScreen('profile', 'This should be an Upwork freelancer profile.', {});
  if (a.screen !== 'profile') throw new Error(`not a profile page (${a.screen})`);
  return lookAt('profile:stats', 'the profile header (name, location, badges) and the Total earnings / Total jobs / Total hours numbers',
    'Read this freelancer profile.', {
      name: STR('the freelancer\'s name'),
      place: STR('the location line next to the local time, e.g. "Lahore, Pakistan"'),
      country: STR('the country from that line'),
      risingTalent: BOOL('a "Rising Talent" badge is shown'),
      topRated: BOOL('a "Top Rated", "Top Rated Plus" or "Expert-Vetted" badge is shown'),
      jobSuccess: STR('Job Success score, e.g. "100% Job Success"'),
      totalEarnings: STR('Total earnings, e.g. "$1K+"'),
      totalJobs: INT('Total jobs'),
      own: BOOL('"See public view" / "Profile settings" buttons: the user\'s own profile'),
    });
}

// Top of the apply form: the yellow "do not meet" bar, the Connects, the job type.
async function readApplyTop() {
  await up('HU.scrollTo', { y: 0 });
  return seeScreen('apply_form', 'This should be the Upwork "Submit a proposal" form, scrolled to the top.', {
    unmet: { type: 'array', items: { type: 'string' }, description: 'rows under "does not meet the following criteria:" in a yellow bar at the top ("You do not meet all the client\'s preferred qualifications"), e.g. "Earnings: At Least 10000"; empty when there is no such bar' },
    connectsRequired: INT('N in "This proposal requires N Connects"'),
    connectsAfter: INT('M in "When you submit this proposal, you\'ll have M Connects remaining"'),
    cannotAfford: BOOL('a message that there are not enough Connects, or a Buy Connects prompt in place of the remaining count'),
    jobType: ENUM(['hourly', 'fixed'], 'Hourly or Fixed-price, from Job details'),
    duration: STR('the project length in Job details, e.g. "Less than a month", "1 to 3 months"'),
  });
}

async function readTermsHourly() {
  return lookAt('apply:terms-hourly', 'the Terms section: the "Hourly rate" box and the "How often do you want a rate increase?" dropdown',
    'Read the Terms of this hourly proposal form.', {
      rateBox: POINT('the Hourly rate input box'),
      rateValue: STR('the amount in the Hourly rate box, e.g. "$45.00"'),
      increaseBox: POINT('the dropdown under "How often do you want a rate increase?"'),
      increaseValue: STR('the text shown in that dropdown, e.g. "Never", "Select a frequency"'),
    });
}

async function readTermsFixed() {
  return lookAt('apply:terms-fixed', 'the Terms section: the "By milestone" / "By project" choice and, under By project, the Bid box',
    'Read the Terms of this fixed-price proposal form.', {
      byProject: POINT('the "By project" radio button'),
      byProjectChosen: BOOL('"By project" is selected'),
      bidBox: POINT('the "Bid" input box under "What is the full amount you\'d like to bid for this job?" (shown only when By project is selected)'),
      bidValue: STR('the amount in the Bid box'),
    });
}

async function readDuration() {
  return lookAt('apply:duration', 'the "How long will this project take?" question and its dropdown',
    'Read the duration question of this proposal form.', {
      durationBox: POINT('the dropdown under "How long will this project take?"'),
      durationValue: STR('the text shown in that dropdown, e.g. "Select a duration"'),
    }, { absent: true });
}

// Text box i under "Additional details": 0 = Cover Letter, then one per client question. With the
// question's text (sent by the server) the box is found by its question; questions go down the
// form in order, so the search starts from where the last box was and scrolls on down.
async function readTextBox(i, question = null) {
  const q = question ? String(question).replace(/\s+/g, ' ').slice(0, 120) : null;
  const what = i === 0 ? 'the "Cover Letter" text box under "Additional details"'
    : q ? `the answer text box right under the client's question "${q}"` : `text box number ${i + 1} under "Additional details" (the answer box of the client's question number ${i})`;
  return lookAt(`apply:box${i}`, what,
    'Under "Additional details" the first text box is the Cover Letter, then one text box per client question, in order down the form; long forms need scrolling down to reach the later questions.', {
      box: POINT('the centre of that text box'),
      label: STR('the question or label above that text box'),
      filled: BOOL('that text box already has text in it'),
    }, { absent: true, here: i > 0, tries: i > 0 ? 8 : 5 });
}

async function readBoostSection() {
  return lookAt('apply:boost', 'the "Boost your proposal" section with its bids ("1st place …") or "Bid N Connects or higher"',
    'Read the boost section of this proposal form: the top (1st place) boost bid in Connects; when only "Bid N Connects or higher" is shown, N.', {
      topBid: INT('the 1st place boost bid in Connects'),
    }, { absent: true });
}

async function readSendButton() {
  return lookAt('apply:send', 'the green "Send for N Connects" button at the bottom of the form',
    'Find the button that sends this proposal.', {
      send: POINT('the "Send for N Connects" button'),
      label: STR('its text, e.g. "Send for 16 Connects"'),
    });
}

// Right after "Send for N Connects". Fixed-price jobs get a "3 things you need to know" dialog:
// tick "Yes, I understand." (Continue stays grey until then), then Continue. A red "Please fix the
// errors below" bar means Upwork refused the proposal. Sent = the tab leaves the apply form.
// Returns { sent: true } or { sent: false, error }.
async function confirmSend() {
  const onForm = async () => /\/apply\/?/.test(new URL((await linkedTab()).url).pathname);
  for (let i = 0; i < 8; i++) {
    await sleep(2000);
    if (!(await onForm())) return { sent: true };
    const a = await see('The "Send for N Connects" button of this Upwork proposal form has just been clicked.', {
      dialog: BOOL('a "3 things you need to know" dialog (fixed-price project) is open'),
      understand: POINT('the "Yes, I understand." checkbox in that dialog'),
      understood: BOOL('that checkbox is ticked'),
      continueBtn: POINT('the "Continue" button of that dialog'),
      errorBar: BOOL('a red "Please fix the errors below" bar is shown'),
      errors: { type: 'array', items: { type: 'string' }, description: 'red error messages visible on the form' },
    });
    if (!(await onForm())) return { sent: true };
    if (a.dialog) {
      if (!a.understood) await act('Tick "Yes, I understand."', () => clickAt(a.understand, 'Yes, I understand.'));
      else await act('Click "Continue"', () => clickAt(a.continueBtn, 'Continue', true));
      continue;
    }
    if (a.errorBar || a.errors?.length) return { sent: false, error: a.errors?.length ? a.errors.join('; ') : 'Please fix the errors below' };
  }
  return { sent: false, error: 'still on the proposal form' };
}

// Proposals and offers: every Active and Submitted row, screen by screen and page by page.
// `stop(row)` ends the scan early when it returns true.
async function collectAllProposals(stop = null) {
  const tab = await linkedTab();
  if (!/\/nx\/proposals\/?$/.test(new URL(tab.url).pathname)) await navigate('https://www.upwork.com/nx/proposals/');
  await up('HU.scrollTo', { y: 0 });
  const all = { active: [], submitted: [] };
  const seenKeys = new Set();
  for (let n = 0; n < 60; n++) {
    const a = await see('This should be Upwork "Proposals and offers". List every proposal row visible under "Active proposals" and under "Submitted proposals".', {
      rows: LIST('visible proposal rows', {
        section: { type: 'string', enum: ['active', 'submitted'] },
        title: { type: 'string' },
        date: STR('the date shown on the row, e.g. "Initiated Nov 27, 2026"'),
        badge: STR('"Boosted", "Boost outbid", "Not boosted" or null'),
        viewed: { type: 'boolean', description: '"Viewed by client" is shown on the row' },
        x: { type: 'integer', description: 'centre of the title link' },
        y: { type: 'integer' },
      }),
      listEnd: BOOL('the end of the Submitted proposals list is visible (its pagination, or nothing below it)'),
      nextPage: POINT('the enabled ">" next-page button of Submitted proposals; null on the last page'),
    });
    for (const r of a.rows || []) {
      const key = `${r.section}|${r.title}|${r.date}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const row = { title: r.title, date: r.date, boost: r.badge, viewedByClient: r.viewed, at: { x: r.x, y: r.y } };
      all[r.section].push(row);
      if (stop && stop({ ...row, section: r.section })) return all;
    }
    if (a.listEnd) {
      if (!a.nextPage) return all;
      await clickAt(a.nextPage, 'Next page');
      await sleep(1200);
      continue;
    }
    const m = await up('HU.metrics');
    const after = await up('HU.scrollExact', Math.round(m.view * 0.8));
    if (after.top === m.top) return all;
  }
  return all;
}

// Proposal details → Edit proposal → the top boost bid → Cancel (never Save / Set bid).
async function readEditBoost() {
  const a = await seeScreen('proposal', 'This should be an Upwork proposal details page.', {
    edit: POINT('the "Edit proposal" button'),
  });
  if (!a.edit) throw new Error('Edit proposal button not found');
  await act('Click "Edit proposal"', () => clickAt(a.edit, 'Edit proposal'));
  await sleep(1500);
  // Whatever the read finds, leave edit mode with Cancel afterwards.
  const top = await step('Read the top boost bid', async () => {
    const b = await lookAt('proposal:boost', 'the "Boost your proposal" part with its rank / bid table',
      'This proposal is in edit mode. Read the top (rank 1, 1st place) boost bid in Connects.', {
        topBid: INT('the top boost bid in Connects'),
      }, { absent: true });
    return { top: b.topBid ?? null, info: b.topBid != null ? `top boost ${b.topBid} Connects` : 'no boost bids found' };
  }).catch((e) => ({ top: null, error: e }));
  await act('Click "Cancel" (nothing saved)', async () => {
    const c = await lookAt('proposal:cancel', 'the "Cancel" button next to "Save" at the bottom of the edit form',
      'Find the button that leaves edit mode without saving.', { cancel: POINT('the "Cancel" button') });
    return clickAt(c.cancel, 'Cancel');
  });
  if (top.error) throw top.error;
  if (top.top == null) throw new Error('no boost bids found');
  return top;
}
