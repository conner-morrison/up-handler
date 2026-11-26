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

  // ---------- job post: /jobs/~id ----------

  function job() {
    const L = lines();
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
    const data = d.page === 'job' ? job() : d.page === 'apply' ? apply() : d.page === 'proposals_list' ? proposalsList() : d.page === 'proposal' ? proposal() : { text: document.body.innerText.slice(0, 3000) };
    return { ...d, data };
  }

  window.__UP = { version: 1, boldify, detect, extract, job, apply, proposalsList, proposal, nextPage, goToPage, setField, setFixedMode, chooseOption, fillApply };
})();
