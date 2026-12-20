// Runs inside the preview page, in an isolated world (Page.addScriptToEvaluateOnNewDocument with a
// worldName, and Page.createIsolatedWorld as a fallback). The page shares the DOM with it but can't
// see these variables, call its functions or the binding it reports through, or fake its input:
// only trusted (real or DevTools) events are acted on.
(() => {
  if (window !== window.top || window.__altair) return;

  const STYLE_KEYS = [
    'display', 'position', 'width', 'height', 'margin', 'padding', 'color', 'background-color',
    'font-family', 'font-size', 'font-weight', 'line-height', 'border', 'border-radius', 'box-shadow',
    'gap', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'grid-template-columns',
    'grid-template-rows', 'opacity', 'z-index',
  ];
  const MAX_HTML = 2048;

  const report = (message) => {
    try {
      // The binding only exists in this world (Runtime.addBinding with executionContextName).
      __altairReport(JSON.stringify(message));
    } catch {}
  };

  const query = (selector) => {
    try {
      return { all: document.querySelectorAll(selector) };
    } catch (e) {
      return { error: 'syntax', message: String(e && e.message) };
    }
  };

  const classesOf = (el) =>
    [...el.classList].filter((c) => /^-?[_a-zA-Z][\w-]*$/.test(c) && c.length <= 40).slice(0, 2);

  const unique = (selector, el) => {
    try {
      const all = document.querySelectorAll(selector);
      return all.length === 1 && all[0] === el;
    } catch {
      return false;
    }
  };

  // A short selector that matches only `el`: an id when unique, else tag.classes with
  // :nth-of-type where needed, walking up until the chain is unique.
  const selectorOf = (el) => {
    if (!(el instanceof Element)) return '';
    if (el === document.documentElement) return 'html';
    const parts = [];
    for (let node = el; node && node.nodeType === 1 && node !== document.documentElement; node = node.parentElement) {
      if (node.id) {
        const byId = '#' + CSS.escape(node.id);
        if (unique(byId, node)) {
          parts.unshift(byId);
          return parts.join(' > ');
        }
      }
      const tag = CSS.escape(node.localName);
      const classes = classesOf(node);
      let part = tag + classes.map((c) => '.' + CSS.escape(c)).join('');
      const parent = node.parentElement;
      if (parent) {
        const sameTag = [...parent.children].filter((c) => c.localName === node.localName);
        const alike = sameTag.filter((c) => classes.every((k) => c.classList.contains(k)));
        if (alike.length > 1) part += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      const selector = parts.join(' > ');
      if (unique(selector, el)) return selector;
    }
    return parts.join(' > ');
  };

  const nameOf = (el) => {
    let s = el.localName;
    if (el.id) s += '#' + el.id;
    const classes = [...el.classList].slice(0, 2);
    if (classes.length) s += '.' + classes.join('.');
    return s;
  };

  const isPassword = (el) => el.localName === 'input' && el.type === 'password';

  const describe = (el) => {
    // A password field is described by its label, never its value.
    const value = isPassword(el) ? '' : el.value;
    const raw =
      (el.innerText || value || el.getAttribute('aria-label') || el.getAttribute('alt') || el.title || '') + '';
    const text = raw.trim().replace(/\s+/g, ' ');
    return text ? `${nameOf(el)} "${text.length > 60 ? text.slice(0, 60) + '…' : text}"` : nameOf(el);
  };

  const round = (n) => Math.round(n * 10) / 10;
  const boxOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) };
  };
  // The same box in document coordinates (what Page.captureScreenshot's clip wants).
  const pageBoxOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
  };

  const stylesOf = (el) => {
    const cs = getComputedStyle(el);
    const out = {};
    for (const k of STYLE_KEYS) {
      const v = cs.getPropertyValue(k);
      if (v) out[k] = v;
    }
    return out;
  };

  const htmlOf = (el) => {
    const h = el.outerHTML || '';
    return h.length > MAX_HTML ? h.slice(0, MAX_HTML) + '…' : h;
  };

  const find = (selector) => {
    const q = query(selector);
    if (q.error) return q;
    if (!q.all.length) return { error: 'none' };
    return { el: q.all[0], count: q.all.length };
  };

  const editable = (t) =>
    t instanceof Element && (t.isContentEditable || /^(input|textarea|select)$/.test(t.localName));

  /* ---------------------------------------------------------- pick mode --- */

  let picking = false;
  let host = null;
  let boxEl = null;
  let labelEl = null;
  let cursorStyle = null;
  let current = null;

  const ensureOverlay = () => {
    if (host && host.isConnected) return;
    const parent = document.documentElement;
    if (!parent) return;
    host = document.createElement('altair-overlay');
    host.style.cssText =
      'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML =
      '<style>' +
      '.b{position:fixed;box-sizing:border-box;border:2px solid #5b8cff;background:rgba(91,140,255,.14);border-radius:3px;pointer-events:none;display:none}' +
      '.l{position:fixed;font:600 11px/18px system-ui,-apple-system,"Segoe UI",sans-serif;color:#fff;background:#3f6fe8;padding:0 6px;border-radius:4px;white-space:nowrap;pointer-events:none;display:none;box-shadow:0 2px 8px rgba(0,0,0,.25)}' +
      '</style><div class="b"></div><div class="l"></div>';
    boxEl = root.querySelector('.b');
    labelEl = root.querySelector('.l');
    parent.appendChild(host);
  };

  const hideOverlay = () => {
    if (boxEl) boxEl.style.display = 'none';
    if (labelEl) labelEl.style.display = 'none';
  };

  const highlight = (el) => {
    current = el;
    ensureOverlay();
    if (!boxEl || !el) return hideOverlay();
    const r = el.getBoundingClientRect();
    Object.assign(boxEl.style, {
      display: 'block',
      left: r.x + 'px',
      top: r.y + 'px',
      width: r.width + 'px',
      height: r.height + 'px',
    });
    labelEl.textContent = `${nameOf(el)} ${Math.round(r.width)}×${Math.round(r.height)}`;
    labelEl.style.display = 'block';
    const above = r.y - 22;
    labelEl.style.left = Math.max(2, Math.min(r.x, innerWidth - labelEl.offsetWidth - 2)) + 'px';
    labelEl.style.top = (above >= 2 ? above : Math.min(r.bottom + 4, innerHeight - 20)) + 'px';
  };

  const underPointer = (x, y) => {
    const el = document.elementFromPoint(x, y);
    return el && el !== host ? el : null;
  };

  const setPicking = (on) => {
    picking = !!on;
    if (picking) {
      ensureOverlay();
      if (!cursorStyle || !cursorStyle.isConnected) {
        cursorStyle = document.createElement('style');
        cursorStyle.textContent = '*,*::before,*::after{cursor:crosshair!important}';
        (document.head || document.documentElement)?.appendChild(cursorStyle);
      }
    } else {
      current = null;
      hideOverlay();
      if (cursorStyle) cursorStyle.remove();
      cursorStyle = null;
    }
    return picking;
  };

  const swallow = (e) => {
    if (!picking || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  for (const type of ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'auxclick', 'contextmenu']) {
    window.addEventListener(type, swallow, true);
  }

  window.addEventListener(
    'mousemove',
    (e) => {
      if (!picking || !e.isTrusted) return;
      const el = underPointer(e.clientX, e.clientY);
      if (el !== current) highlight(el);
    },
    true,
  );

  window.addEventListener(
    'scroll',
    () => {
      if (picking && current) highlight(current);
    },
    true,
  );

  window.addEventListener(
    'click',
    (e) => {
      if (!picking || !e.isTrusted) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const el = underPointer(e.clientX, e.clientY);
      if (!el) return;
      hideOverlay();
      // Two frames so the crop screenshot is taken without the highlight on it.
      requestAnimationFrame(() =>
        requestAnimationFrame(() =>
          report({
            type: 'pick',
            selector: selectorOf(el),
            tag: el.localName,
            box: boxOf(el),
            clip: pageBoxOf(el),
            html: htmlOf(el),
            styles: stylesOf(el),
          }),
        ),
      );
    },
    true,
  );

  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.isTrusted) return;
      if (picking && e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setPicking(false);
        report({ type: 'cancel' });
        return;
      }
      if (e.repeat) return;
      // Recording shortcuts: Shift+Alt+R starts or stops (anywhere, even while typing), Esc stops
      // a recording that runs. The page still gets both keys.
      if (e.shiftKey && e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyR') {
        report({ type: 'key', key: 'R', shift: true, alt: true });
        return;
      }
      if (rec && e.key === 'Escape') {
        report({ type: 'key', key: 'Escape' });
        return;
      }
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      const target = (e.composedPath && e.composedPath()[0]) || e.target;
      if (editable(target)) return;
      if (e.key === 'p' || e.key === 'P') report({ type: 'key', key: 'p', shift: e.shiftKey });
      else if (e.key === 'R' && e.shiftKey) report({ type: 'key', key: 'R', shift: true });
    },
    true,
  );

  /* ------------------------------------------------------------- tracer --- */
  // While the preview is recorded: what the user does and what the page does, on the clip's
  // clock (ms since the recording started, by the same wall clock Rust stamps frames with).
  // Only trusted events count. Nothing is added to the page: listeners and observers live in
  // this world, and the page can't see them.

  const INTERACTIVE =
    'a[href],button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],' +
    '[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[onclick],[contenteditable=""],[contenteditable=true]';
  const POINTER_GAP = 34; // ≤ 30 samples a second
  const SCROLL_GAP = 150;
  const TYPING_PAUSE = 800;
  const MAX_ANIMATIONS = 20; // a second

  let rec = null;

  const clock = (at) => Math.max(0, Math.round((at ?? Date.now()) - rec.start));
  const send = (ev, at) => {
    if (rec) report({ type: 'rec', ev: { t: clock(at), ...ev } });
  };
  const targetOf = (el) => ({ target: describe(el), selector: selectorOf(el) });
  const viewport = () => {
    const d = document.documentElement;
    return { width: (d && d.clientWidth) || innerWidth, height: (d && d.clientHeight) || innerHeight };
  };
  const elementOf = (e) => {
    const t = (e.composedPath && e.composedPath()[0]) || e.target;
    return t instanceof Element ? t : t && t.parentElement;
  };

  // The control under the pointer: an interactive element, else the outermost of a run of
  // elements with a pointer cursor (something with a click handler, most likely).
  const interactiveOf = (el) => {
    if (!(el instanceof Element) || el === host) return null;
    const hit = el.closest(INTERACTIVE);
    if (hit) return hit;
    if (getComputedStyle(el).cursor !== 'pointer') return null;
    let top = el;
    for (let i = 0; i < 8; i++) {
      const up = top.parentElement;
      if (!up || up === document.body || getComputedStyle(up).cursor !== 'pointer') break;
      top = up;
    }
    return top;
  };

  const valueOf = (el) => {
    if (isPassword(el)) return '••••';
    if (el.localName === 'input' && (el.type === 'checkbox' || el.type === 'radio')) return el.checked ? 'checked' : 'unchecked';
    if (el.localName === 'select') return [...el.selectedOptions].map((o) => o.text).join(', ');
    const v = String((el.isContentEditable ? el.innerText : el.value) ?? '');
    return v.length > 80 ? v.slice(0, 80) + '…' : v;
  };

  // An `input` event for `el`, stamped with the last keystroke; null when the value is the one
  // already sent.
  const flushInput = (el) => {
    if (!rec) return null;
    const typing = rec.typing.get(el);
    if (typing) clearTimeout(typing.timer);
    rec.typing.delete(el);
    const value = valueOf(el);
    if (rec.values.get(el) === value) return null;
    rec.values.set(el, value);
    return { t: clock(typing && typing.at), type: 'input', ...targetOf(el), value };
  };

  const pointerSample = () => ({ type: 'pointer', x: round(rec.px), y: round(rec.py) });

  const splitList = (v) => {
    const out = [];
    let depth = 0;
    let cur = '';
    for (const ch of String(v || '')) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        out.push(cur.trim());
        cur = '';
      } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const listAt = (v, i) => {
    const parts = splitList(v);
    return parts[i % parts.length] || '';
  };
  const ms = (time) => {
    const n = parseFloat(time);
    if (!isFinite(n)) return 0;
    return /ms$/.test(time) ? n : n * 1000;
  };

  const handlers = {
    pointermove(e) {
      rec.px = e.clientX;
      rec.py = e.clientY;
      const now = performance.now();
      if (now - rec.lastPointer >= POINTER_GAP) {
        rec.lastPointer = now;
        clearTimeout(rec.pointerTimer);
        rec.pointerTimer = 0;
        send(pointerSample());
      } else if (!rec.pointerTimer) {
        // The last position of a quick move is always sent.
        rec.pointerTimer = setTimeout(() => {
          if (!rec) return;
          rec.pointerTimer = 0;
          rec.lastPointer = performance.now();
          send(pointerSample());
        }, POINTER_GAP);
      }
    },
    pointerover(e) {
      const el = interactiveOf(elementOf(e));
      if (el && el !== rec.hovered) send({ type: 'hover', ...targetOf(el) });
      rec.hovered = el;
    },
    click(e) {
      const el = elementOf(e);
      const target = el ? targetOf(interactiveOf(el) || el) : {};
      send({ type: 'click', x: round(e.clientX), y: round(e.clientY), ...target });
    },
    input(e) {
      const el = elementOf(e);
      if (!el) return;
      const root = el.isContentEditable ? el.closest('[contenteditable]:not([contenteditable=false])') || el : el;
      const typing = rec.typing.get(root);
      if (typing) clearTimeout(typing.timer);
      const timer = setTimeout(() => {
        const ev = flushInput(root);
        if (ev && rec) report({ type: 'rec', ev });
      }, TYPING_PAUSE);
      rec.typing.set(root, { timer, at: Date.now() });
    },
    change(e) {
      const el = elementOf(e);
      const ev = el && flushInput(el);
      if (ev) report({ type: 'rec', ev });
    },
    scroll(e) {
      const t = e.target;
      const el = t === document || t === document.documentElement || t === document.scrollingElement ? null : t;
      if (el && !(el instanceof Element)) return;
      const key = el || window;
      if (rec.scrolls.has(key)) return;
      rec.scrolls.set(
        key,
        setTimeout(() => {
          if (!rec) return;
          rec.scrolls.delete(key);
          send(
            el
              ? { type: 'scroll', scrollX: round(el.scrollLeft), scrollY: round(el.scrollTop), ...targetOf(el) }
              : { type: 'scroll', scrollX: round(scrollX), scrollY: round(scrollY) },
          );
        }, SCROLL_GAP),
      );
    },
    animationstart(e) {
      animated(e, 'animation', e.animationName);
    },
    transitionrun(e) {
      animated(e, 'transition', e.propertyName);
    },
    resize() {
      if (rec.resizing) return;
      rec.resizing = setTimeout(() => {
        if (!rec) return;
        rec.resizing = 0;
        report({ type: 'viewport', ...viewport() });
      }, 200);
    },
  };

  const animated = (e, kind, name) => {
    const el = e.target;
    if (!(el instanceof Element) || el === host) return;
    const now = performance.now();
    if (now - rec.animWindow > 1000) {
      rec.animWindow = now;
      rec.animCount = 0;
    }
    if (++rec.animCount > MAX_ANIMATIONS) return;
    const seen = rec.animSeen.get(el);
    if (seen && seen.name === name && now - seen.at < 250) return;
    rec.animSeen.set(el, { name, at: now });
    const cs = getComputedStyle(el, e.pseudoElement || null);
    let duration;
    let easing;
    if (kind === 'animation') {
      const i = Math.max(0, splitList(cs.animationName).indexOf(name));
      duration = ms(listAt(cs.animationDuration, i));
      easing = listAt(cs.animationTimingFunction, i);
    } else {
      const props = splitList(cs.transitionProperty);
      let i = props.indexOf(name);
      if (i < 0) i = Math.max(0, props.indexOf('all'));
      duration = ms(listAt(cs.transitionDuration, i));
      easing = listAt(cs.transitionTimingFunction, i);
    }
    send({ type: 'animation', kind, name, duration: Math.round(duration), easing, ...targetOf(el) });
  };

  for (const [type, handler] of Object.entries(handlers)) {
    const passive = type === 'scroll' || type === 'pointermove';
    window.addEventListener(
      type,
      (e) => {
        if (!rec || !e.isTrusted) return;
        try {
          handler(e);
        } catch {}
      },
      { capture: true, passive },
    );
  }

  const observe = () => {
    const observers = [];
    const watch = (type, onEntry) => {
      try {
        const o = new PerformanceObserver((list) => {
          if (rec) for (const entry of list.getEntries()) onEntry(entry);
        });
        o.observe({ type });
        observers.push(o);
        return true;
      } catch {
        return false;
      }
    };
    const at = (entry) => performance.timeOrigin + entry.startTime;
    // Shifts right after input (a click that opens something) are kept too, marked `afterInput`:
    // they don't count as layout instability, but they are part of what happened.
    watch('layout-shift', (entry) => {
      if (entry.value < 0.001) return;
      const sources = (entry.sources || []).slice(0, 3).map((s) => (s.node instanceof Element ? describe(s.node) : s.node ? 'text' : 'a removed node'));
      const ev = { type: 'layout-shift', value: Math.round(entry.value * 10000) / 10000, sources };
      if (entry.hadRecentInput) ev.afterInput = true;
      send(ev, at(entry));
    });
    const long = (entry) => {
      if (entry.duration > 50) send({ type: 'long-frame', duration: Math.round(entry.duration) }, at(entry));
    };
    const types = PerformanceObserver.supportedEntryTypes || [];
    if (!(types.includes('long-animation-frame') && watch('long-animation-frame', long))) watch('longtask', long);
    return observers;
  };

  // Ends tracing; returns what was still held back (typing that hadn't paused, the last pointer
  // position of a quick move) so Rust can add it.
  const stopTrace = () => {
    if (!rec) return [];
    const rest = [];
    if (rec.pointerTimer) rest.push({ t: clock(), ...pointerSample() });
    for (const el of [...rec.typing.keys()]) {
      const ev = flushInput(el);
      if (ev) rest.push(ev);
    }
    clearTimeout(rec.pointerTimer);
    clearTimeout(rec.resizing);
    for (const timer of rec.scrolls.values()) clearTimeout(timer);
    for (const o of rec.observers) o.disconnect();
    rec = null;
    return rest;
  };

  // `trace(startedAt)` turns tracing on (again, in a new document), `trace(0)` off.
  const trace = (start) => {
    if (!start) return stopTrace();
    if (rec && rec.start === start) return viewport();
    stopTrace();
    rec = {
      start,
      px: 0,
      py: 0,
      lastPointer: -1e9,
      pointerTimer: 0,
      hovered: null,
      typing: new Map(),
      values: new WeakMap(),
      scrolls: new Map(),
      animSeen: new WeakMap(),
      animWindow: 0,
      animCount: 0,
      resizing: 0,
      observers: [],
    };
    rec.observers = observe();
    return viewport();
  };

  /* ---------------------------------------------------------------- api --- */

  const api = {
    metrics() {
      const d = document.documentElement;
      const b = document.body;
      return {
        dpr: devicePixelRatio,
        scrollX,
        scrollY,
        width: (d && d.clientWidth) || innerWidth,
        height: (d && d.clientHeight) || innerHeight,
        contentWidth: Math.max(d ? d.scrollWidth : 0, b ? b.scrollWidth : 0, innerWidth),
        contentHeight: Math.max(d ? d.scrollHeight : 0, b ? b.scrollHeight : 0, innerHeight),
      };
    },
    inspect(selector) {
      const q = query(selector);
      if (q.error) return q;
      if (!q.all.length) return { found: false, count: 0 };
      const el = q.all[0];
      const text = ((el.innerText ?? el.textContent ?? '') + '').trim();
      return {
        found: true,
        count: q.all.length,
        selector: selectorOf(el),
        tag: el.localName,
        box: boxOf(el),
        text: text.length > 500 ? text.slice(0, 500) + '…' : text,
        html: htmlOf(el),
        styles: stylesOf(el),
      };
    },
    // Document coordinates of the first match, for a clipped screenshot.
    clip(selector) {
      const f = find(selector);
      if (f.error) return f;
      return { clip: pageBoxOf(f.el) };
    },
    // Scrolls the first match into view and returns the viewport point to click.
    target(selector) {
      const f = find(selector);
      if (f.error) return f;
      const el = f.el;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return { error: 'hidden', desc: describe(el) };
      const x = Math.min(Math.max(r.x + r.width / 2, 0), innerWidth - 1);
      const y = Math.min(Math.max(r.y + r.height / 2, 0), innerHeight - 1);
      const hit = underPointer(x, y);
      const covered = hit && hit !== el && !el.contains(hit) ? describe(hit) : null;
      return { x, y, desc: describe(el), covered };
    },
    at(x, y) {
      const el = underPointer(x, y);
      return { desc: el ? describe(el) : null };
    },
    focus(selector) {
      const f = find(selector);
      if (f.error) return f;
      const el = f.el;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      el.focus();
      const active = document.activeElement;
      if (!active || (active !== el && !el.contains(active))) return { error: 'focus', desc: describe(el) };
      try {
        if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
          el.setSelectionRange(el.value.length, el.value.length);
        }
      } catch {}
      return { desc: describe(el) };
    },
    scroll(selector, x, y) {
      if (selector) {
        const f = find(selector);
        if (f.error) return f;
        f.el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      } else {
        window.scrollTo({ left: x ?? scrollX, top: y ?? scrollY, behavior: 'instant' });
      }
      return { scrollX: round(scrollX), scrollY: round(scrollY) };
    },
    pick: setPicking,
    trace,
  };

  Object.defineProperty(window, '__altair', { value: api });
})();
