// Human-like pointer, clicks, scrolling and typing; injected with upwork-page.js as window.__HU.
// With HU.on false every action happens instantly (same results, no animation).
(() => {
  const prev = window.__HU || {};
  const HU = (window.__HU = { on: prev.on ?? true, speed: prev.speed ?? 1, pos: prev.pos || null, hover: null });

  const rand = (a, b) => a + Math.random() * (b - a);
  const chance = (p) => Math.random() < p;
  const jitter = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5; // roughly -1..1, centred
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms * HU.speed));
  const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

  // ---------- pointer ----------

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
      HU.pos = m ? { x: +m[1], y: +m[2] } : { x: innerWidth * rand(0.4, 0.6), y: innerHeight * rand(0.3, 0.5) };
    }
    return p;
  }

  function mouse(type, el, x, y, extra = {}) {
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, ...extra }));
  }

  function place(x, y) {
    x = Math.max(0, Math.min(innerWidth - 1, x));
    y = Math.max(0, Math.min(innerHeight - 1, y));
    HU.pos = { x, y };
    pointer().style.transform = `translate(${x}px, ${y}px)`;
    const el = document.elementFromPoint(x, y);
    if (!el) return;
    if (el !== HU.hover) {
      if (HU.hover && HU.hover.isConnected) mouse('mouseout', HU.hover, x, y);
      mouse('mouseover', el, x, y);
      HU.hover = el;
    }
    mouse('mousemove', el, x, y);
  }

  const bez = (a, c1, c2, b, t) => {
    const u = 1 - t;
    return {
      x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
      y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
    };
  };

  // One curved stroke: random bend, ease-in-out, a tremble that settles near the target.
  async function stroke(a, b) {
    const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const dur = Math.min(1300, 160 + dist * rand(0.55, 1.0)) * HU.speed;
    const nx = -(b.y - a.y) / dist;
    const ny = (b.x - a.x) / dist;
    const bend = rand(-0.28, 0.28) * dist;
    const c1 = { x: a.x + (b.x - a.x) * rand(0.15, 0.4) + nx * bend, y: a.y + (b.y - a.y) * rand(0.15, 0.4) + ny * bend };
    const c2 = { x: a.x + (b.x - a.x) * rand(0.6, 0.85) + nx * bend * rand(0.2, 0.9), y: a.y + (b.y - a.y) * rand(0.6, 0.85) + ny * bend * rand(0.2, 0.9) };
    const start = performance.now();
    while (true) {
      await frame();
      const k = Math.min(1, (performance.now() - start) / dur);
      const t = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const p = bez(a, c1, c2, b, t);
      const shake = 1.8 * (1 - t) + 0.3;
      place(p.x + jitter() * shake, p.y + jitter() * shake);
      if (k >= 1) break;
    }
    place(b.x, b.y);
  }

  async function moveTo(x, y) {
    pointer();
    if (!HU.on) return place(x, y);
    const from = { ...HU.pos };
    const dist = Math.hypot(x - from.x, y - from.y);
    if (dist < 3) return place(x, y);
    // Long moves sometimes overshoot a little and come back.
    if (dist > 250 && chance(0.3)) {
      const over = { x: x + (x - from.x) * rand(0.03, 0.08) + rand(-6, 6), y: y + (y - from.y) * rand(0.03, 0.08) + rand(-6, 6) };
      await stroke(from, over);
      await sleep(rand(60, 170));
      await stroke(over, { x, y });
    } else {
      await stroke(from, { x, y });
    }
  }

  // Small drifts while "thinking".
  async function idle(ms) {
    pointer();
    if (!HU.on) return { ok: true };
    const end = performance.now() + ms;
    while (performance.now() < end - 150) {
      const p = HU.pos;
      await stroke(p, { x: p.x + rand(-40, 40), y: p.y + rand(-25, 25) });
      await new Promise((r) => setTimeout(r, Math.min(end - performance.now(), rand(250, 900))));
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

  // Wheel-like ticks of uneven size and speed; lands exactly on start + dy (clamped).
  async function scrollBy(dy, sc = scroller()) {
    const max = sc.scrollHeight - (sc === document.scrollingElement ? innerHeight : sc.clientHeight);
    const target = Math.max(0, Math.min(max, sc.scrollTop + dy));
    if (!HU.on) { sc.scrollTop = target; return; }
    const tickBase = Math.max(60, Math.abs(target - sc.scrollTop) / 12);
    while (Math.abs(target - sc.scrollTop) > 1) {
      const left = target - sc.scrollTop;
      const tick = Math.sign(left) * Math.min(Math.abs(left), tickBase * rand(0.6, 1.5));
      const from = sc.scrollTop;
      const frames = Math.round(rand(4, 8));
      for (let i = 1; i <= frames; i++) {
        await frame();
        sc.scrollTop = from + tick * (1 - Math.pow(1 - i / frames, 2));
      }
      if (sc.scrollTop === from) break; // can't move further
      await sleep(chance(0.06) ? rand(250, 700) : rand(15, 70));
    }
    // Sometimes a little too far, then back.
    if (Math.abs(dy) > 200 && chance(0.15)) {
      const back = rand(20, 60) * Math.sign(dy);
      sc.scrollTop = target + back;
      await sleep(rand(120, 300));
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
    if (document.getElementById('__uh_pointer')) await moveTo(innerWidth * rand(0.35, 0.65), innerHeight * rand(0.45, 0.7));
    return { ok: true, top: Math.round(sc.scrollTop), view, height: sc.scrollHeight, atEnd: sc.scrollTop + view >= sc.scrollHeight - 2 };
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

  Object.assign(HU, { moveTo, idle, scroll, scrollBy, scrollStep, scrollIntoView, find, press, click, type, typeText, sleep, rand });
})();
