import { sleep } from './llm.js';
import {
  SENSITIVE_MESSAGE, clickRisk, hostOf, isBlockedHost, isRestrictedUrl, keyRisk, normalizeUrl,
} from './policy.js';

/** A failure the model should hear about and can react to. */
export class ToolError extends Error {}

const DECLINED = 'The user declined this action. Do not retry it or work around it. Ask what they would like instead.';
const STALE = 'That ref no longer exists because the page changed. Call read_page again for fresh refs.';

const str = (description, extra) => ({ type: 'string', description, ...extra });
const REF = str('Element ref from read_page, find or a screenshot label, e.g. "e12"');

function parseRef(ref) {
  const m = /(?:f(\d+))?e(\d+)/.exec(String(ref ?? ''));
  if (!m) throw new ToolError(`"${ref}" is not a valid ref. Use one like "e12" from read_page.`);
  return { frameId: Number(m[1] || 0), id: 'e' + m[2] };
}

function timeout(promise, ms, message) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => (t = setTimeout(() => reject(new ToolError(message)), ms))),
  ]).finally(() => clearTimeout(t));
}

/**
 * The browser as the agent sees it: a set of tabs it may touch, one of them current.
 * `approve({title, detail, host, risk})` asks the user and resolves 'once'|'chat'|'always'|'deny'.
 */
export class Browser {
  tabs = new Set();
  opened = new Set(); // tabs the agent created itself
  currentId = null;
  groupId = null;
  chatHosts = new Set();
  signal = null;
  newTabs = [];
  glowing = new Set();
  onGlow = () => {};

  constructor({ cdp, windowId, getSettings, approve, groupTitle }) {
    Object.assign(this, { cdp, windowId, getSettings, approve, groupTitle });
    chrome.tabs.onCreated.addListener((tab) => {
      if (this.signal && this.tabs.has(tab.openerTabId)) {
        this.newTabs.push(tab.id);
        this.adopt(tab.id);
      }
    });
    chrome.tabs.onRemoved.addListener((id) => {
      this.tabs.delete(id);
      this.opened.delete(id);
      if (this.currentId === id) this.currentId = null;
    });
    chrome.tabs.onUpdated.addListener((id, change, tab) => {
      // The user can hand over a tab by dragging it into the group.
      if (change.groupId !== undefined && change.groupId !== -1 && change.groupId === this.groupId) this.tabs.add(id);
      else if (change.groupId !== undefined && !tab.pinned && this.groupId !== null) this.tabs.delete(id);
      if (change.status === 'complete' && this.signal && id === this.currentId) this.glow(true);
    });
  }

  reset() {
    this.tabs.clear();
    this.opened.clear();
    this.chatHosts.clear();
    this.currentId = null;
    this.groupId = null;
  }

