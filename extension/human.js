// Human-like pointer, clicks, scrolling and typing; injected with upwork-page.js as window.__HU.
// With HU.on false every action happens instantly (same results, no animation).
(() => {
  const prev = window.__HU || {};
  const HU = (window.__HU = { on: prev.on ?? true, speed: prev.speed ?? 1, pos: prev.pos || null, hover: null, shakeUntil: 0, shakeAmp: 0 });

  const rand = (a, b) => a + Math.random() * (b - a);
  const chance = (p) => Math.random() < p;
  const pick = (...xs) => xs[Math.floor(Math.random() * xs.length)];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms * HU.speed));
  // Chrome stops animation frames in a hidden tab; a timer keeps every move finishing anyway.
  const frame = () => new Promise((r) => {
    const t = setTimeout(r, 50);
    requestAnimationFrame(() => { clearTimeout(t); r(); });
  });
  const TAU = Math.PI * 2;

  // ---------- pointer ----------

  // Hand tremor: a smooth wobble made of a few sine waves with random frequencies and phases.
  // It is only played now and then, briefly (see shake()); otherwise the pointer is steady.
  function makeTremor() {
    const waves = Array.from({ length: 3 }, () => {
      const f = rand(1.5, 11) / 1000;
      return { fx: f, fy: f * rand(0.8, 1.25), px: rand(0, TAU), py: rand(0, TAU), a: rand(0.3, 1.1) };
    });
    const amp = rand(0.9, 2.0);
    return (t) => {
      let x = 0, y = 0;
      for (const w of waves) {
        x += w.a * Math.sin(t * w.fx * TAU + w.px);
        y += w.a * Math.sin(t * w.fy * TAU + w.py);
      }
      return { x: x * amp, y: y * amp };
    };
  }

  function pointer() {
    let p = document.getElementById('__uh_pointer');
    if (!p) {
      p = document.createElement('div');
      p.id = '__uh_pointer';
      p.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24"><path d="M4 2l16 10-7 1.5L9.5 21z" fill="#ffc107" stroke="#111" stroke-width="1.5" stroke-linejoin="round"/></svg>';
      Object.assign(p.style, { position: 'fixed', zIndex: 2147483647, pointerEvents: 'none', left: '0', top: '0', filter: 'drop-shadow(0 1px 2px #0006)' });
      document.documentElement.appendChild(p);
    }
    p.style.transition = 'none';
    if (!HU.pos) {
      const m = (p.style.transform || '').match(/translate\(([-\d.]+)px,\s*([-\d.]+)px\)/);
      HU.pos = m ? { x: +m[1], y: +m[2] } : { x: innerWidth * rand(0.3, 0.7), y: innerHeight * rand(0.25, 0.6) };
    }
    // The tremor offset is zero except during a brief shake(). It lives on window so a render
    // loop already running in the page picks up this behaviour too.
    if (window.__HU_tremorV !== 2) {
      const base = makeTremor();
      window.__HU_tremor = (t) => {
        const H = window.__HU;
        if (!H || !H.on || !(H.shakeUntil > t)) return { x: 0, y: 0 };
        const fade = Math.min(1, (H.shakeUntil - t) / 120); // eases out at the end
        const w = base(t);
        return { x: w.x * H.shakeAmp * fade, y: w.y * H.shakeAmp * fade };
      };
      window.__HU_tremorV = 2;
    }
    // One render loop per page (human.js is re-injected for every call; the loop reads window.__HU).
    if (!window.__HU_loop) {
      window.__HU_loop = true;
      const draw = () => {
        const H = window.__HU;
        const el = document.getElementById('__uh_pointer');
        if (el && H && H.pos) {
          const w = window.__HU_tremor(performance.now());
          el.style.transform = `translate(${H.pos.x + w.x}px, ${H.pos.y + w.y}px)`;
        }
        requestAnimationFrame(draw);
      };
      requestAnimationFrame(draw);
    }
    return p;
  }

  // A brief tremble of the hand, now and then (callers decide how often).
  function shake() {
    HU.shakeAmp = rand(0.4, 0.9);
    HU.shakeUntil = performance.now() + rand(150, 450);
  }

  function mouse(type, el, x, y, extra = {}) {
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, ...extra }));
  }

  function place(x, y) {
    x = Math.max(0, Math.min(innerWidth - 1, x));
    y = Math.max(0, Math.min(innerHeight - 1, y));
    HU.pos = { x, y };
    pointer();
    const el = document.elementFromPoint(x, y);
    if (!el) return;
    if (el !== HU.hover) {
      if (HU.hover && HU.hover.isConnected) mouse('mouseout', HU.hover, x, y);
      mouse('mouseover', el, x, y);
      HU.hover = el;
    }
    mouse('mousemove', el, x, y);
  }

  // --- path style 1: WindMouse (gravity toward the target + a randomly drifting "wind") ---
  // Gives wobbly, arcing paths whose shape differs every time.
  async function windPath(a, b) {
    // Steered through a random bent waypoint (passed without slowing down), so the path arcs too.
    const dist0 = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const targets = [b];
    if (dist0 > 80 && !chance(0.15)) {
      const t = rand(0.3, 0.7);
      const off = pick(-1, 1) * rand(0.1, 0.35) * dist0;
      targets.unshift({ x: a.x + (b.x - a.x) * t - ((b.y - a.y) / dist0) * off, y: a.y + (b.y - a.y) * t + ((b.x - a.x) / dist0) * off });
    }
    let x = a.x, y = a.y, vx = 0, vy = 0, wx = 0, wy = 0;
    const G = rand(6, 12);
    const W = rand(2, 6);
    let M = rand(9, 20);
    const D = rand(8, 16);
    const s3 = Math.sqrt(3), s5 = Math.sqrt(5);
    for (let n = 0; n < 2000; n++) {
      const tg = targets[0];
      const dist = Math.hypot(tg.x - x, tg.y - y);
      if (targets.length > 1 && dist < Math.max(25, dist0 * 0.12)) { targets.shift(); continue; }
      if (dist < 1.5) break;
      const final = targets.length === 1;
      const w = Math.min(W, dist);
      if (dist >= D || !final) {
        wx = wx / s3 + (Math.random() * 2 - 1) * w / s5;
        wy = wy / s3 + (Math.random() * 2 - 1) * w / s5;
      } else {
        wx /= s3;
        wy /= s3;
        M = M < 3 ? rand(3, 6) : M / s5;
      }
      vx += wx + (G * (tg.x - x)) / dist;
      vy += wy + (G * (tg.y - y)) / dist;
      const v = Math.hypot(vx, vy);
      if (v > M) {
        const r = M / 2 + (Math.random() * M) / 2;
        vx = (vx / v) * r;
        vy = (vy / v) * r;
      }
      x += vx;
      y += vy;
      place(x, y);
      // 1–2 steps per frame, so the speed varies along the way
      if (!chance(0.35 / HU.speed)) await frame();
    }
  }

  // --- path style 2: cubic Bézier with a clear bend (sometimes an S), uneven speed, slow wobble ---
  const bez = (a, c1, c2, b, t) => {
    const u = 1 - t;
    return {
      x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
      y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
    };
  };

  async function bezierPath(a, b) {
    const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = -(b.y - a.y) / dist;
    const ny = (b.x - a.x) / dist;
    const side = pick(-1, 1);
    const bend1 = side * rand(0.12, 0.5) * dist;
    const bend2 = (chance(0.3) ? -side : side) * rand(0.05, 0.4) * dist; // opposite sign = S-curve
    const c1 = { x: a.x + (b.x - a.x) * rand(0.1, 0.45) + nx * bend1, y: a.y + (b.y - a.y) * rand(0.1, 0.45) + ny * bend1 };
    const c2 = { x: a.x + (b.x - a.x) * rand(0.55, 0.95) + nx * bend2, y: a.y + (b.y - a.y) * rand(0.55, 0.95) + ny * bend2 };
    const dur = (rand(180, 320) + dist * rand(0.45, 1.1)) * HU.speed;
    // Speed profile: fast start / slow landing, with a random exponent each time.
    const pw = rand(1.6, 3.2);
    const ease = pick(
      (k) => 1 - Math.pow(1 - k, pw),
      (k) => (k < 0.5 ? Math.pow(2 * k, pw) / 2 : 1 - Math.pow(2 - 2 * k, pw) / 2),
      (k) => 1 - Math.pow(1 - k, pw) * (1 - k * rand(0, 0.2)),
    );
    const wob = { f: rand(1.5, 4), a: rand(0, 0.06) * Math.min(dist, 400), p: rand(0, TAU) };
    const t0 = performance.now();
    while (true) {
      await frame();
      const k = Math.min(1, (performance.now() - t0) / dur);
      const t = Math.min(1, Math.max(0, ease(k)));
      const pt = bez(a, c1, c2, b, t);
      const off = Math.sin(t * wob.f * TAU + wob.p) * wob.a * (1 - t); // drifts off the line mid-way
      place(pt.x + nx * off, pt.y + ny * off);
      if (k >= 1) break;
    }
  }

  // Small corrective sub-movements near the target, like a hand homing in.
  async function homeIn(target) {
    const n = pick(0, 1, 1, 2, 3);
    for (let i = 0; i < n; i++) {
      const p = HU.pos;
      const miss = { x: target.x + rand(-5, 5) / (i + 1), y: target.y + rand(-4, 4) / (i + 1) };
      await bezierPath(p, i === n - 1 ? target : miss);
      await sleep(rand(20, 110));
    }
    if (Math.hypot(HU.pos.x - target.x, HU.pos.y - target.y) > 0.5) await bezierPath(HU.pos, target);
  }

  async function moveTo(x, y) {
    pointer();
    if (!HU.on) return place(x, y);
    const target = { x, y };
    const from = { ...HU.pos };
    const dist = Math.hypot(x - from.x, y - from.y);
    if (dist < 2) return place(x, y);
    const path = chance(0.55) ? windPath : bezierPath;
    if (dist > 300 && chance(0.08)) shake();
    // Long moves now and then overshoot and come back.
    if (dist > 180 && chance(0.35)) {
      const k = rand(0.03, 0.12);
      await path(from, { x: x + (x - from.x) * k + rand(-10, 10), y: y + (y - from.y) * k + rand(-10, 10) });
      await sleep(rand(40, 200));
    } else if (dist > 120 && chance(0.25)) {
      // ...or stop a little short, then finish
      const k = rand(0.75, 0.92);
      await path(from, { x: from.x + (x - from.x) * k + rand(-12, 12), y: from.y + (y - from.y) * k + rand(-12, 12) });
      await sleep(rand(30, 160));
    } else {
      await path(from, target);
    }
    await homeIn(target);
  }

  // While "thinking": mostly the hand rests (tremor only), sometimes it wanders off somewhere.
  async function idle(ms) {
    pointer();
    if (!HU.on) return { ok: true };
    const end = performance.now() + ms;
    while (performance.now() < end - 200) {
      const left = end - performance.now();
      if (chance(0.45) && left > 600) {
        const p = HU.pos;
        const far = chance(0.25);
        const d = far ? rand(120, 380) : rand(15, 110);
        const ang = rand(0, TAU);
        await (chance(0.5) ? windPath : bezierPath)(p, {
          x: Math.max(20, Math.min(innerWidth - 20, p.x + Math.cos(ang) * d)),
          y: Math.max(20, Math.min(innerHeight - 20, p.y + Math.sin(ang) * d * rand(0.4, 1))),
        });
      }
      await new Promise((r) => setTimeout(r, Math.min(end - performance.now(), rand(300, 1400))));
    }
    return { ok: true };
  }

  // ---------- scrolling ----------

  function scroller() {
    const fits = (el) => el.scrollHeight > el.clientHeight + 2;
    let sc = document.scrollingElement;
    if (!fits(sc)) {
      const cands = [...document.querySelectorAll('*')].filter((el) => fits(el) && /(auto|scroll)/.test(getComputedStyle(el).overflowY));
      cands.sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth);
      if (cands[0]) sc = cands[0];
    }
    return sc;
  }

  // Once in a while the hand moves a hair while scrolling.
  const drift = () => {
    if (chance(0.02)) place(HU.pos.x + rand(-1, 1), HU.pos.y + rand(-0.7, 0.7));
  };

  // Mouse wheel: notches of ~100px, each smoothed over a few frames, with uneven gaps and
  // occasional bursts and pauses.
  async function wheel(sc, target) {
    const notch = rand(90, 125);
    while (Math.abs(target - sc.scrollTop) > 1) {
      const from = sc.scrollTop;
      const left = target - from;
      const step = Math.sign(left) * Math.min(Math.abs(left), notch * pick(1, 1, 1, 2, 3) * rand(0.9, 1.1));
      const frames = Math.round(rand(5, 11));
      const pw = rand(2, 4);
      for (let i = 1; i <= frames; i++) {
        await frame();
        sc.scrollTop = from + step * (1 - Math.pow(1 - i / frames, pw));
        drift();
      }
      sc.scrollTop = from + step;
      if (Math.abs(sc.scrollTop - from) < 1) break;
      await sleep(chance(0.08) ? rand(350, 1100) : chance(0.5) ? rand(20, 70) : rand(70, 220));
    }
  }

  // Trackpad: flicks with momentum that decays smoothly; each flick covers part of the way.
  async function trackpad(sc, target) {
    while (Math.abs(target - sc.scrollTop) > 1) {
      const start = sc.scrollTop;
      const left = target - start;
      const dist = Math.abs(left) < rand(150, 320) ? left : left * rand(0.3, 0.85);
      const decay = rand(0.86, 0.94);
      let v = dist * (1 - decay);
      let moved = 0;
      // short ramp-up before the momentum takes over
      for (let i = 1, ramp = Math.round(rand(2, 5)); i <= ramp; i++) {
        await frame();
        moved += (v * i) / ramp;
        sc.scrollTop = start + moved;
      }
      while (Math.abs(v) > 0.35 && Math.abs(moved) < Math.abs(dist)) {
        await frame();
        moved += v;
        if (Math.abs(moved) > Math.abs(dist)) moved = dist;
        sc.scrollTop = start + moved;
        v *= decay;
        drift();
      }
      sc.scrollTop = start + dist;
      if (Math.abs(sc.scrollTop - start) < 1) break;
      await sleep(chance(0.1) ? rand(500, 1500) : rand(90, 420));
    }
  }

  // Scrolls by dy and lands exactly on start + dy (clamped); style is chosen at random each time.
  async function scrollBy(dy, sc = scroller()) {
    const max = sc.scrollHeight - (sc === document.scrollingElement ? innerHeight : sc.clientHeight);
    const target = Math.max(0, Math.min(max, sc.scrollTop + dy));
    if (!HU.on) { sc.scrollTop = target; return; }
    pointer();
    await (chance(0.5) ? wheel : trackpad)(sc, target);
    // Sometimes a little too far, then back.
    if (Math.abs(dy) > 250 && chance(0.18)) {
      const back = rand(25, 90) * Math.sign(dy);
      await wheel(sc, Math.max(0, Math.min(max, target + back)));
      await sleep(rand(150, 500));
      await wheel(sc, target);
    }
    sc.scrollTop = target;
  }

  async function scrollIntoView(el) {
    const r = el.getBoundingClientRect();
    if (r.top >= 70 && r.bottom <= innerHeight - 70) return;
    await scrollBy(r.top + r.height / 2 - innerHeight * rand(0.38, 0.55));
    const r2 = el.getBoundingClientRect();
    if (r2.bottom < 0 || r2.top > innerHeight) el.scrollIntoView({ block: 'center' }); // nested scroller
  }

  async function scroll({ y = 600, selector } = {}) {
    if (selector) {
      const el = document.querySelector(selector);
      if (!el) return { ok: false, info: 'not found' };
      await scrollIntoView(el);
    } else {
      await scrollBy(y * (HU.on ? rand(0.9, 1.1) : 1));
    }
    return { ok: true, info: `scrollY=${Math.round(scroller().scrollTop)}` };
  }

  // For scrollCapture: to the top, or exactly one viewport down. Returns metrics.
  async function scrollStep({ to }) {
    const sc = scroller();
    const view = sc === document.scrollingElement ? innerHeight : sc.clientHeight;
    if (to === 'top') await scrollBy(-sc.scrollTop, sc);
    else if (to === 'next') await scrollBy(view, sc);
    if (document.getElementById('__uh_pointer') && chance(0.6)) await moveTo(innerWidth * rand(0.2, 0.8), innerHeight * rand(0.3, 0.75));
    return { ok: true, top: Math.round(sc.scrollTop), view, height: sc.scrollHeight, atEnd: sc.scrollTop + view >= sc.scrollHeight - 2 };
  }

  // Where the page is scrolled to (the screen reader's scroll memory works from this).
  function metrics() {
    const sc = scroller();
    const view = sc === document.scrollingElement ? innerHeight : sc.clientHeight;
    return { ok: true, top: Math.round(sc.scrollTop), view, height: sc.scrollHeight, info: `scrollY=${Math.round(sc.scrollTop)}` };
  }

  // To y px from the top, or (from: 'bottom') with the viewport's top y px above the page end.
  async function scrollTo({ y = 0, from = 'top' } = {}) {
    const sc = scroller();
    const m = metrics();
    await scrollBy((from === 'bottom' ? m.height - y : y) - sc.scrollTop, sc);
    return metrics();
  }

  async function scrollExact(dy) {
    await scrollBy(dy);
    return metrics();
  }

  // ---------- clicking ----------

  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().toLowerCase().replace(/\s+/g, ' ');

  function find(q) {
    let els;
    if (q.selector) {
      els = [...document.querySelectorAll(q.selector)];
    } else {
      const t = String(q.text).trim().toLowerCase();
      const cands = [...document.querySelectorAll('button, a, [role=button], input[type=submit], input[type=button], label, [role=tab], [role=option], [role=menuitem]')];
      const exactHits = cands.filter((el) => label(el) === t);
      els = q.exact || exactHits.length ? exactHits : cands.filter((el) => label(el).includes(t));
    }
    return els.filter(visible)[q.index || 0] || null;
  }

  // Moves to a random spot inside the element, hesitates, presses and releases.
  async function press(el) {
    await scrollIntoView(el);
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * (HU.on ? rand(0.3, 0.7) : 0.5);
    const y = r.top + r.height * (HU.on ? rand(0.35, 0.65) : 0.5);
    await moveTo(x, y);
    if (HU.on && chance(0.2)) shake();
    if (HU.on) await sleep(rand(70, 260));
    mouse('pointerdown', el, x, y, { pointerType: 'mouse', isPrimary: true });
    mouse('mousedown', el, x, y);
    if (HU.on) await sleep(rand(45, 130));
    mouse('pointerup', el, x, y, { pointerType: 'mouse', isPrimary: true });
    mouse('mouseup', el, x, y);
    el.click();
  }

  async function click(q) {
    const el = q.element || find(q);
    if (!el) return { ok: false, info: `not found: ${q.selector || q.text}` };
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, info: 'element disabled' };
    // Buttons that spend Connects or change a live proposal need an explicit confirm.
    const danger = /^(send for .*connects|submit.*|withdraw.*|save|set bid|apply with vollna|accept.*offer.*|decline.*)$/;
    if (danger.test(label(el)) && !q.confirm) return { ok: false, blocked: true, info: `blocked "${label(el)}": resend with confirm:true to really click it` };
    await press(el);
    return { ok: true, info: `clicked <${el.tagName.toLowerCase()}> "${label(el).slice(0, 60)}"` };
  }

  // Clicks at a screen position found in a screenshot. The only thing looked at is the label of
  // the button under that point, as a safety check: Send / Withdraw / Save need confirm.
  async function clickAt({ x, y, confirm }) {
    const hit = document.elementFromPoint(x, y);
    if (!hit) return { ok: false, info: `nothing at ${x},${y}` };
    const el = hit.closest('button, a, [role=button], label, input, textarea, select, [role=option], [role=tab], [role=menuitem], [role=radio], [role=combobox], [contenteditable=true]') || hit;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return { ok: false, info: 'disabled' };
    const danger = /^(send for .*connects|submit.*|withdraw.*|save|set bid|apply with vollna|accept.*offer.*|decline.*)$/;
    if (danger.test(label(el)) && !confirm) return { ok: false, blocked: true, info: `blocked "${label(el)}": needs confirm` };
    await moveTo(x, y);
    if (HU.on && chance(0.2)) shake();
    if (HU.on) await sleep(rand(70, 260));
    mouse('pointerdown', hit, x, y, { pointerType: 'mouse', isPrimary: true });
    mouse('mousedown', hit, x, y);
    if (HU.on) await sleep(rand(45, 130));
    mouse('pointerup', hit, x, y, { pointerType: 'mouse', isPrimary: true });
    mouse('mouseup', hit, x, y);
    // Icons (SVG shapes) have no click(): click the element around them, or send the event there.
    if (el instanceof HTMLElement) el.click();
    else mouse('click', hit, x, y);
    if (el.matches('input, textarea, [contenteditable=true]')) el.focus();
    return { ok: true, info: `clicked at ${Math.round(x)},${Math.round(y)}` };
  }

  // ---------- typing ----------

  const KEYS = 'qwertyuiopasdfghjklzxcvbnm';

  function setValue(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
  }

  async function typeText(el, text, clear = true) {
    if (HU.on) await press(el);
    el.focus();
    const editable = el.isContentEditable;
    if (clear) {
      if (editable) { document.execCommand('selectAll'); document.execCommand('delete'); }
      else setValue(el, '');
      if (HU.on) await sleep(rand(120, 300));
    }
    const add = (s) => (editable ? document.execCommand('insertText', false, s) : setValue(el, el.value + s));
    if (!HU.on) {
      add(text);
    } else if (text.length > 220) {
      // Long text (cover letter, answers) goes in like a paste, a few chunks at a time.
      // Split by characters, not UTF-16 units, so 𝗯𝗼𝗹𝗱 letters and emoji stay whole.
      const chars = Array.from(text);
      const parts = Math.min(6, Math.max(2, Math.round(chars.length / 600)));
      const size = Math.ceil(chars.length / parts);
      for (let i = 0; i < chars.length; i += size) {
        add(chars.slice(i, i + size).join(''));
        await sleep(rand(250, 800));
      }
    } else {
      for (const ch of text) {
        if (/[a-z]/i.test(ch) && chance(0.025)) {
          add(KEYS[Math.floor(Math.random() * KEYS.length)]); // typo…
          await sleep(rand(120, 320));
          if (editable) document.execCommand('delete');
          else setValue(el, el.value.slice(0, -1)); // …fixed
          await sleep(rand(60, 160));
        }
        el.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
        add(ch);
        el.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true }));
        let d = rand(35, 150);
        if (/[.,!?;:]/.test(ch)) d += rand(150, 450);
        else if (ch === ' ' && chance(0.08)) d += rand(200, 600);
        await sleep(d);
      }
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  }

  async function type(q) {
    const el = q.element || (q.selector ? document.querySelector(q.selector) : document.activeElement);
    if (!el || el === document.body) return { ok: false, info: `input not found: ${q.selector || '(focused)'}` };
    await typeText(el, String(q.text), q.clear !== false);
    return { ok: true, info: `typed ${String(q.text).length} chars into ${q.selector || el.tagName.toLowerCase()}` };
  }

  // The whole value at once into the box just clicked (money boxes reformat on every keystroke).
  function put({ value }) {
    const el = document.activeElement;
    if (!el || !el.matches('input, textarea')) return { ok: false, info: 'no text box is focused' };
    setValue(el, String(value));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
    el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    return { ok: true, info: `set ${String(value).length} chars` };
  }

  Object.assign(HU, { moveTo, idle, scroll, scrollBy, scrollStep, scrollIntoView, metrics, scrollTo, scrollExact, find, press, click, clickAt, type, typeText, put, sleep, rand });
})();
