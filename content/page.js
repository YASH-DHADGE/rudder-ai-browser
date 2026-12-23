// Injected on demand into an isolated world: the page's own scripts can't see or call this.
// Every public method returns plain JSON.
(() => {
  if (globalThis.__rudder) return;

  const refs = new Map(); // "e12" -> WeakRef(element)
  const ids = new WeakMap(); // element -> "e12"
  let seq = 0;
  let host = null; // overlay host element
  let marksHost = null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const quote = (s) => `"${s.replace(/"/g, "'")}"`;

  function refOf(el) {
    let id = ids.get(el);
    if (!id) {
      id = 'e' + ++seq;
      ids.set(el, id);
      refs.set(id, new WeakRef(el));
    }
    return id;
  }

  function elOf(ref) {
    const el = refs.get(ref)?.deref();
    return el?.isConnected ? el : null;
  }

  // ---- describing elements ----

  const ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'treeitem', 'gridcell',
  ]);
  const SELECTOR =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],' +
    '[contenteditable=plaintext-only],[onclick],' + [...ROLES].filter((r) => r !== 'gridcell').map((r) => `[role=${r}]`).join(',');
  const LANDMARKS = {
    nav: 'navigation', main: 'main', header: 'header', footer: 'footer', aside: 'aside', dialog: 'dialog', form: 'form',
  };
  const LANDMARK_ROLES = new Set(['navigation', 'main', 'banner', 'dialog', 'alertdialog', 'search', 'form', 'alert', 'menu', 'listbox', 'tablist']);
  const SKIP = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'svg', 'canvas', 'video', 'audio', 'object', 'embed']);
  const DOM_ONLY_TYPES = new Set(['date', 'time', 'month', 'week', 'datetime-local', 'color', 'range']);
  const NOT_TEXT_TYPES = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', ...DOM_ONLY_TYPES]);

  const shadowOf = (el) => {
    try {
      return chrome.dom?.openOrClosedShadowRoot?.(el) || el.shadowRoot || null;
    } catch {
      return el.shadowRoot || null;
    }
  };

  const isEditable = (el) =>
    el.isContentEditable || el.localName === 'textarea' || (el.localName === 'input' && !NOT_TEXT_TYPES.has(el.type));

  function roleOf(el) {
    const role = el.getAttribute('role')?.trim().split(' ')[0];
    if (role && role !== 'presentation' && role !== 'none') return role;
    switch (el.localName) {
      case 'a': return 'link';
      case 'button': case 'summary': return 'button';
      case 'select': return 'combobox';
      case 'textarea': return 'textbox';
      case 'input':
        if (['button', 'submit', 'reset', 'image'].includes(el.type)) return 'button';
        if (el.type === 'checkbox' || el.type === 'radio') return el.type;
        if (el.type === 'range') return 'slider';
        if (el.type === 'search') return 'searchbox';
        if (el.type === 'file') return 'file input';
        return DOM_ONLY_TYPES.has(el.type) ? `${el.type} input` : 'textbox';
    }
    return el.isContentEditable ? 'textbox' : 'clickable';
  }

  /** Label text without the text of the control itself, such as a dropdown's options. */
  function labelText(el) {
    const textOf = (n) =>
      n === el ? '' : n.nodeType === Node.TEXT_NODE ? n.data : [...n.childNodes].map(textOf).join(' ');
    return clean([...(el.labels || [])].map(textOf).join(' '));
  }

  function nameOf(el) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = clean(by.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.textContent || '').join(' '));
      if (t) return t;
    }
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    if (['input', 'select', 'textarea'].includes(el.localName)) {
      if (['submit', 'button', 'reset'].includes(el.type)) return clean(el.value) || el.type;
      return labelText(el) || clean(el.placeholder) || clean(el.title) || clean(el.alt) || clean(el.name);
    }
    if (el.isContentEditable) return clean(el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || el.title);
    return (
      clean(el.innerText) ||
      clean(el.title) ||
      clean(el.querySelector('img[alt]:not([alt=""])')?.alt) ||
      clean(el.querySelector('[aria-label]')?.getAttribute('aria-label')) ||
      clean(el.querySelector('svg title')?.textContent)
    );
  }

  const hints = (el) =>
    [el.autocomplete, el.name, el.id, el.getAttribute('aria-label'), el.placeholder, labelText(el)].filter(Boolean).join(' | ');

  function isSensitive(el) {
    if (!['input', 'textarea'].includes(el.localName)) return false;
    if (el.type === 'password') return true;
    if (NOT_TEXT_TYPES.has(el.type)) return false;
    return /passw(or)?d|passcode|\bcc-(number|csc|exp)|card.?(num|no\b)|credit.?card|debit.?card|\bcv[vc]2?\b|security.?code|one-time-code|\botp\b|\bssn\b|social.?security|\biban\b|routing.?num|account.?num/i
      .test(hints(el));
  }

  function isSearchLike(el) {
    if (el.type === 'search' || el.getAttribute('role') === 'searchbox' || el.closest?.('[role=search],search')) return true;
    return /search|query|\bfind\b|\|\s*q\s*\||^\s*q\s*(\||$)/i.test(hints(el)) || /\/search\b/.test(el.form?.getAttribute('action') || '');
  }

  function isInteractive(el, cs) {
    if (el.matches(SELECTOR)) return true;
    if (el.localName === 'label') {
      // Custom checkboxes hide the real input and style the label instead.
      const c = el.control;
      return Boolean(c && ['checkbox', 'radio'].includes(c.type) && getComputedStyle(c).display === 'none');
    }
    if (el.isContentEditable) return false; // inside an editor; the editor itself is listed
    if (cs.cursor !== 'pointer' || el === document.body) return false;
    const parent = el.parentElement;
    if (parent && getComputedStyle(parent).cursor === 'pointer') return false;
    return !el.querySelector(SELECTOR);
  }

  function isOnPage(el) {
    const r = el.getBoundingClientRect();
    if (el.localName === 'input') return true; // often visually hidden behind a styled label
    return r.width > 1 && r.height > 1 && r.right + scrollX > 0 && r.bottom + scrollY > 0;
  }

  function describe(el) {
    // For clicks on an icon or span, report the control that contains it.
    const target = composedClosest(el, SELECTOR) || el;
    const form = target.form || target.closest('form');
    const isSubmit = Boolean(form && ((target.localName === 'button' && target.type === 'submit') || (target.localName === 'input' && ['submit', 'image'].includes(target.type))));
    const formSearch = Boolean(form && (form.getAttribute('role') === 'search' || [...form.elements].some((e) => isSearchLike(e))));
    return {
      role: roleOf(target),
      name: cut(nameOf(target), 120),
      tag: target.localName,
      type: target.type || '',
      editable: isEditable(target),
      sensitive: isSensitive(target),
      searchLike: isSearchLike(target) || (isSubmit && formSearch),
      submitsForm: isSubmit,
      disabled: Boolean(target.disabled),
      domOnly: target.localName === 'select' || (target.localName === 'input' && DOM_ONLY_TYPES.has(target.type)),
      opaqueFrame: target.localName === 'iframe' || target.localName === 'frame',
    };
  }

  function stateOf(el) {
    const s = [];
    if (isSensitive(el)) s.push('private field: the user must fill this in');
    else if (el.localName === 'select') {
      const opts = [...el.options].map((o) => clean(o.text));
      s.push(`value=${quote(cut(clean(el.selectedOptions[0]?.text), 60))}`);
      s.push(`options: ${opts.slice(0, 25).map((o) => cut(o, 40)).join(' | ')}${opts.length > 25 ? ` … ${opts.length} total` : ''}`);
    } else if (['input', 'textarea'].includes(el.localName) && !['submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(el.type)) {
      if (el.value) s.push(`value=${quote(cut(clean(el.value), 120))}`);
    } else if (el.isContentEditable) {
      const t = clean(el.innerText);
      if (t) s.push(`value=${quote(cut(t, 200))}`);
    }
    const checked = el.control?.checked ?? (['checkbox', 'radio'].includes(el.type) ? el.checked : null) ?? el.getAttribute('aria-checked');
    if (checked === true || checked === 'true') s.push('checked');
    else if (checked === false || checked === 'false') s.push('not checked');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') s.push('disabled');
    if (el.hasAttribute('aria-expanded')) s.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-selected') === 'true') s.push('selected');
    return s.length ? ` (${s.join('; ')})` : '';
  }

  // ---- page outline ----

  function childrenOf(el) {
    const shadow = shadowOf(el);
    if (shadow) return shadow.childNodes;
    if (el.localName === 'slot') {
      const assigned = el.assignedNodes({ flatten: true });
      if (assigned.length) return assigned;
    }
    return el.childNodes;
  }

  /** A block whose content is only inline text, so it reads as one line. */
  function isTextBlock(el) {
    if (shadowOf(el) || el.querySelector(SELECTOR + ',img[alt],iframe,slot')) return false;
    const inner = el.querySelectorAll('*');
    if (!inner.length || inner.length > 60) return false;
    for (const c of inner) {
      const cs = getComputedStyle(c);
      if (c.localName.includes('-') || cs.cursor === 'pointer') return false;
      if (!cs.display.startsWith('inline') && cs.display !== 'none' && cs.display !== 'contents' && c.localName !== 'br') return false;
    }
    return true;
  }

  function outline(root, { interactiveOnly, prefix, maxChars, hrefs }) {
    const lines = [];
    let size = 0;
    let truncated = false;
    let nodes = 0;

    const emit = (depth, text) => {
      if (truncated) return;
      const line = '  '.repeat(Math.min(depth, 8)) + text;
      if (size + line.length > maxChars) {
        truncated = true;
        return;
      }
      size += line.length + 1;
      lines.push(line);
    };

    // `quiet` means the text was already reported by an ancestor; still look for controls.
    const walk = (node, depth, quiet) => {
      if (truncated) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const t = clean(node.data);
        if (t && !quiet && !interactiveOnly) emit(depth, cut(t, 1500));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has(node.localName) || node === host || node === marksHost) return;
      if (++nodes > 40000) {
        truncated = true;
        return;
      }
      const el = node;
      const cs = getComputedStyle(el);
      if (cs.display === 'none') return;
      const visible = cs.visibility === 'visible';

      if (el.localName === 'iframe') return;

      if (visible && isInteractive(el, cs)) {
        if (isOnPage(el)) {
          const name = cut(nameOf(el), 150);
          const href = hrefs && el.localName === 'a' ? ` → ${cut(el.href, 200)}` : '';
          emit(depth, `${roleOf(el)} ${quote(name)} [${prefix}${refOf(el)}]${stateOf(el)}${href}`);
        }
        if (!isEditable(el) && el.localName !== 'select') for (const c of childrenOf(el)) walk(c, depth + 1, true);
        return;
      }

      if (visible && !quiet && !interactiveOnly) {
        const heading = /^h([1-6])$/.exec(el.localName);
        if (heading) {
          emit(depth, `heading${heading[1]} ${quote(cut(clean(el.innerText), 300))}`);
          for (const c of childrenOf(el)) walk(c, depth + 1, true);
          return;
        }
        if (el.localName === 'img') {
          if (clean(el.alt)) emit(depth, `image ${quote(cut(clean(el.alt), 150))}`);
          return;
        }
        if (el.localName === 'tr') {
          emit(depth, 'row: ' + cut([...el.cells].map((c) => clean(c.innerText)).join(' | '), 800));
          for (const c of childrenOf(el)) walk(c, depth + 1, true);
          return;
        }
        if (isTextBlock(el)) {
          const t = clean(el.innerText);
          if (t) emit(depth, cut(t, 1500));
          return;
        }
      }

      let next = depth;
      const role = el.getAttribute('role');
      const landmark = LANDMARKS[el.localName] || (LANDMARK_ROLES.has(role) ? role : '');
      if (landmark && !quiet) {
        const label = clean(el.getAttribute('aria-label'));
        emit(depth, `${role && LANDMARK_ROLES.has(role) ? role : landmark}${label ? ' ' + quote(cut(label, 80)) : ''}:`);
        next = depth + 1;
      }
      for (const c of childrenOf(el)) walk(c, next, quiet);
    };

    walk(root, 0, false);
    return { lines, truncated };
  }

  function snapshot({ ref, prefix = '', interactiveOnly = false, maxChars = 15000 }) {
    const root = ref ? elOf(ref) : document.body;
    if (!root) return { error: ref ? 'stale' : 'empty' };
    const { lines, truncated } = outline(root, { interactiveOnly, prefix, maxChars, hrefs: false });
    const doc = document.scrollingElement || document.documentElement;
    return {
      url: location.href,
      title: document.title,
      text: lines.join('\n'),
      truncated,
      width: innerWidth,
      height: innerHeight,
      above: Math.round(doc.scrollTop),
      below: Math.max(0, Math.round(doc.scrollHeight - doc.scrollTop - innerHeight)),
    };
  }

  function find({ query, prefix = '' }) {
    const words = clean(query).toLowerCase().split(' ').filter((w) => w.length > 1 || /\d/.test(w));
    if (!words.length || !document.body) return [];
    const { lines } = outline(document.body, { interactiveOnly: false, prefix, maxChars: 2e6, hrefs: true });
    const phrase = clean(query).toLowerCase();
    return lines
      .map((line, i) => {
        const l = line.toLowerCase();
        const hits = words.filter((w) => l.includes(w)).length;
        const score = hits / words.length + (l.includes(phrase) ? 1 : 0) + (/\[(f\d+)?e\d+\]/.test(line) ? 0.2 : 0);
        return { line: cut(line.trim(), 400), i, score, hits };
      })
      .filter((m) => m.hits && m.hits >= words.length / 2)
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .slice(0, 20)
      .map(({ line, score }) => ({ line, score }));
  }

  function text() {
    const candidates = [...document.querySelectorAll('article,main,[role=main]')].sort((a, b) => b.innerText.length - a.innerText.length);
    const best = candidates[0]?.innerText.length > 400 ? candidates[0] : document.body;
    return (best?.innerText || '').replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n\s*/g, '\n\n').trim();
  }

  // ---- locating elements ----

  /** Offset of this frame in the top page, or null when a cross-origin parent hides it. */
  function frameOffset() {
    let x = 0;
    let y = 0;
    try {
      for (let w = window; w !== w.top; w = w.parent) {
        const f = w.frameElement;
        if (!f) return null;
        const r = f.getBoundingClientRect();
        x += r.left + f.clientLeft;
        y += r.top + f.clientTop;
      }
    } catch {
      return null;
    }
    return { x, y };
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && i < 20; i++) {
      const inner = shadowOf(el)?.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  const composedParent = (n) => n.assignedSlot || n.parentNode || n.host || null;

  function composedContains(a, b) {
    for (let n = b; n; n = composedParent(n)) if (n === a) return true;
    return false;
  }

  function composedClosest(el, selector) {
    for (let n = el; n; n = composedParent(n)) if (n.nodeType === 1 && n.matches(selector)) return n;
    return null;
  }

  async function locate({ ref, x, y }) {
    if (!ref) {
      const el = deepElementFromPoint(x, y);
      return el ? { x, y, info: describe(el), trusted: true } : { error: 'nothing' };
    }
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await sleep(60);

    const info = describe(el);
    let box = el;
    let rect = [...el.getClientRects()].find((r) => r.width > 1 && r.height > 1);
    const label = el.labels?.[0];
    if (label && (!rect || getComputedStyle(el).opacity === '0')) {
      box = label;
      rect = [...label.getClientRects()].find((r) => r.width > 1 && r.height > 1) || rect;
    }
    const offset = frameOffset();
    if (!rect || !offset) return { info, trusted: false }; // fall back to DOM events

    const ok = (hit) => hit && (composedContains(el, hit) || composedContains(box, hit) || (label && composedContains(label, hit)));
    let blocker = null;
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.2], [0.5, 0.8], [0.05, 0.5]]) {
      const px = rect.left + rect.width * fx;
      const py = rect.top + rect.height * fy;
      const hit = deepElementFromPoint(px, py);
      if (ok(hit)) return { x: px + offset.x, y: py + offset.y, info, trusted: true };
      blocker ||= hit;
    }
    // An ancestor on top means the element itself ignores the mouse; DOM events still work.
    if (!blocker || composedContains(blocker, el)) return { info, trusted: false };
    const b = describe(blocker);
    return { info, trusted: true, covered: `${b.role} ${quote(cut(b.name || blocker.id || blocker.localName, 60))}` };
  }

  function activeElement() {
    let el = document.activeElement;
    for (let inner; el && (inner = shadowOf(el)?.activeElement); ) el = inner;
    return el && el !== document.body && el !== document.documentElement ? el : null;
  }

  const focused = () => {
    const el = activeElement();
    return el ? { ...describe(el), value: isSensitive(el) ? '' : cut(clean(el.value ?? el.innerText ?? ''), 200) } : null;
  };

  function focusRef({ ref }) {
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    const a = activeElement();
    if (!a || !(composedContains(el, a) || composedContains(a, el))) el.focus();
    return { ok: true };
  }

  // ---- acting through the DOM (native widgets and cross-origin frames) ----

  function setNative(el, value) {
    const proto = { textarea: HTMLTextAreaElement, select: HTMLSelectElement }[el.localName] || HTMLInputElement;
    // Use the prototype setter so frameworks such as React notice the change.
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setValue({ ref, value }) {
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    if (isSensitive(el)) return { error: 'sensitive' };
    if (el.localName === 'select') {
      const want = clean(value).toLowerCase();
      const opts = [...el.options];
      const hit =
        opts.find((o) => clean(o.text).toLowerCase() === want) ||
        opts.find((o) => o.value.toLowerCase() === want) ||
        opts.find((o) => want && clean(o.text).toLowerCase().includes(want));
      if (!hit) return { error: `No such option. Options: ${opts.slice(0, 50).map((o) => clean(o.text)).join(' | ')}` };
      el.focus();
      if (el.multiple) {
        hit.selected = true;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } else setNative(el, hit.value);
      return { value: clean(hit.text) };
    }
    if (el.localName !== 'input' && el.localName !== 'textarea') return { error: 'This element has no value to set. Click it and pick from the list instead.' };
    el.focus();
    setNative(el, value);
    return el.value || !value ? { value: el.value } : { error: `The ${el.type} field did not accept "${value}". Use the format 2026-01-31 for dates and 14:30 for times.` };
  }

  function domClick({ ref }) {
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    el.focus?.();
    el.click();
    return { ok: true };
  }

  function domType({ ref, text: value, replace }) {
    const el = elOf(ref);
    if (!el) return { error: 'stale' };
    if (isSensitive(el)) return { error: 'sensitive' };
    el.focus();
    if (el.isContentEditable) {
      const sel = getSelection();
      sel.selectAllChildren(el);
      if (!replace) sel.collapseToEnd();
      document.execCommand('insertText', false, value);
    } else setNative(el, replace ? value : el.value + value);
    return { ok: true };
  }

  function scroll({ ref, direction, pages = 1 }) {
    let el = ref ? elOf(ref) : deepElementFromPoint(innerWidth / 2, innerHeight / 2);
    if (ref && !el) return { error: 'stale' };
    const horizontal = direction === 'left' || direction === 'right';
    const root = document.scrollingElement || document.documentElement;
    const canScroll = (n) => {
      if (n === root) return true;
      const o = getComputedStyle(n)[horizontal ? 'overflowX' : 'overflowY'];
      return /auto|scroll|overlay/.test(o) && (horizontal ? n.scrollWidth > n.clientWidth + 5 : n.scrollHeight > n.clientHeight + 5);
    };
    while (el && !(el.nodeType === 1 && canScroll(el))) el = composedParent(el);
    el ||= root;
    const page = (horizontal ? el.clientWidth : el === root ? innerHeight : el.clientHeight) * 0.85;
    const before = horizontal ? el.scrollLeft : el.scrollTop;
    const by = direction === 'top' ? -1e9 : direction === 'bottom' ? 1e9 : (direction === 'up' || direction === 'left' ? -1 : 1) * page * pages;
    el.scrollBy({ [horizontal ? 'left' : 'top']: by, behavior: 'instant' });
    const after = horizontal ? el.scrollLeft : el.scrollTop;
    const max = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    return { moved: Math.round(after - before), position: Math.round(after), max: Math.round(max), inner: el !== root };
  }

  // ---- overlay: glow, cursor, Stop, screenshot labels ----

  let ui = null;

  function buildOverlay() {
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        .glow{position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 2px #2a9d8f,inset 0 0 28px 4px #2a9d8f88;animation:p 2.4s ease-in-out infinite}
        @keyframes p{50%{opacity:.55}}
        .stop{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);pointer-events:auto;display:flex;align-items:center;gap:8px;
          font:500 13px system-ui,sans-serif;color:#fff;background:#1f1e1d;border:1px solid #ffffff2e;border-radius:999px;padding:9px 16px;cursor:pointer;box-shadow:0 4px 18px #0005}
        .stop:hover{background:#3a3937}
        .stop i{width:9px;height:9px;border-radius:2px;background:#fff}
        .cursor{position:fixed;left:0;top:0;width:22px;height:22px;pointer-events:none;opacity:0;transition:transform .22s ease-out,opacity .2s;filter:drop-shadow(0 1px 3px #0006)}
        @media (prefers-reduced-motion:reduce){.glow{animation:none}.cursor{transition:none}}
      </style>
      <div class="glow"></div>
      <svg class="cursor" viewBox="0 0 22 22"><path d="M3 2l15 7.5-6.6 2L8.8 18z" fill="#2a9d8f" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>
      <button class="stop" type="button"><i></i>Stop Rudder</button>`;
    ui = { stop: root.querySelector('.stop'), cursor: root.querySelector('.cursor') };
    ui.stop.addEventListener('click', (e) => {
      if (e.isTrusted) chrome.runtime.sendMessage({ type: 'rudder-stop' }).catch(() => {});
    });
  }

  function overlay({ show, passive, x, y }) {
    if (window !== window.top) return;
    if (show === false) {
      host?.remove();
      return;
    }
    if (show) {
      if (!host) buildOverlay();
      if (!host.isConnected) document.documentElement.append(host);
    }
    if (!host) return;
    // While the agent clicks, the Stop button must not catch that click.
    if (passive !== undefined) ui.stop.style.pointerEvents = passive ? 'none' : 'auto';
    if (x !== undefined) {
      ui.cursor.style.opacity = '1';
      ui.cursor.style.transform = `translate(${x - 3}px,${y - 2}px)`;
    }
  }

  /** Prepares for a screenshot: covers private fields (or all of a blocked frame), adds labels. */
  function mark({ labels, cover }) {
    unmark();
    if (host) host.style.display = 'none';
    marksHost = document.createElement('div');
    marksHost.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const root = marksHost.attachShadow({ mode: 'closed' });
    const css = document.createElement('style');
    css.textContent =
      '.m{position:fixed;background:#333}' +
      '.b{position:fixed;box-sizing:border-box;border:1.5px solid #d6336c}' +
      '.t{position:fixed;font:bold 11px/13px ui-monospace,Consolas,monospace;color:#fff;background:#d6336c;padding:0 3px;border-radius:2px;white-space:nowrap}';
    root.append(css);
    const mask = (r) => {
      const m = document.createElement('div');
      m.className = 'm';
      m.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
      root.append(m);
    };
    if (cover) mask({ left: 0, top: 0, width: innerWidth, height: innerHeight });
    let count = 0;
    const visit = (scope) => {
      for (const el of scope.querySelectorAll('*')) {
        const shadow = el !== host && shadowOf(el);
        if (shadow) visit(shadow);
        const r = el.getBoundingClientRect();
        if (el.value && isSensitive(el)) mask(r);
        if (!labels || count >= 150) continue;
        if (r.width < 6 || r.height < 6 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
        const cs = getComputedStyle(el);
        if (cs.visibility !== 'visible' || !isInteractive(el, cs)) continue;
        const hit = deepElementFromPoint(
          Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 2),
          Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 2),
        );
        if (!hit || !(composedContains(el, hit) || composedContains(hit, el))) continue;
        const box = document.createElement('div');
        box.className = 'b';
        box.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
        const tag = document.createElement('div');
        tag.className = 't';
        tag.textContent = refOf(el);
        tag.style.cssText = `left:${Math.max(0, r.left)}px;top:${Math.max(0, r.top - 13)}px`;
        root.append(box, tag);
        count++;
      }
    };
    visit(document);
    document.documentElement.append(marksHost);
    return count;
  }

  function unmark() {
    marksHost?.remove();
    marksHost = null;
    if (host) host.style.display = '';
  }

  globalThis.__rudder = {
    snapshot, find, text, locate, focused, focusRef, setValue, domClick, domType, scroll, overlay, mark, unmark,
    size: () => ({ width: innerWidth, height: innerHeight }),
  };
})();
