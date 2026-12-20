// Quality checks on the preview page (docs/CONTRACT-canvas.md §6). Runs in Altair's isolated
// world right after preview.js (it uses `__altair.selectorOf` and `describe`), reads the DOM,
// computed styles, the page's own style sheets and its performance timeline, and changes
// nothing. No downloads: every check is written here.
(() => {
  if (window !== window.top || window.__altairAudit) return;
  const A = window.__altair;
  const PER_CHECK = 25;
  const MAX_TEXT = 2500;
  const MAX_ELEMENTS = 3000;

  const sel = (el) => {
    try {
      return A.selectorOf(el);
    } catch {
      return el.localName;
    }
  };
  const short = (s, n = 40) => {
    const t = String(s || '').trim().replace(/\s+/g, ' ');
    return t.length > n ? t.slice(0, n) + '…' : t;
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    if (el.checkVisibility) return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
  };
  const ariaHidden = (el) => !!el.closest('[aria-hidden="true"]');
  const within = (root, q) => {
    const all = [...root.querySelectorAll(q)];
    if (root.matches && root.matches(q)) all.unshift(root);
    return all.slice(0, MAX_ELEMENTS);
  };

  const issues = [];
  const notes = [];
  const counts = {};
  const add = (check, severity, el, message, extra) => {
    counts[check] = (counts[check] || 0) + 1;
    if (counts[check] > PER_CHECK) return;
    issues.push({ check, severity, selector: el ? sel(el) : '', name: el ? short(A.describe(el), 70) : '', message, ...extra });
  };
  const overflow = () => {
    for (const [check, n] of Object.entries(counts)) {
      if (n > PER_CHECK) notes.push(`${check}: ${n - PER_CHECK} more like these weren't listed.`);
    }
  };

  /* ------------------------------------------------------------ colors --- */

  let ctx = null;
  const cache = new Map();
  const rgba = (c) => {
    let v = cache.get(c);
    if (v) return v;
    const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(c);
    if (m) {
      const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      v = [+m[1], +m[2], +m[3], a];
    } else {
      // Any other syntax (oklch(), color(), …): let a canvas turn it into sRGB.
      try {
        ctx = ctx || new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = '#000';
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        v = [d[0], d[1], d[2], d[3] / 255];
      } catch {
        v = [0, 0, 0, 1];
      }
    }
    cache.set(c, v);
    return v;
  };
  const over = (top, under) => {
    const a = top[3];
    return [0, 1, 2].map((i) => top[i] * a + under[i] * (1 - a)).concat(1);
  };
  const lum = (c) => {
    const ch = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
  };
  const ratio = (a, b) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');

  // The solid color behind `el`: its own background and its ancestors', blended over white.
  // `null` when a background image or gradient is in the way (not checked).
  const backdrop = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = rgba(cs.backgroundColor);
      if (c[3] > 0) {
        layers.push(c);
        if (c[3] >= 0.999) break;
      }
    }
    let base = [255, 255, 255, 1];
    for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
    return base;
  };

  const contrast = (root) => {
    const seen = new Set();
    const groups = new Map();
    let skipped = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(); t && seen.size < MAX_TEXT; t = walker.nextNode()) {
      const el = t.parentElement;
      if (!el || seen.has(el) || !t.data.trim()) continue;
      if (/^(script|style|noscript|template|option)$/.test(el.localName)) continue;
      seen.add(el);
      if (!shown(el) || el.closest('[disabled],[aria-disabled="true"]')) continue;
      const cs = getComputedStyle(el);
      const bg = backdrop(el);
      if (!bg) {
        skipped++;
        continue;
      }
      const fg = over(rgba(cs.color), bg);
      const size = parseFloat(cs.fontSize) || 16;
      const bold = (parseInt(cs.fontWeight, 10) || 400) >= 700;
      const large = size >= 24 || (bold && size >= 18.66);
      const need = large ? 3 : 4.5;
      const r = ratio(fg, bg);
      if (r >= need) continue;
      const key = `${hex(fg)}|${hex(bg)}|${need}`;
      const g = groups.get(key);
      if (g) g.n++;
      else groups.set(key, { el, r, need, fg, bg, size, text: t.data, n: 1 });
    }
    for (const g of [...groups.values()].sort((a, b) => a.r - b.r)) {
      const more = g.n > 1 ? ` (and ${g.n - 1} more with these colors)` : '';
      add(
        'contrast',
        'error',
        g.el,
        `${g.r.toFixed(2)}:1, needs ${g.need}:1 — ${hex(g.fg)} on ${hex(g.bg)}, ${Math.round(g.size)}px "${short(g.text, 30)}"${more}`,
        { count: g.n },
      );
    }
    if (skipped) notes.push(`Contrast not checked for ${skipped} text element${skipped === 1 ? '' : 's'} on a background image or gradient.`);
  };

  /* ------------------------------------------------------------- names --- */

  const textOf = (ids) =>
    ids
      .split(/\s+/)
      .map((id) => document.getElementById(id))
      .filter(Boolean)
      .map((n) => n.textContent)
      .join(' ')
      .trim();
  const accName = (el) => {
    const by = el.getAttribute('aria-labelledby');
    if (by && textOf(by)) return textOf(by);
    const label = el.getAttribute('aria-label');
    if (label && label.trim()) return label.trim();
    if (el.labels && el.labels.length) {
      const t = [...el.labels].map((l) => l.innerText || l.textContent).join(' ').trim();
      if (t) return t;
    }
    if (el.localName === 'input' && /^(submit|button|reset)$/.test(el.type)) return (el.value || (el.type === 'submit' ? 'Submit' : el.type === 'reset' ? 'Reset' : '')).trim();
    if (el.localName === 'input' && el.type === 'image') return (el.alt || '').trim();
    if (!/^(input|select|textarea)$/.test(el.localName)) {
      const t = (el.innerText || '').trim();
      if (t) return t;
      for (const img of el.querySelectorAll('img[alt], [role=img][aria-label], svg title, svg[aria-label]')) {
        const v = (img.getAttribute('alt') ?? img.getAttribute('aria-label') ?? img.textContent ?? '').trim();
        if (v) return v;
      }
    }
    return (el.getAttribute('title') || '').trim();
  };

  const images = (root) => {
    for (const el of within(root, 'img, input[type=image], [role=img], svg[role=img]')) {
      if (ariaHidden(el) || /^(presentation|none)$/.test(el.getAttribute('role') || '')) continue;
      if (el.localName === 'img' || el.localName === 'input') {
        if (!el.hasAttribute('alt') && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby')) {
          const src = short((el.currentSrc || el.src || '').split('/').pop(), 40);
          add('alt', 'error', el, `No alt text${src ? ` (${src})` : ''}. Describe the image, or alt="" if it's decorative.`);
        }
      } else if (!accName(el)) add('alt', 'error', el, 'role="img" without aria-label or a title.');
    }
  };

  const fields = (root) => {
    const q = 'input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=reset]):not([type=image]), select, textarea';
    for (const el of within(root, q)) {
      if (!shown(el) || ariaHidden(el)) continue;
      if (accName(el)) continue;
      if ((el.getAttribute('placeholder') || '').trim()) add('label', 'warn', el, `Only a placeholder ("${short(el.placeholder, 30)}"), no label. Add a <label> or aria-label.`);
      else add('label', 'error', el, 'No label. Add a <label for>, or aria-label.');
    }
  };

  const controls = (root) => {
    const q = 'button, a[href], [role=button], [role=link], input[type=submit], input[type=button], input[type=reset]';
    for (const el of within(root, q)) {
      if (!shown(el) || ariaHidden(el)) continue;
      if (accName(el)) continue;
      const what = el.localName === 'a' || el.getAttribute('role') === 'link' ? 'Link' : 'Button';
      add('name', 'error', el, `${what} without an accessible name (an icon only?). Add text or aria-label.`);
    }
  };

  const headings = (root) => {
    const list = within(root, 'h1, h2, h3, h4, h5, h6, [role=heading][aria-level]').filter((h) => shown(h) && !ariaHidden(h));
    let prev = 0;
    for (const h of list) {
      const level = /^h\d$/.test(h.localName) ? +h.localName[1] : +h.getAttribute('aria-level') || 2;
      if (prev && level > prev + 1) add('headings', 'warn', h, `h${level} after h${prev}: a level is skipped ("${short(h.innerText, 30)}").`);
      prev = level;
    }
    if (root === document.documentElement && list.length && !list.some((h) => h.localName === 'h1' || h.getAttribute('aria-level') === '1'))
      add('headings', 'info', null, 'The page has no h1.');
  };

  const ids = (root) => {
    const seen = new Map();
    for (const el of within(root, '[id]')) {
      if (!el.id) continue;
      const list = seen.get(el.id);
      if (list) list.push(el);
      else seen.set(el.id, [el]);
    }
    for (const [id, list] of seen) {
      if (list.length > 1) add('ids', 'warn', list[1], `id "${short(id, 40)}" is used ${list.length} times (labels and aria references find only the first).`);
    }
  };

  const taps = (root) => {
    const q = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=tab], [onclick]';
    for (const el of within(root, q)) {
      if (!shown(el) || ariaHidden(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 24 && r.height >= 24) continue;
      // Links inside a sentence are exempt (WCAG 2.5.8).
      if (el.localName === 'a' && getComputedStyle(el).display === 'inline') {
        const p = el.parentElement;
        if (p && (p.innerText || '').trim().length > (el.innerText || '').trim().length + 8) continue;
      }
      add('tap', 'warn', el, `${Math.round(r.width)}×${Math.round(r.height)} px: smaller than 24×24 for a finger.`);
    }
  };

  // Best effort, from the page's own CSS: a rule that removes the outline (outline: none / 0)
  // for an element, with no rule giving it another focus style (:focus/:focus-visible with a
  // ring, shadow, border, background, color or underline).
  const focus = (root) => {
    const removes = [];
    const showsSel = [];
    let unread = 0;
    const SHOW = ['box-shadow', 'border', 'border-color', 'border-bottom', 'border-bottom-color', 'background', 'background-color', 'color', 'text-decoration', 'text-decoration-line', 'outline-color', 'transform'];
    const visit = (rules) => {
      for (const r of rules) {
        if (r instanceof CSSStyleRule) {
          const st = r.style;
          const s = r.selectorText || '';
          const kills = /^(none|0|0px)\b/.test(st.getPropertyValue('outline').trim()) || st.getPropertyValue('outline-style') === 'none' || /^0(px)?$/.test(st.getPropertyValue('outline-width'));
          const isFocus = /:focus/.test(s);
          if (kills && !/:not\(\s*:focus-visible\s*\)/.test(s)) removes.push({ s, css: short(r.cssText, 90) });
          else if (isFocus && (SHOW.some((p) => st.getPropertyValue(p)) || (st.getPropertyValue('outline-style') && st.getPropertyValue('outline-style') !== 'none'))) showsSel.push(s);
          if (r.cssRules && r.cssRules.length) visit(r.cssRules);
        } else if (r.cssRules) visit(r.cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        visit(sheet.cssRules);
      } catch {
        unread++;
      }
    }
    const strip = (s) =>
      s
        .split(',')
        .map((p) => p.replace(/:focus(-visible|-within)?/g, '').trim())
        .map((p) => (!p || /[>+~]$/.test(p) ? p + '*' : p))
        .join(',');
    const matches = (el, s) => {
      try {
        return el.matches(strip(s));
      } catch {
        return false;
      }
    };
    const q = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [tabindex]:not([tabindex="-1"]), [contenteditable=""], [contenteditable=true]';
    const byRule = new Map();
    for (const el of within(root, q)) {
      if (!shown(el)) continue;
      const inline = /outline\s*:\s*(none|0)/.test(el.getAttribute('style') || '');
      const rule = inline ? { css: `style="${short(el.getAttribute('style'), 60)}"` } : removes.find((r) => matches(el, r.s));
      if (!rule || showsSel.some((s) => matches(el, s))) continue;
      const g = byRule.get(rule.css);
      if (g) g.n++;
      else byRule.set(rule.css, { el, n: 1 });
    }
    for (const [css, g] of byRule) {
      add('focus', 'error', g.el, `Focus outline removed by \`${css}\` and no other focus style found${g.n > 1 ? ` (${g.n} elements)` : ''}.`, { count: g.n });
    }
    if (unread) notes.push(`Focus styles: ${unread} style sheet${unread === 1 ? '' : 's'} from another origin couldn't be read.`);
  };

  const page = () => {
    const html = document.documentElement;
    if (!(html.getAttribute('lang') || '').trim()) add('lang', 'error', null, '<html> has no lang attribute (screen readers guess the language).');
    const vp = document.querySelector('meta[name=viewport]');
    if (!vp) add('viewport', 'error', null, 'No <meta name="viewport" content="width=device-width, initial-scale=1">: phones show a zoomed-out desktop page.');
    else {
      const c = (vp.getAttribute('content') || '').toLowerCase();
      if (!/width\s*=\s*device-width/.test(c)) add('viewport', 'warn', null, `The viewport meta doesn't set width=device-width ("${short(c, 60)}").`);
      const max = /maximum-scale\s*=\s*([\d.]+)/.exec(c);
      if (/user-scalable\s*=\s*(no|0)/.test(c) || (max && parseFloat(max[1]) < 2)) add('viewport', 'error', null, 'The viewport meta blocks zooming (user-scalable=no or maximum-scale below 2).');
    }
  };

  const accessibility = ({ selector, mobile } = {}) => {
    issues.length = 0;
    notes.length = 0;
    for (const k of Object.keys(counts)) delete counts[k];
    let root = document.documentElement;
    if (selector) {
      let el;
      try {
        el = document.querySelector(selector);
      } catch {
        return { error: 'syntax' };
      }
      if (!el) return { error: 'none' };
      root = el;
    } else page();
    const run = (f) => {
      try {
        f(root);
      } catch (e) {
        notes.push(`A check failed: ${short(e && e.message, 80)}`);
      }
    };
    run(contrast);
    run(images);
    run(fields);
    run(controls);
    run(headings);
    run(ids);
    if (mobile) run(taps);
    run(focus);
    overflow();
    return { issues: issues.splice(0), notes: notes.splice(0) };
  };

  /* -------------------------------------------------------- performance --- */

  const buffered = (type) =>
    new Promise((resolve) => {
      if (!(PerformanceObserver.supportedEntryTypes || []).includes(type)) return resolve(null);
      const list = [];
      try {
        const o = new PerformanceObserver((l) => list.push(...l.getEntries()));
        o.observe({ type, buffered: true });
        setTimeout(() => {
          list.push(...o.takeRecords());
          o.disconnect();
          resolve(list);
        }, 80);
      } catch {
        resolve(null);
      }
    });

  const fileName = (url) => {
    try {
      const u = new URL(url, location.href);
      const name = u.origin === location.origin ? u.pathname + u.search : u.href;
      return short(name, 70);
    } catch {
      return short(url, 70);
    }
  };
  const ms = (n) => (Number.isFinite(n) && n > 0 ? Math.round(n) : null);

  const performanceData = async () => {
    const nav = performance.getEntriesByType('navigation')[0];
    const fcp = performance.getEntriesByType('paint').find((p) => p.name === 'first-contentful-paint');
    const [lcps, shifts, longs] = await Promise.all([buffered('largest-contentful-paint'), buffered('layout-shift'), buffered('longtask')]);
    const out = {
      loadMs: nav ? ms(nav.loadEventEnd) : null,
      dclMs: nav ? ms(nav.domContentLoadedEventEnd) : null,
      ttfbMs: nav ? ms(nav.responseStart) : null,
      sinceLoadMs: nav && nav.loadEventEnd > 0 ? Math.round(performance.now() - nav.loadEventEnd) : null,
      fcpMs: fcp ? ms(fcp.startTime) : null,
      lcpMs: null,
      lcpSelector: '',
      lcpName: '',
      cls: shifts ? 0 : null,
      shifts: [],
      longTasks: longs ? { count: longs.length, totalMs: Math.round(longs.reduce((s, e) => s + e.duration, 0)), longestMs: Math.round(Math.max(0, ...longs.map((e) => e.duration))) } : null,
      transferBytes: 0,
      requests: 0,
      largest: [],
      oversized: [],
      blocking: [],
    };
    if (lcps && lcps.length) {
      const last = lcps[lcps.length - 1];
      out.lcpMs = ms(last.renderTime || last.loadTime || last.startTime);
      if (last.element && last.element.isConnected) {
        out.lcpSelector = sel(last.element);
        out.lcpName = short(A.describe(last.element), 70);
      } else if (last.url) out.lcpName = fileName(last.url);
    }
    if (shifts && shifts.length) {
      // CLS: the worst session window (shifts less than 1 s apart, at most 5 s long).
      let best = { value: 0, entries: [] };
      let cur = { value: 0, entries: [], start: 0, last: 0 };
      for (const e of shifts) {
        if (e.hadRecentInput) continue;
        if (!cur.entries.length || e.startTime - cur.last > 1000 || e.startTime - cur.start > 5000) cur = { value: 0, entries: [], start: e.startTime, last: e.startTime };
        cur.value += e.value;
        cur.entries.push(e);
        cur.last = e.startTime;
        if (cur.value > best.value) best = { value: cur.value, entries: cur.entries.slice() };
      }
      out.cls = Math.round(best.value * 1000) / 1000;
      const by = new Map();
      for (const e of best.entries) {
        for (const s of e.sources || []) {
          if (!(s.node instanceof Element) || !s.node.isConnected) continue;
          const key = sel(s.node);
          const v = by.get(key);
          if (v) v.value += e.value;
          else by.set(key, { selector: key, name: short(A.describe(s.node), 70), value: e.value });
        }
      }
      out.shifts = [...by.values()]
        .sort((a, b) => b.value - a.value)
        .slice(0, 5)
        .map((s) => ({ ...s, value: Math.round(s.value * 1000) / 1000 }));
    }
    const resources = performance.getEntriesByType('resource');
    const size = (e) => (e.transferSize > 0 ? e.transferSize : e.encodedBodySize || 0);
    const docSize = nav ? size(nav) : 0;
    out.transferBytes = docSize + resources.reduce((s, e) => s + size(e), 0);
    out.requests = resources.length + (nav ? 1 : 0);
    const all = resources.map((e) => ({ name: fileName(e.name), url: e.name, bytes: size(e), kind: e.initiatorType, cached: e.transferSize === 0 && e.encodedBodySize > 0 }));
    if (nav) all.push({ name: fileName(nav.name) + ' (the page)', url: nav.name, bytes: docSize, kind: 'document', cached: nav.transferSize === 0 });
    out.largest = all
      .filter((r) => r.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, 5)
      .map(({ name, bytes, kind, cached }) => ({ name, bytes, kind, cached }));
    const bytesOf = new Map(all.map((r) => [r.url, r.bytes]));
    // Render-blocking: what the browser marks so, else the usual suspects in <head>.
    if (resources.some((e) => 'renderBlockingStatus' in e)) out.blocking = resources.filter((e) => e.renderBlockingStatus === 'blocking').map((e) => fileName(e.name));
    else
      out.blocking = [...document.querySelectorAll('head link[rel=stylesheet]:not([media=print]), head script[src]:not([async]):not([defer]):not([type=module])')].map((el) =>
        fileName(el.href || el.src),
      );
    out.blocking = out.blocking.slice(0, 10);
    const dpr = devicePixelRatio || 1;
    for (const img of document.images) {
      if (out.oversized.length >= 10) break;
      if (!img.complete || !img.naturalWidth || !shown(img)) continue;
      const r = img.getBoundingClientRect();
      const w = r.width * dpr;
      const h = r.height * dpr;
      if (img.naturalWidth * img.naturalHeight < 120000) continue;
      if (img.naturalWidth < w * 2 && img.naturalHeight < h * 2) continue;
      out.oversized.push({
        selector: sel(img),
        name: fileName(img.currentSrc || img.src),
        natural: `${img.naturalWidth}×${img.naturalHeight}`,
        shown: `${Math.round(r.width)}×${Math.round(r.height)}`,
        bytes: bytesOf.get(img.currentSrc) || 0,
      });
    }
    return out;
  };

  Object.defineProperty(window, '__altairAudit', { value: { accessibility, performance: performanceData } });
})();