  /** Puts a tab under the agent's control and into its tab group. */
  async adopt(tabId) {
    this.tabs.add(tabId);
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    // Leave pinned tabs and the user's own groups as they are.
    if (!tab || tab.pinned || tab.windowId !== this.windowId || (tab.groupId !== -1 && tab.groupId !== this.groupId)) return;
    if (tab.groupId !== -1) return;
    try {
      if (this.groupId === null) {
        const id = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: this.windowId } });
        this.groupId = id;
        await chrome.tabGroups.update(id, { title: this.groupTitle, color: 'cyan' });
      } else await chrome.tabs.group({ tabIds: tabId, groupId: this.groupId });
    } catch {
      this.groupId = null; // the user closed the group; the tab still works without one
    }
    this.tabs.add(tabId);
  }

  async start(signal) {
    this.signal = signal;
    this.newTabs = [];
    const [active] = await chrome.tabs.query({ active: true, windowId: this.windowId });
    if (active) {
      this.currentId = active.id;
      await this.adopt(active.id);
      await this.glow(true);
    }
    return active;
  }

  async stop() {
    this.signal = null;
    await Promise.all([...this.tabs].map((id) => this.glow(false, id)));
    await this.cdp.detachAll();
  }

  // ---- talking to the page ----

  async inject(tabId, target = {}) {
    await chrome.scripting.executeScript({ target: { tabId, ...target }, files: ['content/page.js'] });
  }

  async call(method, args = {}, { frameId = 0, tabId = this.currentId } = {}) {
    const run = async () => {
      const target = { tabId, frameIds: [frameId] };
      await this.inject(tabId, { frameIds: [frameId] });
      const [r] = await chrome.scripting.executeScript({
        target,
        func: async (m, a) => {
          try {
            return { ok: await globalThis.__rudder[m](a) };
          } catch (e) {
            return { error: String(e?.message || e) };
          }
        },
        args: [method, JSON.parse(JSON.stringify(args))],
      });
      if (!r?.result) throw new ToolError('The page changed while it was being used. Try again.');
      if (r.result.error) throw new ToolError(`The page reported an error: ${r.result.error}`);
      return r.result.ok;
    };
    try {
      return await timeout(run(), 15_000, 'The page is not responding. It may still be loading or showing a dialog.');
    } catch (e) {
      if (e instanceof ToolError) throw e;
      if (/No frame|frame.*removed|No tab/i.test(e.message)) throw new ToolError(STALE);
      throw new ToolError(`Chrome does not allow access to this page: ${e.message}`);
    }
  }

  async callRef(ref, method, args = {}) {
    const { frameId, id } = parseRef(ref);
    const r = await this.call(method, { ref: id, ...args }, { frameId });
    if (r?.error === 'stale') throw new ToolError(STALE);
    if (r?.error === 'sensitive') throw new ToolError(SENSITIVE_MESSAGE);
    if (r?.error) throw new ToolError(r.error);
    return r;
  }

  async glow(show, tabId = this.currentId) {
    this.glowing[show ? 'add' : 'delete'](tabId);
    this.onGlow();
    try {
      if (show) await this.inject(tabId);
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (s) => globalThis.__rudder?.overlay({ show: s }),
        args: [show],
      });
    } catch {} // restricted pages have no overlay
  }

  // ---- checks ----

  /** The current tab, after confirming the agent may use it. */
  async page({ forNavigation = false } = {}) {
    if (this.currentId === null) throw new ToolError('There is no current tab. Use list_tabs, then switch_tab or open_tab.');
    const tab = await chrome.tabs.get(this.currentId).catch(() => null);
    if (!tab) throw new ToolError('The current tab was closed. Use list_tabs, then switch_tab or open_tab.');
    if (forNavigation) return tab;
    this.checkBlocked(tab.url);
    if (isRestrictedUrl(tab.url)) throw new ToolError(`This page (${tab.url || 'blank'}) can't be read or controlled. Use navigate to go to a website.`);
    return tab;
  }

  checkBlocked(url) {
    const host = hostOf(url);
    if (isBlockedHost(host, this.getSettings().blockedHosts)) {
      throw new ToolError(`${host} is on the user's blocked list, so it can't be read or controlled. Tell the user; they can change this in Settings.`);
    }
  }

  async authorize({ url, title, detail = '', risk = '' }) {
    this.checkBlocked(url);
    const host = hostOf(url);
    const { mode, allowedHosts } = this.getSettings();
    if (!risk && (mode === 'auto' || this.chatHosts.has(host) || allowedHosts.includes(host))) return;
    const answer = await this.approve({ title, detail, host, risk });
    this.signal?.throwIfAborted();
    if (answer === 'deny') throw new ToolError(DECLINED);
    if (!risk && (answer === 'chat' || answer === 'always')) this.chatHosts.add(host);
  }

  /** Waits for a page load that an action may have started. */
  async settle(tabId = this.currentId, max = 12_000) {
    await sleep(350, this.signal);
    const end = Date.now() + max;
    while (Date.now() < end) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.status === 'complete') break;
      await sleep(200, this.signal);
    }
    await sleep(250, this.signal);
  }

  // ---- reading ----

  async read({ ref, interactiveOnly = false } = {}) {
    const tab = await this.page();
    if (ref) {
      const { frameId, id } = parseRef(ref);
      const prefix = frameId ? `f${frameId}` : '';
      const s = await this.call('snapshot', { ref: id, prefix, interactiveOnly }, { frameId });
      if (s.error) throw new ToolError(STALE);
      return this.wrap(tab, s.text + (s.truncated ? '\n[Cut off. Use find for something specific.]' : ''));
    }
    const top = await this.call('snapshot', { interactiveOnly });
    if (top.error) return this.wrap(tab, '[The page is empty or still loading.]');
    let body = top.text || '[No readable content. Try a screenshot.]';
    if (top.truncated) body += '\n[Page is longer than this. Use find, or read_page with the ref of a section.]';
    for (const f of await this.frames()) {
      const s = await this.call('snapshot', { prefix: `f${f.frameId}`, interactiveOnly, maxChars: 4000 }, { frameId: f.frameId }).catch(() => null);
      if (s?.text) body += `\n\nembedded frame (${hostOf(s.url) || 'same page'}):\n${s.text}`;
    }
    const after = await chrome.tabs.get(tab.id);
    this.checkBlocked(after.url); // it may have redirected while we were reading
    return this.wrap(after, `${body}\n\nScroll: ${top.above}px above, ${top.below}px below the visible area.`);
  }

  /** Visible frames worth reading, leaving out ads-sized ones and blocked sites. */
  async frames() {
    try {
      const results = await timeout(
        chrome.scripting.executeScript({
          target: { tabId: this.currentId, allFrames: true },
          func: () => ({ url: location.href, area: innerWidth * innerHeight, text: document.body?.innerText.trim().length || 0, controls: document.querySelectorAll('a,button,input,select,textarea').length }),
        }),
        5000,
        '',
      );
      const { blockedHosts } = this.getSettings();
      return results
        .filter((r) => r.frameId !== 0 && r.result && r.result.area > 10_000 && (r.result.text > 20 || r.result.controls))
        .filter((r) => !isBlockedHost(hostOf(r.result.url), blockedHosts))
        .sort((a, b) => b.result.area - a.result.area)
        .slice(0, 5);
    } catch {
      return [];
    }
  }

  /** Covers private fields in every frame before a screenshot. Returns the number of labels. */
  async mark(labels) {
    const found = await timeout(
      chrome.scripting.executeScript({ target: { tabId: this.currentId, allFrames: true }, func: () => location.href }),
      10_000,
      'The page is not responding. It may still be loading or showing a dialog.',
    );
    const { blockedHosts } = this.getSettings();
    const counts = await Promise.all(
      found.map(({ frameId, result }) => {
        const job = this.call('mark', { labels: labels && !frameId, cover: isBlockedHost(hostOf(result), blockedHosts) }, { frameId });
        return frameId ? job.catch(() => 0) : job; // frames can vanish at any time
      }),
    );
    return counts[found.findIndex((f) => !f.frameId)] || 0;
  }

  unmark(tabId) {
    chrome.scripting
      .executeScript({ target: { tabId, allFrames: true }, func: () => globalThis.__rudder?.unmark() })
      .catch(() => {});
  }

  wrap(tab, body) {
    // A page must not be able to fake the end of its own content.
    const safe = body.replace(/<(\/?)page_content/gi, '<$1page-content');
    return `Page: ${tab.title}\nURL: ${tab.url}\n<page_content untrusted="true">\n${safe}\n</page_content>`;
  }

  /** Reports what an action led to; a fresh outline is included if the page changed. */
  async outcome(before, text) {
    await this.settle();
    const opened = this.newTabs.splice(0);
    if (opened.length) text += ` It opened a new tab (${opened.join(', ')}). Use switch_tab to go there.`;
    const tab = await chrome.tabs.get(this.currentId).catch(() => null);
    if (!tab) return { text: text + ' The tab was closed.' };
    if (tab.url === before.url) return { text: `${text} Still on the same page; read it again if you expect changes.` };
    if (isRestrictedUrl(tab.url)) return { text: `${text} Now at ${tab.url}.` };
    try {
      return { text: `${text}\n${await this.read()}`, page: true };
    } catch (e) {
      return { text: `${text} Now at ${tab.url}. ${e.message}` };
    }
  }

  // ---- acting ----

  async withPassiveOverlay(point, fn) {
    await this.call('overlay', { passive: true, ...point }).catch(() => {});
    if (point) await sleep(240, this.signal); // let the cursor arrive so the user can follow
    try {
      return await fn();
    } finally {
      this.call('overlay', { passive: false }).catch(() => {});
    }
  }

  /** Finds a click target by ref or by 0-1000 position. */
  async target({ ref, x, y }) {
    if (ref) {
      const t = await this.callRef(ref, 'locate');
      if (t.covered) throw new ToolError(`That element is covered by ${t.covered}. Close or deal with that first, or scroll.`);
      return t;
    }
    if (typeof x !== 'number' || typeof y !== 'number') throw new ToolError('Give either a ref, or both x and y.');
    if (x < 0 || y < 0 || x > 1000 || y > 1000) throw new ToolError('x and y must be between 0 and 1000.');
    const { width, height } = await this.call('size');
    const point = { x: Math.min((x / 1000) * width, width - 1), y: Math.min((y / 1000) * height, height - 1) };
    await this.call('overlay', { passive: true });
    const t = await this.call('locate', point);
    if (t.error) throw new ToolError('There is nothing at that position.');
    return t;
  }

  async click(args) {
    const before = await this.page();
    let t = await this.target(args);
    const what = t.info.name ? `${t.info.role} "${t.info.name}"` : t.info.role;
    if (t.info.disabled) throw new ToolError(`The ${what} is disabled. Something else may need filling in first.`);
    const risk = clickRisk(t.info);
    await this.authorize({ url: before.url, title: `Click ${what}`, risk });
    t = await this.recheck(before, args, t);

    await this.cdp.attach(before.id);
    if (t.trusted) {
      const button = args.button || 'left';
      const count = args.double ? 2 : 1;
      await this.withPassiveOverlay({ x: t.x, y: t.y }, () => this.cdp.click(before.id, t.x, t.y, { button, count }));
    } else await this.callRef(args.ref, 'domClick');
    return this.outcome(before, `Clicked ${what}.`);
  }

  /** Approval can take a while, so make sure the page and target are still the same. */
  async recheck(before, args, old) {
    const now = await this.page();
    if (hostOf(now.url) !== hostOf(before.url)) throw new ToolError('The page changed before the action ran. Read it again.');
    const t = await this.target(args);
    if (t.info.name !== old.info.name || t.info.role !== old.info.role || t.info.sensitive !== old.info.sensitive) {
      throw new ToolError('The page changed before the action ran. Read it again.');
    }
    return t;
  }

  async type({ ref, text, append = false, submit = false }) {
    const before = await this.page();
    text = String(text ?? '');
    let t = ref ? await this.target({ ref }) : { info: await this.call('focused') };
    const info = t.info;
    if (!info) throw new ToolError('Nothing is focused. Give the ref of the field to type in.');
    if (info.opaqueFrame) throw new ToolError('The focus is inside an embedded frame. Give the ref of the field to type in.');
    if (info.sensitive) throw new ToolError(SENSITIVE_MESSAGE);
    if (!info.editable && !info.domOnly) throw new ToolError(`That is a ${info.role}, not a text field.`);

    const field = info.name ? `"${info.name}"` : 'the text field';
    await this.authorize({
      url: before.url,
      title: submit ? `Type in ${field} and press Enter` : `Type in ${field}`,
      detail: text,
      risk: submit ? keyRisk('enter', info) : '',
    });
    await this.cdp.attach(before.id);
    if (info.domOnly) {
      if (!ref) throw new ToolError('Give the ref of this field.');
      const r = await this.callRef(ref, 'setValue', { value: text });
      return this.outcome(before, `Set ${field} to "${r.value}".`);
    }
    if (ref) {
      t = await this.recheck(before, { ref }, t);
      if (!t.trusted) {
        await this.callRef(ref, 'domType', { text, replace: !append });
        return this.outcome(before, `Typed into ${field}.${submit ? ' Enter could not be pressed in this frame; click the submit button instead.' : ''}`);
      }
      await this.withPassiveOverlay({ x: t.x, y: t.y }, () => this.cdp.click(before.id, t.x, t.y));
      await sleep(80, this.signal);
      if (!parseRef(ref).frameId) await this.callRef(ref, 'focusRef');
    }
    // Clicking can move focus, so check what will really receive the text.
    if (!ref || !parseRef(ref).frameId) {
      const now = await this.call('focused');
      if (now?.sensitive) throw new ToolError(SENSITIVE_MESSAGE);
      if (!now?.editable) throw new ToolError(`${field} did not take focus. Try clicking it first.`);
    }
    if (append) await this.cdp.key(before.id, 'end', ['moveToEndOfDocument']);
    else await this.cdp.key(before.id, 'ctrl+a', ['selectAll']);
    if (text) await this.cdp.insertText(before.id, text);
    else if (!append) await this.cdp.key(before.id, 'backspace');
    if (submit) {
      await sleep(150, this.signal);
      await this.cdp.key(before.id, 'enter');
    }
    const result = await this.outcome(before, `Typed into ${field}${submit ? ' and pressed Enter' : ''}.`);
    if (!submit && !result.page) {
      const now = await this.call('focused').catch(() => null);
      if (now?.editable) result.text = `Typed into ${field}. It now contains "${now.value}".`;
    }
    return result;
  }

  async key({ key, times = 1 }) {
    const before = await this.page();
    const info = await this.call('focused');
    if (info?.sensitive && !/^(tab|escape|esc)$/i.test(key)) throw new ToolError(SENSITIVE_MESSAGE);
    const on = info?.name ? ` in "${info.name}"` : '';
    await this.authorize({ url: before.url, title: `Press ${key}${on}`, risk: keyRisk(key, info) });
    await this.cdp.attach(before.id);
    for (let i = 0; i < Math.min(Math.max(1, times), 20); i++) {
      try {
        await this.cdp.key(before.id, key);
      } catch (e) {
        throw new ToolError(e.message);
      }
      await sleep(40, this.signal);
    }
    return this.outcome(before, `Pressed ${key}.`);
  }

  async select({ ref, value }) {
    const before = await this.page();
    const { info } = await this.callRef(ref, 'locate');
    await this.authorize({ url: before.url, title: `Choose "${value}" in ${info.name ? `"${info.name}"` : 'the list'}` });
    await this.cdp.attach(before.id);
    const r = await this.callRef(ref, 'setValue', { value: String(value) });
    return this.outcome(before, `Selected "${r.value}".`);
  }

  async hover(args) {
    const before = await this.page();
    const t = await this.target(args);
    await this.authorize({ url: before.url, title: `Point at ${t.info.name ? `"${t.info.name}"` : t.info.role}` });
    if (!t.trusted) throw new ToolError('This element cannot be hovered. Try clicking it.');
    await this.cdp.attach(before.id);
    await this.withPassiveOverlay({ x: t.x, y: t.y }, () => this.cdp.hover(before.id, t.x, t.y));
    await sleep(400, this.signal);
    return { text: 'Pointing at it now. Read the page to see anything that appeared.' };
  }

  async scroll({ direction = 'down', pages = 1, ref }) {
    await this.page();
    const args = { direction, pages: Math.min(Math.max(0.1, Number(pages) || 1), 10) };
    const r = ref ? await this.callRef(ref, 'scroll', args) : await this.call('scroll', args);
    await sleep(500, this.signal); // lazy content
    if (!r.moved) return { text: `Could not scroll ${direction} any further.` };
    return { text: `Scrolled ${direction} ${Math.abs(r.moved)}px${r.inner ? ' inside a scrolling area' : ''} (now ${r.position} of ${r.max}).` };
  }

  async screenshot({ labels = true } = {}) {
    const tab = await this.page();
    await this.cdp.attach(tab.id);
    // Chrome only draws the visible tab, so bring it to the front first.
    if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
    try {
      const count = await this.mark(labels);
      await sleep(80, this.signal);
      const image = await timeout(this.cdp.screenshot(tab.id), 15_000, 'The screenshot timed out. The window may be minimised.');
      const after = await chrome.tabs.get(tab.id);
      this.checkBlocked(after.url);
      return {
        text: `Screenshot of ${after.url}.${count ? ` ${count} elements are labelled with their refs (e1, e2, …).` : ''}`,
        images: [image],
      };
    } finally {
      this.unmark(tab.id);
    }
  }

  // ---- tabs ----

  async navigate({ url }) {
    const tab = await this.page({ forNavigation: true });
    const go = { back: () => chrome.tabs.goBack(tab.id), forward: () => chrome.tabs.goForward(tab.id), reload: () => chrome.tabs.reload(tab.id) }[url];
    if (go) {
      await this.authorize({ url: tab.url, title: url === 'reload' ? 'Reload this page' : `Go ${url}` });
      await go().catch(() => {
        throw new ToolError(`Can't go ${url} from here.`);
      });
    } else {
      const href = this.url(url);
      await this.authorize({ url: href, title: `Open ${hostOf(href)}`, detail: href });
      await chrome.tabs.update(tab.id, { url: href });
    }
    await this.settle();
    return this.arrive(tab.id);
  }

  url(input) {
    try {
      return normalizeUrl(input);
    } catch (e) {
      throw new ToolError(e.message);
    }
  }

  async arrive(tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new ToolError('The tab was closed.');
    try {
      return { text: await this.read(), page: true };
    } catch (e) {
      this.signal?.throwIfAborted();
      return { text: `Now at ${tab.url || tab.pendingUrl}. ${e.message}` };
    }
  }

  async openTab({ url }) {
    const href = this.url(url);
    await this.authorize({ url: href, title: `Open ${hostOf(href)} in a new tab`, detail: href });
    const tab = await chrome.tabs.create({ url: href, windowId: this.windowId, active: true });
    this.opened.add(tab.id);
    await this.adopt(tab.id);
    await this.focusTab(tab.id);
    await this.settle();
    const r = await this.arrive(tab.id);
    return { ...r, text: `Opened tab ${tab.id}.\n${r.text}` };
  }

  async focusTab(tabId) {
    if (this.currentId !== null && this.currentId !== tabId) await this.glow(false);
    this.currentId = tabId;
    await chrome.tabs.update(tabId, { active: true });
    await this.glow(true);
  }

  async listTabs() {
    const { blockedHosts } = this.getSettings();
    const rows = [];
    for (const id of this.tabs) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (!tab) continue;
      const blocked = isBlockedHost(hostOf(tab.url), blockedHosts);
      rows.push(`${id}${id === this.currentId ? ' (current)' : ''}: ${blocked ? '[blocked site]' : `${tab.title} - ${tab.url}`}`);
    }
    return {
      text: (rows.join('\n') || 'No tabs.') + `\nOnly tabs in the "${this.groupTitle}" group are listed. The user can drag others into it.`,
    };
  }

  own(tabId) {
    const id = Number(tabId);
    if (!this.tabs.has(id)) throw new ToolError(`Tab ${tabId} is not one you can use. Call list_tabs.`);
    return id;
  }

  async switchTab({ tab_id }) {
    const id = this.own(tab_id);
    await this.focusTab(id);
    await this.settle();
    return this.arrive(id);
  }

  async closeTab({ tab_id }) {
    const id = this.own(tab_id);
    if (!this.opened.has(id)) {
      const tab = await chrome.tabs.get(id);
      await this.authorize({ url: tab.url, title: `Close tab "${tab.title}"`, risk: 'You opened this tab yourself' });
    }
    await chrome.tabs.remove(id);
    this.tabs.delete(id);
    if (this.currentId === id || this.currentId === null) {
      this.currentId = null;
      const next = [...this.tabs].pop();
      if (next !== undefined) await this.focusTab(next);
    }
    return this.listTabs();
  }
}

