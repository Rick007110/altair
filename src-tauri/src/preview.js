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
  let guidesEl = null;
  // The ruler guides: { list: [{ axis: 'h'|'v', pos, live, removing }], visible, zoom }.
  let guideState = { list: [], visible: false, zoom: 1 };
  // Captures in progress (screenshots, pick crops): the overlay is hidden while any runs.
  let holds = 0;

  const ensureOverlay = () => {
    if (host && host.isConnected) return;
    const parent = document.documentElement;
    if (!parent) return;
    if (host) {
      // The page removed it (re-rendered <html>, say): put the same one back.
      parent.appendChild(host);
      return;
    }
    host = document.createElement('altair-overlay');
    host.style.cssText =
      'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    // Guides: one screen pixel thick whatever the zoom (--z is the WebView2 zoom factor).
    root.innerHTML =
      '<style>' +
      '.b{position:fixed;box-sizing:border-box;border:2px solid #5b8cff;background:rgba(91,140,255,.14);border-radius:3px;pointer-events:none;display:none}' +
      '.l{position:fixed;font:600 11px/18px system-ui,-apple-system,"Segoe UI",sans-serif;color:#fff;background:#3f6fe8;padding:0 6px;border-radius:4px;white-space:nowrap;pointer-events:none;display:none;box-shadow:0 2px 8px rgba(0,0,0,.25)}' +
      '.g{--z:1;position:fixed;inset:0;pointer-events:none;overflow:visible}' +
      '.g i{position:fixed;display:block;background:#ff4fb4;opacity:.85;box-shadow:0 0 calc(6px / var(--z)) rgba(255,79,180,.6)}' +
      '.g .h{left:0;right:0;height:calc(1px / var(--z))}' +
      '.g .v{top:0;bottom:0;width:calc(1px / var(--z))}' +
      '.g .live{opacity:1;box-shadow:0 0 calc(10px / var(--z)) rgba(255,79,180,.9)}' +
      '.g .rm{background:#8b93a7;box-shadow:none;opacity:.6}' +
      '.g b{position:fixed;display:block;font:600 calc(10.5px / var(--z))/1.45 ui-monospace,"Cascadia Mono",Consolas,monospace;color:#fff;background:#c2338a;' +
      'padding:calc(1px / var(--z)) calc(5px / var(--z));border-radius:calc(5px / var(--z));white-space:nowrap;opacity:.82;box-shadow:0 calc(4px / var(--z)) calc(12px / var(--z)) calc(-5px / var(--z)) rgba(0,0,0,.7)}' +
      '.g b.live{opacity:1}' +
      '.g b.rm{background:rgba(40,46,64,.95);opacity:1}' +
      '</style><div class="b"></div><div class="l"></div><div class="g"></div>';
    boxEl = root.querySelector('.b');
    labelEl = root.querySelector('.l');
    guidesEl = root.querySelector('.g');
    host.style.visibility = holds ? 'hidden' : '';
    parent.appendChild(host);
  };

  // Keeps the overlay in the page while guides show (some pages replace what's in <html>).
  let keeper = null;
  const keepOverlay = (on) => {
    if (on && !keeper && document.documentElement) {
      keeper = new MutationObserver(() => {
        if (host && !host.isConnected) ensureOverlay();
      });
      keeper.observe(document.documentElement, { childList: true });
    } else if (!on && keeper) {
      keeper.disconnect();
      keeper = null;
    }
  };

  const renderGuides = () => {
    const { list, visible, zoom } = guideState;
    // Never drawn into a recording.
    const show = visible && list.length > 0 && !rec;
    if (!show && !guidesEl) return;
    ensureOverlay();
    if (!guidesEl) return;
    keepOverlay(show);
    guidesEl.textContent = '';
    if (!show) return;
    guidesEl.style.setProperty('--z', String(zoom));
    const z = zoom;
    for (const g of list) {
      const flag = g.removing ? 'rm' : g.live ? 'live' : '';
      const line = document.createElement('i');
      line.className = `${g.axis} ${flag}`;
      const label = document.createElement('b');
      label.className = flag;
      label.textContent = g.removing ? 'Remove' : `${g.axis === 'h' ? 'y' : 'x'} ${Math.round(g.pos)}`;
      if (g.axis === 'h') {
        line.style.top = g.pos + 'px';
        label.style.left = 6 / z + 'px';
        label.style.top = Math.max(2 / z, g.pos - 20 / z) + 'px';
      } else {
        line.style.left = g.pos + 'px';
        label.style.top = 6 / z + 'px';
        label.style.left = g.pos + 5 / z + 'px';
      }
      guidesEl.append(line, label);
    }
  };

  // Hides the whole overlay for a capture; resolves once the page has painted without it.
  const hold = (on) => {
    holds = Math.max(0, holds + (on ? 1 : -1));
    if (host) host.style.visibility = holds ? 'hidden' : '';
    if (!on) return true;
    return new Promise((resolve) => {
      const done = () => resolve(true);
      // rAF doesn't run while the webview is hidden: don't wait for it then.
      const t = setTimeout(done, 120);
      requestAnimationFrame(() => requestAnimationFrame(() => (clearTimeout(t), done())));
    });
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
      if ((picking || flashing) && current) highlight(current);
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
    try {
      return traceNow(start);
    } finally {
      renderGuides();
    }
  };
  const traceNow = (start) => {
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

  /* ------------------------------------------ show (a check's element) --- */
  // `flash(selector)`: scrolls an element into view and outlines it for a moment (the pick
  // highlight), for the "Show" buttons of the preview's quality checks.

  let flashing = null;
  let flashTimer = 0;
  const flash = (selector) => {
    const f = find(selector);
    if (f.error) return f;
    const el = f.el;
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return { error: 'hidden', desc: describe(el) };
    flashing = el;
    highlight(el);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashing = null;
      if (!picking) {
        current = null;
        hideOverlay();
      }
    }, 2600);
    return { desc: describe(el), count: f.count };
  };

  /* ------------------------------------------------ side-by-side scroll --- */
  // With `follow(true)` the page reports where it is scrolled to (once a frame, and only while
  // the user scrolls it: wheel, keys, touch, a pressed pointer), so the other devices shown side
  // by side can follow with `syncTo`. Where: the element under a point near the top, how far
  // into it that point is, and the scrolled fraction of the page as a fallback.

  let follow = false;
  let leadUntil = 0;
  let pressed = false;
  let syncFrame = 0;
  const LEAD_MS = 900;
  const lead = (e) => {
    if (e.isTrusted) leadUntil = performance.now() + LEAD_MS;
  };
  for (const type of ['wheel', 'keydown', 'touchstart', 'touchmove']) {
    window.addEventListener(type, lead, { capture: true, passive: true });
  }
  for (const type of ['pointerdown', 'mousedown']) {
    window.addEventListener(type, (e) => e.isTrusted && ((pressed = true), lead(e)), { capture: true, passive: true });
  }
  for (const type of ['pointerup', 'mouseup', 'pointercancel']) {
    window.addEventListener(type, (e) => e.isTrusted && ((pressed = false), lead(e)), { capture: true, passive: true });
  }

  const pinned = (el) => {
    for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
      const p = getComputedStyle(n).position;
      if (p === 'fixed' || p === 'sticky') return true;
    }
    return false;
  };

  const scrollMax = () => {
    const d = document.scrollingElement || document.documentElement;
    return Math.max(0, (d ? d.scrollHeight : 0) - innerHeight);
  };

  const anchor = () => {
    const max = scrollMax();
    const out = { fy: max > 0 ? Math.min(1, Math.max(0, scrollY / max)) : 0 };
    for (const at of [0.08, 0.3, 0.55]) {
      const y = innerHeight * at;
      let el = document.elementFromPoint(innerWidth / 2, y);
      if (!el || el === host || el === document.documentElement || el === document.body || pinned(el)) continue;
      while (el.parentElement && el.parentElement !== document.body && el.getBoundingClientRect().height < 24) el = el.parentElement;
      const r = el.getBoundingClientRect();
      if (r.height < 1) continue;
      const selector = selectorOf(el);
      if (selector) return { ...out, selector, progress: (y - r.top) / r.height, at };
    }
    return out;
  };

  window.addEventListener(
    'scroll',
    (e) => {
      if (!follow || syncFrame || e.target !== document) return;
      if (!pressed && performance.now() > leadUntil) return;
      syncFrame = requestAnimationFrame(() => {
        syncFrame = 0;
        try {
          report({ type: 'sync', ...anchor() });
        } catch {}
      });
    },
    { capture: true, passive: true },
  );

  const syncTo = (s) => {
    const max = scrollMax();
    const fy = Number(s && s.fy) || 0;
    let y = fy * max;
    if (fy <= 0.0005) y = 0;
    else if (fy >= 0.9995) y = max;
    else if (s && typeof s.selector === 'string' && s.selector) {
      try {
        const el = document.querySelector(s.selector);
        const r = el && el.getBoundingClientRect();
        if (r && r.height > 0) y = r.top + scrollY + (Number(s.progress) || 0) * r.height - (Number(s.at) || 0) * innerHeight;
      } catch {}
    }
    leadUntil = 0;
    window.scrollTo({ top: Math.max(0, Math.min(max, y)), left: scrollX, behavior: 'instant' });
    return round(scrollY);
  };

  /* ---------------------------------------------------------------- api --- */

  // The page's HTML as it was loaded: what refreshHtml compares a changed file against.
  let baseSource = /^https?:$/.test(location.protocol)
    ? fetch(location.href, { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''), () => '')
    : Promise.resolve('');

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
    flash,
    follow(on) {
      follow = !!on;
      return follow;
    },
    syncTo,
    // Phones and tablets have overlay scrollbars: the side-by-side Mobile and Tablet pages hide
    // theirs, so a zoomed-out page isn't narrowed by a scrollbar that doesn't zoom.
    noScrollbar(on) {
      let el = document.getElementById('altair-no-scrollbar');
      if (on && !el) {
        el = document.createElement('style');
        el.id = 'altair-no-scrollbar';
        el.textContent = 'html{scrollbar-width:none!important}html::-webkit-scrollbar{display:none!important}';
        (document.head || document.documentElement)?.appendChild(el);
      } else if (!on && el) el.remove();
      return !!on;
    },
    // For the quality checks (`audit.js`), which run in this world after this script.
    selectorOf,
    nameOf,
    describe,
    trace,
    guides(state) {
      const list = Array.isArray(state && state.list) ? state.list : [];
      const zoom = Number(state && state.zoom);
      guideState = {
        list: list.filter((g) => (g.axis === 'h' || g.axis === 'v') && Number.isFinite(g.pos)),
        visible: !!(state && state.visible),
        zoom: zoom > 0 && Number.isFinite(zoom) ? zoom : 1,
      };
      renderGuides();
      return guideState.list.length;
    },
    // Live refresh after file changes: swap stylesheets, or patch the page from its new HTML,
    // without a reload (scroll, focus, open menus and the page's own state stay).
    async refreshCss(paths) {
      const want = (Array.isArray(paths) ? paths : []).map((p) => String(p).replace(/\\/g, '/').toLowerCase());
      const matches = (href) => {
        if (!want.length) return true;
        let path = '';
        try {
          path = decodeURIComponent(new URL(href, location.href).pathname).toLowerCase();
        } catch {
          return false;
        }
        return want.some((w) => path.endsWith('/' + w) || path.endsWith('/' + w.split('/').pop()));
      };
      const links = [...document.querySelectorAll('link[rel~="stylesheet"][href]')].filter((l) => matches(l.href));
      await Promise.all(
        links.map(
          (old) =>
            new Promise((done) => {
              const url = new URL(old.href, location.href);
              url.searchParams.set('altair-refresh', String(Date.now()));
              const next = old.cloneNode();
              next.href = url.href;
              const swap = () => {
                old.remove();
                done();
              };
              next.addEventListener('load', swap, { once: true });
              next.addEventListener('error', swap, { once: true });
              old.after(next);
              setTimeout(swap, 4000);
            }),
        ),
      );
      return links.length;
    },
    async refreshHtml() {
      const base = await baseSource;
      if (!base) return 'reload';
      const res = await fetch(location.href, { cache: 'no-store' });
      if (!res.ok) return 'reload';
      const text = await res.text();
      if (text === base) return 'same';
      const parse = (t) => new DOMParser().parseFromString(t, 'text/html');
      const was = parse(base);
      const now = parse(text);
      // Scripts changed: their code can't be swapped in place.
      const scripts = (d) =>
        [...d.querySelectorAll('script')].map((s) => (s.getAttribute('src') ? 'src:' + s.getAttribute('src') : 'inline:' + s.textContent.trim())).join('\n');
      if (scripts(was) !== scripts(now)) return 'reload';
      // Three-way: only what changed between the old and the new file is applied to the live
      // page, so classes and nodes the page's own scripts added stay.
      const skip = (n) => (n.nodeType === 1 && (n.localName === 'script' || n.localName.startsWith('altair-'))) || n.nodeType === 8;
      const kids = (n) => [...n.childNodes].filter((c) => !skip(c) && !(c.nodeType === 3 && !c.nodeValue.trim()));
      const sameKind = (a, b) => a && b && a.nodeType === b.nodeType && (a.nodeType !== 1 || a.localName === b.localName);
      const attrs = (o, n, l) => {
        for (const a of [...o.attributes]) if (!n.hasAttribute(a.name) && l.hasAttribute(a.name)) l.removeAttribute(a.name);
        for (const a of [...n.attributes]) {
          if (o.getAttribute(a.name) === a.value) continue;
          if (a.name === 'class' && o.hasAttribute('class')) {
            // Keep classes the page added; swap only the ones the file changed.
            const before = new Set(o.getAttribute('class').split(/\s+/).filter(Boolean));
            const after = new Set(a.value.split(/\s+/).filter(Boolean));
            before.forEach((c) => after.has(c) || l.classList.remove(c));
            after.forEach((c) => before.has(c) || l.classList.add(c));
          } else l.setAttribute(a.name, a.value);
        }
      };
      let replaced = 0;
      const morph = (o, n, l) => {
        if (o.isEqualNode(n)) return;
        if (o.nodeType === 1) attrs(o, n, l);
        const ok = kids(o), nk = kids(n), lk = kids(l);
        const shapeSame = ok.length === nk.length && ok.every((c, i) => sameKind(c, nk[i]));
        const liveFits = lk.length === ok.length && ok.every((c, i) => sameKind(c, lk[i]));
        if (shapeSame && liveFits) {
          ok.forEach((c, i) => {
            if (c.nodeType === 1) {
              if (c.localName === 'template') {
                if (!c.isEqualNode(nk[i])) lk[i].innerHTML = nk[i].innerHTML;
              } else morph(c, nk[i], lk[i]);
            } else if (c.nodeValue !== nk[i].nodeValue) lk[i].nodeValue = nk[i].nodeValue;
          });
          return;
        }
        // Children added, removed or reordered: rebuild this element's content from the file.
        replaced++;
        const keep = [...l.childNodes].filter((c) => c.nodeType === 1 && (c.localName === 'script' || c.localName.startsWith('altair-')));
        l.replaceChildren(...[...n.childNodes].filter((c) => !(c.nodeType === 1 && c.localName === 'script')).map((c) => document.importNode(c, true)), ...keep);
      };
      if (now.title !== was.title) document.title = now.title;
      attrs(was.documentElement, now.documentElement, document.documentElement);
      morph(was.head, now.head, document.head);
      morph(was.body, now.body, document.body);
      baseSource = Promise.resolve(text);
      return replaced ? 'patched-' + replaced : 'patched';
    },
    hold,
    // Resolves once the page has painted twice (or after a moment, while it's hidden).
    painted() {
      return new Promise((resolve) => {
        const t = setTimeout(() => resolve(true), 200);
        requestAnimationFrame(() => requestAnimationFrame(() => (clearTimeout(t), resolve(true))));
      });
    },
    // The page's own HTTP status and the text of a dev server's error overlay.
    health() {
      const nav = performance.getEntriesByType('navigation')[0];
      const text = (n) => ((n && (n.innerText || n.textContent)) || '').trim();
      let overlay = '';
      try {
        // Vite (also Astro, SvelteKit, Nuxt): a custom element with an open shadow root.
        for (const el of document.querySelectorAll('vite-error-overlay')) {
          const root = el.shadowRoot;
          if (!root) continue;
          overlay = ['.message', '.file', '.frame'].map((s) => text(root.querySelector(s))).filter(Boolean).join('\n') || text(root);
        }
        // Next.js: its portal is always there, the dialog only with an error.
        if (!overlay)
          for (const el of document.querySelectorAll('nextjs-portal')) {
            const dialog = el.shadowRoot && el.shadowRoot.querySelector('[data-nextjs-dialog], [role=dialog]');
            if (dialog) overlay = text(dialog);
          }
        // webpack-dev-server and Create React App: an iframe on the page's own address.
        if (!overlay) {
          const frame = document.querySelector('iframe#webpack-dev-server-client-overlay, iframe#react-error-overlay');
          if (frame) overlay = text(frame.contentDocument && frame.contentDocument.body);
        }
      } catch {}
      return { status: (nav && nav.responseStatus) || 0, overlay: overlay || null };
    },
  };

  Object.defineProperty(window, '__altair', { value: api });
})();
