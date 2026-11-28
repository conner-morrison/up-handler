// Upwork page knowledge, injected into the linked tab (isolated world) as window.__UP.
// Learned from the live pages: job post, apply form (fixed / hourly), proposals list,
// proposal details (+ edit mode). Extraction reads the rendered text because Upwork's
// class names are generated; inputs are found by the stable ids/names seen on the pages.
(() => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const lines = () => document.body.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
  const num = (s) => (s == null ? null : Number(String(s).replace(/[^0-9.]/g, '')) || 0);
  const idx = (L, start, from = 0) => L.findIndex((l, k) => k >= from && l.startsWith(start));
  // Lines after the first one starting with `start`, up to the next line starting with any of `ends`.
  const between = (L, start, ends) => {
    const i = idx(L, start);
    if (i < 0) return [];
    let j = L.findIndex((l, k) => k > i && ends.some((e) => l.startsWith(e)));
    return L.slice(i + 1, j < 0 ? L.length : j);
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  };
  const buttons = () => [...document.querySelectorAll('button, [role=button]')].filter(visible);
  const byText = (re) => buttons().find((b) => re.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
  const val = (sel) => document.querySelector(sel)?.value ?? null;
  // Human-like interaction from human.js (injected first); falls back to plain DOM calls.
  const HU = () => window.__HU;
  const tap = async (el) => (HU() ? HU().press(el) : el.click());
  const pathJobId = () => (location.pathname.match(/~[0-9a-z]+/i) || [null])[0];

  // ---------- page type ----------

  function detect() {
    const p = location.pathname;
    let page = 'other';
    if (/^\/nx\/proposals\/job\/~[^/]+\/apply/.test(p)) page = 'apply';
    else if (/^\/nx\/proposals\/?$/.test(p)) page = 'proposals_list';
    else if (/^\/nx\/proposals\/\d+/.test(p)) page = 'proposal';
    else if (/\/jobs\/(.*_)?~0/.test(p)) page = 'job';
    else if (/^\/freelancers\//.test(p)) page = 'profile';

    let jobType = null;
    if (page === 'apply') {
      jobType = document.querySelector('input[name="milestoneMode"]') ? 'fixed' : document.querySelector('#step-rate') ? 'hourly' : null;
    } else if (page === 'job') {
      jobType = job().jobType; // from the facts row; "Fixed-price" may appear elsewhere (client history)
    } else if (page === 'proposal') {
      const t = document.body.innerText;
      jobType = /Fixed-price/.test(t) ? 'fixed' : /\bHourly\b/.test(t) ? 'hourly' : null;
    }
    const editMode = page === 'proposal' && !!byText(/^Save$/) && !!byText(/^Cancel$/);
    return { page, jobType, editMode, url: location.href, jobId: pathJobId() };
  }

  // ---------- shared widgets (job page + proposal page) ----------

  function client(L) {
    const s = between(L, 'About the client', ['Activity on this job']);
    if (!s.length) return null;
    const c = { paymentVerified: s.some((l) => /Payment method verified/.test(l)) };
    for (const l of s) {
      let m;
      if ((m = l.match(/^([\d.]+) of ([\d,]+) reviews?/))) { c.rating = +m[1]; c.reviews = num(m[2]); }
      else if ((m = l.match(/^([\d,]+) jobs? posted/))) c.jobsPosted = num(m[1]);
      else if ((m = l.match(/^(\d+)% hire rate(?:, (\d+) open jobs?)?/))) { c.hireRate = +m[1]; c.openJobs = m[2] ? +m[2] : 0; }
      else if ((m = l.match(/^(\$[\d.,]+[KM]?) total spent/))) c.totalSpent = m[1];
      else if ((m = l.match(/^([\d,]+) hires?, (\d+) active/))) { c.hires = num(m[1]); c.activeHires = +m[2]; }
      else if ((m = l.match(/^\$([\d.,]+) \/hr avg hourly rate paid/))) c.avgHourlyRate = num(m[1]);
      else if ((m = l.match(/^([\d,]+) hours?$/))) c.hoursBilled = num(m[1]);
      else if ((m = l.match(/^Member since (.+)/))) c.memberSince = m[1];
      else if (/company|Individual client/i.test(l)) c.size = l;
    }
    const t = s.findIndex((l) => /\d{1,2}:\d{2}\s?[AP]M$/.test(l));
    if (t > 0) {
      const m = s[t].match(/^(.*?)\s*(\d{1,2}:\d{2}\s?[AP]M)$/);
      Object.assign(c, { country: s[t - 1], city: m[1] || null, localTime: m[2] });
    }
    return c;
  }

  function activity(L) {
    const s = between(L, 'Activity on this job', ['Job link', "Client's recent history", 'Footer navigation']);
    if (!s.length) return null;
    const v = (label) => {
      const i = s.findIndex((l) => l.startsWith(label));
      if (i < 0) return null;
      return s[i].slice(label.length).trim() || s[i + 1];
    };
    const a = { bidRange: { median: v('Median:'), low: v('Low:'), mid: v('Mid:'), high: v('High:') } };
    for (const k of ['Proposals', 'Invites', 'Interviews', 'Offers', 'Hires']) {
      const x = v(k);
      a[k.toLowerCase()] = x == null ? null : /^\(?\d+\)?$/.test(x) ? num(x) : x;
    }
    for (const k of ['unopened', 'opened', 'shortlisted', 'archived']) {
      const i = s.indexOf(k);
      if (i > 0) (a.proposalBreakdown ||= {})[k] = num(s[i - 1]);
    }
    a.lastViewedByClient = v('Last viewed by client:');
    return a;
  }

  // ---------- job created time ----------
  // "Posted 3 hours ago" + the client's local time ("Southampton 9:23 PM") → when the job was
  // created, in the client's time zone and as an absolute moment. Both texts are read together,
  // right after the page loads, so "now" is the moment they describe.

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

  const pad = (n) => String(n).padStart(2, '0');
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // A Date shifted by `offsetMin`, read with UTC getters → wall-clock text in that zone.
  const wall = (ms, offsetMin) => {
    const d = new Date(ms + offsetMin * 6e4);
    const h = d.getUTCHours();
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} ${((h + 11) % 12) + 1}:${pad(d.getUTCMinutes())} ${h < 12 ? 'AM' : 'PM'}`;
  };
  const zone = (min) => `UTC${min < 0 ? '−' : '+'}${pad(Math.floor(Math.abs(min) / 60))}:${pad(Math.abs(min) % 60)}`;

  function createdTime(posted, client) {
    const ago = parseAgo(posted);
    if (!ago) return null;
    const now = Date.now();
    const at = now - ago.ms;
    const out = { from: posted, precision: ago.precision, iso: new Date(at).toISOString(), jst: wall(at, 540) + ' JST' };
    const m = client && client.localTime && client.localTime.match(/^(\d{1,2}):(\d{2})\s?([AP]M)$/i);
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

  // ---------- job post: /jobs/~id ----------

  // Jobs that can't be applied to: 'private' = "Access denied" page in place of the job (invite
  // only); 'closed' = red banner "This job is no longer available." over the post (no Apply now).
  function jobUnavailable(L) {
    if (L.some((l) => /^This job is private\./i.test(l))) return 'private';
    if (L.some((l) => /^This job is no longer available\.?$/i.test(l))) return 'closed';
    return null;
  }

  // "Preferred qualifications": one row per qualification; a red "!" (text-danger, title
  // "You do not meet this qualification") marks one the user's profile doesn't meet.
  function qualifications() {
    const items = [...document.querySelectorAll('ul.qualification-items > li')].filter(visible).map((li) => {
      const bad = li.querySelector('.text-danger, [title^="You do not meet"]');
      return {
        kind: li.dataset.cy || null,
        label: (li.querySelector('strong')?.textContent || '').trim().replace(/:$/, ''),
        value: [...li.querySelectorAll(':scope > span:not(.icons)')].map((e) => e.textContent.trim()).join(' '),
        met: !bad,
        note: bad?.getAttribute('title') || null,
      };
    });
    return { ok: true, items, unmet: items.filter((q) => !q.met) };
  }

  function job() {
    const L = lines();
    const unavailable = jobUnavailable(L);
    if (unavailable === 'private') return { jobId: pathJobId(), url: location.href, unavailable, note: L.find((l) => /^This job is/i.test(l)), canApply: false, activity: null, created: null };
    const p = idx(L, 'Posted ');
    const out = { jobId: pathJobId(), url: location.href, title: p > 0 ? L[p - 1] : document.title, posted: p >= 0 ? L[p] : null, location: p >= 0 ? L[p + 1] : null };
    // Facts block starts one line before the first "Hourly" / "Fixed-price" label after the description.
    let f = L.findIndex((l, k) => k > p + 2 && (L[k + 1] === 'Hourly' || L[k + 1] === 'Fixed-price'));
    const descEnd = f > 0 ? f : idx(L, 'Project Type:');
    out.description = L.slice(p + 2, descEnd > 0 ? descEnd : undefined).join('\n');
    const factsEnd = L.findIndex((l, k) => k > f && /^(Project Type:|Skills and Expertise|Mandatory skills|Activity on this job)/.test(l));
    const facts = f > 0 ? L.slice(f, factsEnd > 0 ? factsEnd : f + 12) : [];
    out.jobType = facts.includes('Fixed-price') ? 'fixed' : facts.includes('Hourly') ? 'hourly' : null;
    const factsText = facts.join(' ');
    out.rate = (factsText.match(/\$[\d,.]+(?:\s*-\s*\$[\d,.]+)?/) || [null])[0];
    out.hours = facts.find((l) => /hrs\/week|Hours to be determined/i.test(l)) || null;
    const d = facts.indexOf('Duration');
    out.duration = d > 0 ? facts[d - 1] : null;
    out.experience = facts.find((l) => /^(Entry level|Intermediate|Expert)$/.test(l)) || null;
    const pt = L.find((l) => l.startsWith('Project Type:'));
    out.projectType = pt ? pt.replace('Project Type:', '').trim() : null;
    out.skills = between(L, 'Skills and Expertise', ['Skills that match your profile', 'Preferred qualifications', 'Activity on this job', 'Apply now', 'Save job']);
    const s = L.find((l) => /^Send a proposal for:/.test(l));
    out.connectsRequired = s ? num(s) : null;
    const a = L.find((l) => /^Available Connects:/.test(l));
    out.connectsAvailable = a ? num(a) : null;
    out.canApply = !!byText(/^Apply now$/);
    // Clients often put their own screening questions inside the description.
    const D = out.description.split('\n');
    const q = D.findIndex((l) => /screening questions?/i.test(l));
    out.questionsInDescription = q < 0 ? [] : D.slice(q + 1).filter((l) => /^\d+[.)]\s/.test(l)).map((l) => l.replace(/^\d+[.)]\s*/, ''));
    out.client = client(L);
    out.activity = activity(L);
    out.created = createdTime(out.posted, out.client);
    // A closed job still shows its post (so the created time is still read).
    if (unavailable) Object.assign(out, { unavailable, note: L.find((l) => /^This job is/i.test(l)), canApply: false });
    return out;
  }

  // ---------- apply form: /nx/proposals/job/~id/apply/ ----------

  function textareaLabel(ta) {
    const lab = ta.id && document.querySelector(`label[for="${CSS.escape(ta.id)}"]`);
    if (lab) return lab.innerText.trim();
    let el = ta;
    for (let i = 0; i < 6 && el.parentElement; i++) {
      el = el.parentElement;
      const t = el.innerText.replace(ta.value, '').trim();
      if (t) return t.split('\n')[0].trim();
    }
    return '';
  }

  function boost(L) {
    const s = between(L, 'Boost your proposal', ['Your bid']);
    const bids = [];
    s.forEach((l, k) => {
      const m = l.match(/^(\d+)(?:st|nd|rd|th) place$/);
      if (!m) return;
      // "51 Connects" and "1 hour ago" may share a line or come as two.
      const c = (s[k + 1] || '').match(/^([\d,]+)\s*Connects\s*(.*)$/);
      if (c) bids.push({ rank: +m[1], connects: num(c[1]), when: c[2] || (/place$/.test(s[k + 2] || '') ? null : s[k + 2]) });
    });
    const first = (L.find((l) => /^Bid \d+ Connects or higher/.test(l)) || '').match(/^Bid (\d+)/);
    const bal = (L.find((l) => /^Remaining balance:/.test(l)) || '').match(/(\d[\d,]*)/);
    return { topBids: bids, firstPlaceBid: first ? +first[1] : null, bidInput: val('input[type=number]'), balance: bal ? num(bal[1]) : null };
  }

  // Edit mode of /nx/proposals/<id>: the boost card's Rank/Bid table → top bid in Connects.
  function editBoost() {
    const L = lines();
    const s = between(L, 'Boost your proposal', ['Summary', 'Cover letter']);
    const b = boost(['Boost your proposal', ...s]);
    const bids = b.topBids.length ? b.topBids : [];
    // Fallback for a plain table: "N Connects" cells.
    if (!bids.length) s.forEach((l) => { const m = l.match(/^([\d,]+)\s*Connects\b/); if (m) bids.push({ connects: num(m[1]) }); });
    const top = bids.find((x) => x.rank === 1)?.connects ?? (bids.length ? Math.max(...bids.map((x) => x.connects)) : b.firstPlaceBid);
    return { ok: top != null, editMode: detect().editMode, top, bids, firstPlaceBid: b.firstPlaceBid, info: top != null ? `top boost ${top} Connects` : 'no boost bids found' };
  }

  function apply() {
    const L = lines();
    const t = document.body.innerText;
    const d = detect();
    const jd = idx(L, 'Job details');
    const tas = [...document.querySelectorAll('textarea')].filter(visible);
    const out = {
      jobId: d.jobId,
      jobType: d.jobType,
      title: jd >= 0 ? L[jd + 1] : null,
      connectsRequired: num((t.match(/requires\s+(\d+)\s+Connects/) || [])[1]),
      connectsAfter: num((t.match(/you'll have\s+(\d+)\s+Connects remaining/i) || [])[1]),
      hasDurationQuestion: t.includes('How long will this project take?'),
      duration: durationValue(),
      textareas: tas.map((ta, i) => ({ index: i, label: i === 0 ? 'Cover Letter' : textareaLabel(ta), filled: ta.value.length })),
      boost: boost(L),
      sendButton: (byText(/^Send for \d+ Connects$/) || {}).innerText || null,
      rateIncrease: dropdownValue('How often do you want a rate increase?'),
      connectsWarning: (t.match(/[^\n]*(not enough Connects|don.t have enough Connects|Buy Connects|purchase (more )?Connects)[^\n]*/i) || [null])[0],
    };
    if (d.jobType === 'fixed') {
      const m = document.querySelector('input[name="milestoneMode"]:checked');
      out.fixedMode = m ? (m.value === 'default' ? 'project' : 'milestone') : null;
      out.bid = val('#charged-amount-id');
      out.receive = val('#earned-amount-id');
      out.milestone1 = { description: val('input[aria-label="Description 1"]'), amount: val('#milestone-amount-1') };
    } else if (d.jobType === 'hourly') {
      out.hourlyRate = val('#step-rate');
      out.fee = val('#fee-rate');
      out.receive = val('#receive-step-rate');
    }
    return out;
  }

  // ---------- proposals list: /nx/proposals/ ----------

  function proposalRows(sec, dateWord) {
    const out = [];
    let cur = null;
    for (const l of sec) {
      if (l.startsWith(dateWord + ' ')) { cur = { date: l.slice(dateWord.length + 1) }; out.push(cur); continue; }
      if (!cur) continue;
      if (!cur.ago) { cur.ago = l; continue; }
      if (/^(Boosted|Boost outbid|Not boosted)/.test(l)) { cur.boost = l.replace(/\s*Learn more$/, ''); continue; }
      if (l === 'Viewed by client') { cur.viewedByClient = true; continue; }
      if (/Profile$/.test(l)) { cur.profile = l; continue; }
      if (!cur.title) cur.title = l;
    }
    const links = [...document.querySelectorAll('a[href*="/proposals/"]')];
    for (const r of out) {
      const a = links.find((x) => x.innerText.trim() === r.title);
      if (a) { r.url = a.href; r.proposalId = (a.href.match(/proposals\/(\d+)/) || [])[1] || null; }
    }
    return out;
  }

  function proposalsList() {
    const L = lines();
    const count = (h) => num((L.find((l) => l.startsWith(h)) || '').replace(h, ''));
    const pg = document.body.innerText.match(/Current page (\d+) of (\d+)/);
    return {
      offers: count('Offers'),
      invites: count('Invites from clients'),
      activeCount: count('Active proposals'),
      submittedCount: count('Submitted proposals'),
      active: proposalRows(between(L, 'Active proposals', ['Submitted proposals', 'Search for jobs']), 'Received'),
      submitted: proposalRows(between(L, 'Submitted proposals', ['Pagination', 'Search for jobs']), 'Initiated'),
      page: pg ? { current: +pg[1], total: +pg[2] } : { current: 1, total: 1 },
    };
  }

  function paginationButtons() {
    const q = (t) => document.querySelector(`button[data-test="${t}"]`);
    return { prev: q('prev-page'), next: q('next-page') };
  }

  async function nextPage() {
    const before = proposalsList().page;
    if (before.current >= before.total) return { ok: false, info: 'already on last page' };
    const pb = paginationButtons();
    if (!pb || !pb.next || pb.next.disabled) return { ok: false, info: 'next button not found' };
    await tap(pb.next);
    for (let i = 0; i < 30; i++) {
      await sleep(300);
      if (proposalsList().page.current !== before.current) return { ok: true, info: `page ${before.current + 1} of ${before.total}` };
    }
    return { ok: false, info: 'page did not change' };
  }

  async function goToPage(n) {
    for (let guard = 0; guard < 20; guard++) {
      const pg = proposalsList().page;
      if (pg.current === n) return { ok: true, info: `page ${n} of ${pg.total}` };
      const direct = document.querySelector(`button[data-test="pagination-item"][data-ev-page_index="${n}"]`);
      if (direct) await tap(direct);
      else if (pg.current < n) { const r = await nextPage(); if (!r.ok) return r; continue; }
      else { const pb = paginationButtons(); if (pb?.prev) await tap(pb.prev); }
      await sleep(900);
    }
    return { ok: false, info: `could not reach page ${n}` };
  }

  // ---------- single proposal: /nx/proposals/<id> ----------

  function proposal() {
    const L = lines();
    const d = detect();
    const jd = idx(L, 'Job details');
    const out = {
      proposalId: (location.pathname.match(/proposals\/(\d+)/) || [])[1],
      jobType: d.jobType,
      editMode: d.editMode,
      title: jd >= 0 ? L[jd + 1] : null,
      status: L.find((l) => /^Your proposal /.test(l)) || null,
      editingNote: L.find((l) => /^Some editing is closed/.test(l)) || null,
    };
    const terms = between(L, d.editMode ? 'Edit bid' : 'Your proposed terms', ['Boost your proposal']);
    const pick = (label) => { const i = terms.findIndex((l) => l.startsWith(label)); return i < 0 ? null : terms.slice(i, i + 4).find((l) => /\$[\d.,]+|^None$/.test(l)) || null; };
    out.terms = d.editMode
      ? { hourlyRate: val('#step-rate'), receive: val('#receive-step-rate'), fee: val('#fee-rate'), bid: val('#charged-amount-id') }
      : { hourlyRate: pick('Hourly rate'), bid: pick('Bid') || pick('Total price'), receive: pick("You'll receive") || pick('You’ll receive'), rateIncrease: pick('Rate increase') };
    const b = between(L, 'Boost your proposal', ['Cover letter']);
    out.boostNote = b.find((l) => /^(You haven.t bid|You bid|Your bid|Your boost)/.test(l)) || null;
    out.coverLetter = between(L, 'Cover letter', ['Your proposal ', 'Edit proposal', 'Save', 'About the client']).join('\n');
    out.client = client(L);
    out.activity = activity(L);
    return out;
  }

  // ---------- actions ----------

  // Sets a React-controlled input/textarea and lets the page format it on blur.
  async function setField(sel, value) {
    const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
    if (!el) return { ok: false, info: `field not found: ${sel}` };
    const info = `${typeof sel === 'string' ? sel : el.tagName.toLowerCase()} = ${String(value).slice(0, 40)}${String(value).length > 40 ? '…' : ''}`;
    // Text boxes are typed; Upwork's money inputs reformat on every keystroke, so they get
    // a human click and then the whole value at once.
    if (HU() && HU().on && el.tagName === 'TEXTAREA') {
      await HU().typeText(el, String(value), true);
      return { ok: true, info };
    }
    if (HU() && HU().on) {
      await HU().press(el);
      await HU().sleep(HU().rand(150, 400));
    }
    el.scrollIntoView({ block: 'center' });
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(value));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    return { ok: true, info };
  }

  async function setFixedMode(mode) {
    const r = document.querySelector(`input[name="milestoneMode"][value="${mode === 'milestone' ? 'milestone' : 'default'}"]`);
    if (!r) return { ok: false, info: 'not a fixed-price form' };
    await tap(r.closest('label') || r);
    if (!r.checked) r.click();
    return { ok: r.checked, info: `payment mode: ${mode === 'milestone' ? 'by milestone' : 'by project'}` };
  }

  const durationValue = () => dropdownValue('How long will this project take?');

  // Text shown in the dropdown under a question ("Select a …" when nothing is chosen).
  function dropdownValue(question) {
    const q = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent.trim() === question);
    if (!q) return null;
    let box = q.parentElement;
    for (let i = 0; i < 4 && box && !box.innerText.replace(q.textContent, '').trim(); i++) box = box.parentElement;
    return box ? box.innerText.replace(q.textContent, '').trim().split('\n')[0] : null;
  }

  // Custom dropdowns ("Select a duration", "Select a frequency", ...): find the trigger under
  // the question text, open it, then click the matching option. Without `option`, lists them.
  async function chooseOption(question, option) {
    const q = [...document.querySelectorAll('*')].find((e) => e.childElementCount === 0 && e.textContent.trim().toLowerCase() === question.trim().toLowerCase());
    if (!q) return { ok: false, info: `question not found: ${question}` };
    let box = q.parentElement;
    let trigger = null;
    for (let i = 0; i < 5 && box && !trigger; i++, box = box.parentElement) {
      trigger = box.querySelector('[role=combobox], [aria-haspopup], button, [tabindex="0"]');
    }
    if (!trigger) return { ok: false, info: 'dropdown not found' };
    // Only this dropdown's options: the list it controls, else whatever appeared on opening it.
    const optionSel = '[role=option], [role=listbox] li, ul[role=menu] li';
    const before = new Set([...document.querySelectorAll(optionSel)].filter(visible));
    await tap(trigger);
    await sleep(500);
    const owned = document.getElementById(trigger.getAttribute('aria-controls') || trigger.getAttribute('aria-owns') || '');
    let opts = owned ? [...owned.querySelectorAll(optionSel)].filter(visible) : [];
    if (!opts.length) opts = [...document.querySelectorAll(optionSel)].filter((o) => visible(o) && !before.has(o));
    if (!opts.length) opts = [...document.querySelectorAll(optionSel)].filter(visible);
    const names = opts.map((o) => o.innerText.trim()).filter(Boolean);
    if (!option) {
      await tap(trigger); // close it again
      return { ok: true, info: 'options: ' + names.join(' | '), options: names };
    }
    const want = option.trim().toLowerCase();
    const hit = opts.find((o) => o.innerText.trim().toLowerCase() === want) || opts.find((o) => o.innerText.trim().toLowerCase().includes(want));
    if (!hit) return { ok: false, info: `option "${option}" not in: ${names.join(' | ')}` };
    await tap(hit);
    await sleep(300);
    return { ok: true, info: `${question} → ${hit.innerText.trim()}` };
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

  // One text box of the apply form: 0 = cover letter, 1… = screening questions in order.
  async function fillTextarea(i, text) {
    const tas = [...document.querySelectorAll('textarea')].filter(visible);
    if (!tas[i]) return { ok: false, info: `text box ${i} not found (${tas.length} on the form)` };
    const r = await setField(tas[i], boldify(text));
    return { ...r, info: `${i === 0 ? 'cover letter' : 'answer ' + i}: ${String(text).length} chars` };
  }

  // Fills the apply form for the detected job type. Never submits.
  async function fillApply(p) {
    const d = detect();
    if (d.page !== 'apply') return { ok: false, info: 'not on an apply form' };
    const done = [];
    const step = (r) => { done.push(r.info); if (!r.ok) throw new Error(r.info); };
    try {
      if (d.jobType === 'fixed') {
        step(await setFixedMode(p.fixedMode || 'project'));
        await sleep(600);
        if (p.bid != null) step(await setField('#charged-amount-id', p.bid));
        if (p.duration) step(await chooseOption('How long will this project take?', p.duration));
      } else if (d.jobType === 'hourly') {
        if (p.hourlyRate != null) step(await setField('#step-rate', p.hourlyRate));
        if (p.rateIncrease) step(await chooseOption('How often do you want a rate increase?', p.rateIncrease));
      }
      const tas = [...document.querySelectorAll('textarea')].filter(visible);
      const pause = () => (HU() ? HU().sleep(HU().on ? HU().rand(600, 2200) : 0) : null);
      if (p.coverLetter) { await pause(); step(await setField(tas[0], boldify(p.coverLetter))); }
      for (const [i, a] of (p.answers || []).entries()) {
        if (a && tas[i + 1]) { await pause(); step(await setField(tas[i + 1], boldify(a))); }
      }
      await sleep(300);
      return { ok: true, info: done.join('; '), form: apply() };
    } catch (e) {
      return { ok: false, info: done.join('; ') + ' — ' + e.message };
    }
  }

  async function extract() {
    const d = detect();
    // Activity, boost status etc. render after the rest: wait until the text stops changing.
    if (d.page === 'job' || d.page === 'proposal') {
      let last = -1;
      for (let i = 0, still = 0; i < 24 && still < 3; i++) {
        const n = document.body.innerText.length;
        still = n === last && lines().some((l) => l.startsWith('Activity on this job')) ? still + 1 : 0;
        last = n;
        await sleep(250);
      }
    }
    const data = d.page === 'job' ? { ...job(), qualifications: qualifications(), freelancers: historyFreelancers(), screen: await screenJob() } : d.page === 'profile' ? profile() : d.page === 'apply' ? apply() : d.page === 'proposals_list' ? proposalsList() : d.page === 'proposal' ? proposal() : { text: document.body.innerText.slice(0, 3000) };
    return { ...d, data };
  }

  // Opens the collapsed rows of "Activity on this job" (Proposals, Invites, …) and returns the
  // text lines of each row, keyed by the toggle's data-ev-label.
  async function activityDetails(names = ['proposals', 'invites']) {
    const out = {};
    for (const name of names) {
      const btn = document.querySelector(`button[data-test="proposals-insights-v2-job-activity-section-toggle"][data-ev-label="${name}"]`);
      if (!btn) continue;
      const sec = btn.closest('[data-test="proposals-insights-v2-job-activity-section"]');
      const rows = () => sec.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
      if (rows().length <= 2) {
        await tap(btn);
        for (let i = 0; i < 20 && rows().length <= 2; i++) await sleep(150);
      }
      out[name] = rows();
    }
    return out;
  }

  // Drop rules from "Activity on this job" (user's rules):
  //   shortlisted > 0                                   → drop
  //   interviews > 0 and invites = 0                     → drop
  //   interviews > 0 and interviews > accepted invites   → drop
  // Opens the Proposals row (for shortlisted) and, only when needed, the Invites row.
  async function screenJob() {
    const a = activity(lines()) || {};
    const n = { proposals: a.proposals, interviews: a.interviews ?? 0, invites: a.invites ?? 0 };
    const reasons = [];
    const rows = await activityDetails(['proposals']);
    const pr = rows.proposals || [];
    for (const k of ['unopened', 'opened', 'shortlisted', 'archived']) {
      const i = pr.indexOf(k);
      if (i > 0) n[k] = num(pr[i - 1]);
    }
    if (n.shortlisted == null) return { ok: false, info: 'could not read the shortlisted number', numbers: n };
    if (n.shortlisted > 0) reasons.push(`${n.shortlisted} shortlisted`);
    if (n.interviews > 0) {
      if (!n.invites) {
        reasons.push(`${n.interviews} interview(s) with no invites`);
      } else {
        const inv = (await activityDetails(['invites'])).invites || [];
        for (const l of inv) {
          const m = l.match(/^(Sent|Pending|Accepted|Declined):\s*(\d+)/i);
          if (m) n['invites' + m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()] = +m[2];
        }
        if (n.invitesAccepted == null) return { ok: false, info: 'could not read accepted invites', numbers: n };
        if (n.interviews > n.invitesAccepted) reasons.push(`${n.interviews} interviews > ${n.invitesAccepted} accepted invites`);
      }
    }
    return { ok: true, drop: reasons.length > 0, reasons, numbers: n, info: reasons.length ? 'drop: ' + reasons.join('; ') : 'keep' };
  }

  // ---------- freelancer profiles ("boost or no") ----------

  // "$1.2K" / "$350" / "$2M" → dollars.
  function money(t) {
    const m = String(t || '').match(/\$([\d.,]+)\s*([KM])?/i);
    if (!m) return null;
    return Math.round(parseFloat(m[1].replace(/,/g, '')) * ({ K: 1e3, M: 1e6 }[(m[2] || '').toUpperCase()] || 1));
  }

  // Freelancer name links in the job page's "Client's recent history" (same tab on click).
  function historyFreelancers() {
    const seen = new Set();
    const out = [];
    for (const a of document.querySelectorAll('a[href*="/freelancers/"]')) {
      if (!visible(a)) continue;
      const href = a.href.split('?')[0];
      const name = (a.innerText || '').trim();
      if (!name || seen.has(href)) continue;
      seen.add(href);
      out.push({ name, href });
    }
    return out;
  }

  const NEW_JOBS_MAX = 5;

  // /freelancers/~<id>/ — header and stats. new = Rising Talent badge or ≤ 5 total jobs.
  function profile() {
    const L = lines();
    const te = L.indexOf('Total earnings');
    if (!/^\/freelancers\//.test(location.pathname) || te < 0) return { ok: false, info: 'not a loaded profile page' };
    const stat = (label) => { const i = L.indexOf(label); return i > 0 ? L[i - 1] : null; };
    const head = L.slice(0, te);
    const lt = head.findIndex((l) => /local time$/i.test(l));
    let place = null;
    for (let k = lt - 1; k >= 0 && k >= lt - 3; k--) if (L[k] && L[k] !== '–' && L[k] !== '-') { place = L[k]; break; }
    const country = place ? place.split(',').pop().trim() : null;
    const badges = ['Rising Talent', 'Top Rated Plus', 'Top Rated', 'Expert-Vetted'].filter((b) => head.includes(b));
    const jss = (head.find((l) => /^\d+% Job Success$/.test(l)) || null);
    const totalJobs = num(stat('Total jobs'));
    const st = head.findIndex((l) => /^Status:/.test(l));
    const name = st >= 0 ? head[st + 1] : ((head.find((l) => / \| Upwork$/.test(l)) || '').split(' - ')[0] || null);
    const out = {
      ok: true, url: location.href.split('?')[0], name,
      place, country, badges, jobSuccess: jss,
      totalEarnings: stat('Total earnings'), earnings: money(stat('Total earnings')), totalJobs, totalHours: num(stat('Total hours')),
      own: head.includes('Profile settings') || head.includes('See public view'),
    };
    out.isNew = badges.includes('Rising Talent') || (totalJobs != null && totalJobs <= NEW_JOBS_MAX);
    out.info = `${out.name} · ${country || '?'} · ${totalJobs ?? '?'} jobs · ${out.totalEarnings || '?'}${badges.length ? ' · ' + badges.join(', ') : ''} → ${out.isNew ? 'new' : 'not new'}`;
    return out;
  }

  window.__UP = { version: 1, qualifications, editBoost, money, historyFreelancers, profile, boldify, activityDetails, screenJob, fillTextarea, detect, extract, job, apply, proposalsList, proposal, nextPage, goToPage, setField, setFixedMode, chooseOption, fillApply };
})();