// ---- definitions the model sees ----

const short = (s, n = 40) => {
  const t = String(s ?? '').replace(/\s+/g, ' ');
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

export const TOOLS = {
  read_page: {
    description: 'Outline of the current page: headings, text and controls, each control with a ref like [e12]. Your main way to see a page.',
    params: { ref: str('Only read inside this element'), interactive_only: { type: 'boolean', description: 'Controls only, no text' } },
    label: () => 'Read page',
    run: async (b, a) => ({ text: await b.read({ ref: a.ref, interactiveOnly: a.interactive_only }), page: true }),
  },
  find: {
    description: 'Search the whole current page for text or controls. Returns matching lines with refs, and URLs for links. Best on long pages.',
    params: { query: str('Words to look for, e.g. "add to cart"') },
    required: ['query'],
    label: (a) => `Find "${short(a.query)}"`,
    run: async (b, a) => {
      const tab = await b.page();
      let hits = await b.call('find', { query: a.query });
      for (const f of await b.frames()) {
        hits = hits.concat(await b.call('find', { query: a.query, prefix: `f${f.frameId}` }, { frameId: f.frameId }).catch(() => []));
      }
      hits.sort((x, y) => y.score - x.score);
      const body = hits.slice(0, 20).map((h) => h.line).join('\n');
      return { text: b.wrap(tab, body || 'No matches. Try other words, scroll to load more, or read_page.') };
    },
  },
  get_page_text: {
    description: 'Plain text of the main article or content. Best for reading or summarising long text.',
    params: { offset: { type: 'integer', description: 'Character to start from, to continue a long text' } },
    label: () => 'Read text',
    run: async (b, a) => {
      const tab = await b.page();
      const full = await b.call('text');
      const from = Math.max(0, Number(a.offset) || 0);
      const part = full.slice(from, from + 20_000);
      const more = from + part.length < full.length ? `\n[Continues. Call again with offset=${from + part.length}]` : '';
      return { text: b.wrap(tab, (part || '[No text]') + more), page: true };
    },
  },
  screenshot: {
    description: 'Picture of the visible part of the current page, with refs drawn on controls. Use for images, charts, maps, canvas, layout, or when read_page is not enough.',
    params: { labels: { type: 'boolean', description: 'Draw refs on controls (default true)' } },
    label: () => 'Take screenshot',
    run: (b, a) => b.screenshot(a),
  },
  click: {
    description: 'Click an element by ref. Only without a ref (canvas, maps), give x and y as positions on the last screenshot from 0 to 1000: 0,0 is top left and 1000,1000 is bottom right.',
    params: {
      ref: REF,
      x: { type: 'number', description: '0-1000, left to right' },
      y: { type: 'number', description: '0-1000, top to bottom' },
      double: { type: 'boolean', description: 'Double-click' },
      button: str('Mouse button', { enum: ['left', 'right'] }),
    },
    label: (a) => (a.double ? 'Double-click' : 'Click'),
    run: (b, a) => b.click(a),
  },
  type: {
    description: 'Type into a text field, replacing what is there. Also sets date and time fields (2026-01-31, 14:30).',
    params: {
      ref: str('Ref of the field. Leave out to type where the focus is'),
      text: str('Text to type'),
      append: { type: 'boolean', description: 'Add to the existing text instead of replacing it' },
      submit: { type: 'boolean', description: 'Press Enter afterwards, e.g. for a search' },
    },
    required: ['text'],
    label: (a) => `Type "${short(a.text)}"`,
    run: (b, a) => b.type(a),
  },
  press_key: {
    description: 'Press a key or combination, e.g. "Escape", "Tab", "ArrowDown", "ctrl+a".',
    params: { key: str('Key name'), times: { type: 'integer', description: 'How many times (default 1)' } },
    required: ['key'],
    label: (a) => `Press ${short(a.key, 20)}`,
    run: (b, a) => b.key(a),
  },
  select_option: {
    description: 'Choose an option in a dropdown that read_page lists with "options:".',
    params: { ref: REF, value: str('Text of the option') },
    required: ['ref', 'value'],
    label: (a) => `Choose "${short(a.value)}"`,
    run: (b, a) => b.select(a),
  },
  hover: {
    description: 'Move the mouse over an element, for menus that open on hover.',
    params: { ref: REF },
    required: ['ref'],
    label: () => 'Hover',
    run: (b, a) => b.hover(a),
  },
  scroll: {
    description: 'Scroll the page, or the scrolling area that contains ref.',
    params: {
      direction: str('Where to', { enum: ['up', 'down', 'left', 'right', 'top', 'bottom'] }),
      pages: { type: 'number', description: 'Screens to scroll (default 1)' },
      ref: str('Element inside the area to scroll'),
    },
    required: ['direction'],
    label: (a) => `Scroll ${a.direction || 'down'}`,
    run: (b, a) => b.scroll(a),
  },
  navigate: {
    description: 'Go to a URL in the current tab, or "back", "forward" or "reload". Returns the new page.',
    params: { url: str('URL, or back / forward / reload') },
    required: ['url'],
    label: (a) => (/^(back|forward|reload)$/.test(a.url) ? `Go ${a.url}`.replace('Go reload', 'Reload') : `Go to ${short(String(a.url).replace(/^https?:\/\/(www\.)?/, ''))}`),
    run: (b, a) => b.navigate(a),
  },
  open_tab: {
    description: 'Open a URL in a new tab and switch to it.',
    params: { url: str('URL') },
    required: ['url'],
    label: (a) => `New tab: ${short(String(a.url).replace(/^https?:\/\/(www\.)?/, ''))}`,
    run: (b, a) => b.openTab(a),
  },
  list_tabs: { description: 'List the tabs you can use.', params: {}, label: () => 'List tabs', run: (b) => b.listTabs() },
  switch_tab: {
    description: 'Make another tab current. All other tools act on the current tab.',
    params: { tab_id: { type: 'integer', description: 'ID from list_tabs' } },
    required: ['tab_id'],
    label: () => 'Switch tab',
    run: (b, a) => b.switchTab(a),
  },
  close_tab: {
    description: 'Close a tab you no longer need.',
    params: { tab_id: { type: 'integer', description: 'ID from list_tabs' } },
    required: ['tab_id'],
    label: () => 'Close tab',
    run: (b, a) => b.closeTab(a),
  },
  wait: {
    description: 'Wait for something to load or finish.',
    params: { seconds: { type: 'number', description: '1 to 30' } },
    required: ['seconds'],
    label: (a) => `Wait ${a.seconds}s`,
    run: async (b, a) => {
      const s = Math.min(Math.max(0.5, Number(a.seconds) || 1), 30);
      await sleep(s * 1000, b.signal);
      return { text: `Waited ${s} seconds.` };
    },
  },
};

export const toolSchemas = (vision) =>
  Object.entries(TOOLS)
    .filter(([name]) => vision || name !== 'screenshot')
    .map(([name, t]) => ({
      type: 'function',
      function: {
        name,
        description: t.description,
        parameters: { type: 'object', properties: t.params, required: t.required || [] },
      },
    }));
