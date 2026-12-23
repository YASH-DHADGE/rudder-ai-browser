import { Agent } from './lib/agent.js';
import { Cdp } from './lib/cdp.js';
import {
  APP_NAME, DEFAULT_BLOCKED, PROVIDERS, baseUrlFor, isChatModel, isConfigured, loadSettings, pickDefaultModel, saveSettings,
} from './lib/config.js';
import { friendlyError, listModels } from './lib/llm.js';
import { renderMarkdown } from './lib/markdown.js';
import { hostOf, isBlockedHost } from './lib/policy.js';
import { Browser, TOOLS } from './lib/tools.js';

const $ = (id) => document.getElementById(id);

// ---- small DOM helpers ----

function h(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n) n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return n;
}

const ICONS = {
  back: 'M10 3 5 8l5 5',
  new: 'M8 3v10M3 8h10',
  history: 'M8 4.5V8l2.5 1.5M2.5 8a5.5 5.5 0 1 0 1.7-4M2.5 2.5V5H5',
  settings: 'M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7M10.5 3v3M5.5 10v3',
  send: 'M8 13V3M3.5 7.5 8 3l4.5 4.5',
  stop: 'M4.5 4.5h7v7h-7z',
  chev: 'M6 3.5 10.5 8 6 12.5',
  down: 'M4 6l4 4 4-4',
  check: 'M3 8.5 6.5 12 13 4.5',
  trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 8.5h6l.5-8.5',
  hand: 'M5 8.5V4a1 1 0 0 1 2 0v3.5V3a1 1 0 0 1 2 0v4.5V4a1 1 0 0 1 2 0v5.5a4 4 0 0 1-7.4 2L2.8 9.3a1 1 0 0 1 1.6-1.1z',
  bolt: 'M9 2 3.5 9H8l-1 5 5.5-7H8z',
  read: 'M3 3.5h10M3 6.5h10M3 9.5h10M3 12.5h6',
  look: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5 14 14',
  image: 'M2.5 3.5h11v9h-11zM2.5 11l3.5-3 2.5 2 2-1.5 3 2.5',
  click: 'M4 3l9 4.5-3.8 1.2L8 12.5z',
  type: 'M3 4h10M8 4v8.5M6 12.5h4',
  scroll: 'M8 2.5v11M5 5.5l3-3 3 3M5 10.5l3 3 3-3',
  globe: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12zM2 8h12M8 2c2.2 2 2.2 10 0 12M8 2c-2.2 2-2.2 10 0 12',
  tab: 'M2 12.5V5l1.5-1.5H7L8 5h6v7.5z',
  wait: 'M8 4.5V8l2.5 1.5M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12z',
};
const TOOL_ICONS = {
  read_page: 'read', get_page_text: 'read', find: 'look', screenshot: 'image', click: 'click', hover: 'click', type: 'type',
  press_key: 'type', select_option: 'click', scroll: 'scroll', navigate: 'globe', open_tab: 'tab', list_tabs: 'tab', switch_tab: 'tab',
  close_tab: 'tab', wait: 'wait',
};

function icon(name, size = 16) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 16 16', width: size, height: size, fill: name === 'stop' ? 'currentColor' : 'none', stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

for (const id of ['back', 'new', 'history', 'settings']) $(id).append(icon(id));

// ---- state ----

let settings = await loadSettings();
// `?window=` lets the panel run in its own window, which the end-to-end tests use.
const windowId = Number(new URLSearchParams(location.search).get('window')) || (await chrome.windows.getCurrent()).id;
let chatId = crypto.randomUUID();
let chatTitle = '';
let tokens = 0;

const save = () => saveSettings(settings);
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.settings) return; // another window's panel may have changed it
  settings = await loadSettings();
  renderPills();
});

// ---- approvals ----

let settleApproval = null;
let running = Promise.resolve();

/** Shows a card above the composer and resolves with the chosen value. */
function ask({ title, where, risk, detail, options, cancelValue }) {
  return new Promise((resolve) => {
    const box = $('approval');
    const finish = (value) => {
      if (settleApproval !== finish) return;
      settleApproval = null;
      box.hidden = true;
      resolve(value);
    };
    finish.cancel = () => finish(cancelValue);
    settleApproval?.cancel();
    settleApproval = finish;
    const parts = [
      h('h3', {}, title),
      where && h('p', { class: 'where' }, where),
      risk && h('p', { class: 'risk' }, `${risk}.`),
      detail && h('pre', {}, detail),
      h('div', { class: 'actions' }, ...options.map(([value, text, primary]) => h('button', { class: `btn${primary ? ' primary' : ''}`, type: 'button', onclick: () => finish(value) }, text))),
    ];
    box.replaceChildren(...parts.filter(Boolean));
    box.hidden = false;
    toBottom();
  });
}

async function approve({ title, detail, host, risk }) {
  const answer = await ask({
    title,
    where: host && `on ${host}`,
    risk,
    detail,
    cancelValue: 'deny',
    options: risk
      ? [['once', 'Allow this time', true], ['deny', 'Decline']]
      : [['chat', `Allow ${host} for this chat`, true], ['once', 'Allow this time only'], ['always', `Always allow ${host}`], ['deny', 'Decline']],
  });
  if (answer === 'always' && !settings.allowedHosts.includes(host)) {
    settings.allowedHosts.push(host);
    await save();
  }
  return answer;
}

// ---- agent ----

const cdp = new Cdp();
const browser = new Browser({ cdp, windowId, getSettings: () => settings, approve, groupTitle: APP_NAME });
const agent = new Agent({ browser, getSettings: () => settings, emit: onEvent });

let port = null;
function connect() {
  port = chrome.runtime.connect({ name: 'panel' });
  port.onDisconnect.addListener(() => {
    port = null;
    if (agent.running) report();
  });
}
/** Tells the background script what to clean up if this panel is closed. */
function report() {
  if (!port) connect();
  port.postMessage({ attached: [...cdp.attached], glowing: [...browser.glowing] });
}
cdp.onChange = report;
browser.onGlow = report;
cdp.onCancelled = () => agent.stop();
cdp.onDialog = async ({ kind, message, defaultPrompt }) => {
  if (kind === 'alert') {
    note(`The page said: ${message}`);
    return { accept: true };
  }
  const leaving = kind === 'beforeunload';
  const answer = await ask({
    title: leaving ? 'Leave this page?' : 'The page is asking',
    detail: leaving ? 'Changes you made may not be saved.' : message + (kind === 'prompt' && defaultPrompt ? `\n\nAnswer: ${defaultPrompt}` : ''),
    cancelValue: 'cancel',
    options: [['ok', leaving ? 'Leave' : 'OK', true], ['cancel', leaving ? 'Stay' : 'Cancel']],
  });
  return { accept: answer === 'ok', text: defaultPrompt };
};

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'rudder-stop' && browser.tabs.has(sender.tab?.id)) stop();
});
window.addEventListener('pagehide', () => cdp.detachAll());

/** Resolves once the running task, if any, has fully wound down and been saved. */
function stop() {
  agent.stop();
  settleApproval?.cancel();
  return running;
}

// ---- conversation view ----

const log = $('log');
const scroller = $('scroll');
let pinned = true;
let replyEl = null;
let stepsEl = null;
let thinkingEl = null;
let pendingText = null;

scroller.addEventListener('scroll', () => {
  pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
});
const toBottom = (force) => {
  if (force) pinned = true;
  if (pinned) scroller.scrollTop = scroller.scrollHeight;
};

function add(node) {
  log.append(node);
  if (thinkingEl) log.append(thinkingEl); // always last
  toBottom();
  return node;
}

function setThinking(text) {
  if (text === null) {
    thinkingEl?.remove();
    thinkingEl = null;
    return;
  }
  if (!thinkingEl) thinkingEl = h('div', { class: 'thinking' }, h('span', { class: 'spin' }), h('span'));
  thinkingEl.lastChild.textContent = text;
  log.append(thinkingEl);
  toBottom();
}

const note = (text) => add(h('div', { class: 'note' }, text));

function addUser(text) {
  endSteps();
  add(h('div', { class: 'user' }, text));
}

function setReply(text) {
  if (!text.trim()) {
    replyEl?.remove();
    replyEl = null;
    return;
  }
  if (!replyEl) {
    endSteps();
    replyEl = add(h('div', { class: 'reply' }));
  }
  renderMarkdown(replyEl, text);
  toBottom();
}

// Streaming can bring many updates per frame; draw at most once per frame.
function streamReply(text) {
  const scheduled = pendingText !== null;
  pendingText = text;
  if (!scheduled) requestAnimationFrame(flushReply);
}
function flushReply() {
  if (pendingText === null) return;
  const text = pendingText;
  pendingText = null;
  setReply(text);
}

function startStep({ id, name, label }) {
  if (!stepsEl) {
    stepsEl = h('details', { class: 'steps' }, h('summary', {}, h('span', { class: 'spin' }), h('span', { class: 'label' }), h('span', { class: 'chev' }, icon('chev', 12))), h('ol'));
    add(stepsEl);
  }
  const step = h('details', { class: 'step' }, h('summary', {}, icon(TOOL_ICONS[name] || 'click', 14), h('span', { class: 'label' }, label)));
  step.dataset.id = id;
  stepsEl.querySelector('ol').append(h('li', {}, step));
  stepsEl.querySelector('.label').textContent = label;
  toBottom();
}

function endStep({ id, ok, detail, image }) {
  const step = [...log.querySelectorAll('.step')].findLast((s) => s.dataset.id === id);
  if (!step) return;
  step.classList.toggle('bad', !ok);
  if (image) step.append(h('img', { src: image, alt: 'Screenshot the assistant took' }));
  if (detail) step.append(h('div', { class: 'detail' }, detail.length > 4000 ? detail.slice(0, 4000) + '…' : detail));
  // Clicks are only named once the element is known.
  const named = /^(?:Clicked|Typed into|Pressed|Selected) .*?(?=\.(?:\s|$))/.exec(detail || '');
  if (ok && named && /^(Click|Double-click)$/.test(step.querySelector('.label').textContent)) {
    step.querySelector('.label').textContent = named[0];
    if (stepsEl?.contains(step)) stepsEl.querySelector('.label').textContent = named[0];
  }
}

function endSteps() {
  if (!stepsEl) return;
  const n = stepsEl.querySelectorAll('.step').length;
  stepsEl.querySelector('summary > .spin')?.replaceWith(icon('check', 14));
  stepsEl.querySelector('.label').textContent = `${n} step${n === 1 ? '' : 's'}`;
  stepsEl = null;
}

function onEvent(e) {
  switch (e.type) {
    case 'thinking': return setThinking('Thinking');
    case 'status': return setThinking(e.text || 'Thinking');
    case 'text':
      if (e.text) setThinking(null);
      return streamReply(e.text);
    case 'text-end':
      flushReply();
      replyEl = null;
      return setThinking(null);
    case 'tool-start': return startStep(e);
    case 'tool-end': return endStep(e);
    case 'usage':
      tokens += e.total;
      return showUsage();
    case 'note': return note(e.text);
    case 'stopped': return note('Stopped.');
    case 'error': {
      const open = h('button', { class: 'btn', type: 'button', onclick: showSettings }, 'Open settings');
      return add(h('div', { class: 'error' }, e.message, /settings|key/i.test(e.message) && open));
    }
    case 'done':
      flushReply();
      replyEl = null;
      setThinking(null);
      endSteps();
      renderSend();
      return saveChat();
  }
}

const showUsage = () => {
  $('usage').textContent = tokens ? `${tokens < 1000 ? tokens : (tokens / 1000).toFixed(tokens < 1e5 ? 1 : 0) + 'k'} tokens` : '';
};

function renderHistoryMessages(messages) {
  log.replaceChildren();
  for (const m of messages) {
    if (m.role === 'user') addUser(m._text ?? m.content);
    else if (m.role === 'assistant') {
      if (m.content?.trim()) {
        setReply(m.content);
        replyEl = null;
      }
      for (const c of m.tool_calls || []) {
        const result = messages.find((r) => r.tool_call_id === c.id);
        startStep({ id: c.id, name: c.function.name, label: labelFor(c) });
        endStep({ id: c.id, ok: !result?.content.startsWith('Error:'), detail: result?.content });
      }
    }
  }
  endSteps();
}

function labelFor(call) {
  try {
    return TOOLS[call.function.name].label(JSON.parse(call.function.arguments));
  } catch {
    return call.function.name;
  }
}

// ---- saved chats ----

const MAX_CHATS = 30;

async function saveChat() {
  if (!agent.messages.length) return;
  // Screenshots are large and private, so they are not kept. Page dumps are shortened.
  const messages = agent.messages.map(({ _images, _page, ...m }) => (m.role === 'tool' && m.content.length > 1500 ? { ...m, content: m.content.slice(0, 1500) + '…' } : m));
  const { chats = [] } = await chrome.storage.local.get('chats');
  const rest = chats.filter((c) => c.id !== chatId);
  await chrome.storage.local.set({ chats: [{ id: chatId, title: chatTitle, time: Date.now(), messages }, ...rest].slice(0, MAX_CHATS) }).catch(console.error);
}

function setTitle(text) {
  chatTitle = text;
  $('title').textContent = text || 'New chat';
}

async function newChat() {
  await stop();
  agent.messages = [];
  browser.reset();
  chatId = crypto.randomUUID();
  tokens = 0;
  showUsage();
  setTitle('');
  log.replaceChildren();
  replyEl = stepsEl = thinkingEl = null;
  showChat();
  renderEmpty();
  $('input').focus();
}

// ---- composer ----

const input = $('input');
const grow = () => {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 180) + 'px';
};
const ready = () => Boolean(settings.selected.provider && settings.selected.model && isConfigured(settings.selected.provider, settings));

function renderSend() {
  const b = $('send');
  b.classList.toggle('stop', agent.running);
  b.replaceChildren(icon(agent.running ? 'stop' : 'send'));
  b.ariaLabel = b.title = agent.running ? 'Stop' : 'Send';
  b.disabled = !agent.running && !input.value.trim();
}

function submit(text) {
  text = text.trim();
  if (!text || agent.running) return;
  if (!ready()) return showSettings();
  input.value = '';
  grow();
  $('empty').hidden = true;
  if (!chatTitle) setTitle(text.length > 60 ? text.slice(0, 59) + '…' : text);
  addUser(text);
  toBottom(true);
  running = agent.run(text);
  renderSend();
}

input.addEventListener('input', () => {
  grow();
  renderSend();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit(input.value);
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  if (agent.running) stop();
  else submit(input.value);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('menu').hidden) closeMenu();
  else if (agent.running) stop();
});

function renderEmpty() {
  $('empty').hidden = log.childElementCount > 0;
  const box = $('suggestions');
  if (!ready()) {
    $('greeting').textContent = `Welcome to ${APP_NAME}`;
    box.replaceChildren(h('button', { class: 'primary', type: 'button', onclick: showSettings }, 'Add an API key to start'));
    return;
  }
  $('greeting').textContent = 'What can I do for you?';
  box.replaceChildren(
    ...['Summarize this page', 'Find the key facts on this page and put them in a table', 'Search the web for the best-rated USB-C hubs and compare three'].map((t) =>
      h('button', { type: 'button', onclick: () => submit(t) }, t),
    ),
  );
}

async function renderContext() {
  const [tab] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
  const box = $('context');
  if (!tab) return box.replaceChildren();
  const blocked = isBlockedHost(hostOf(tab.url), settings.blockedHosts);
  const mark = tab.favIconUrl?.startsWith('data:') || tab.favIconUrl?.startsWith('http') ? h('img', { src: tab.favIconUrl, alt: '', onerror: (e) => e.target.remove() }) : null;
  box.replaceChildren(...[mark, h('span', {}, blocked ? `${hostOf(tab.url)} is blocked in Settings` : tab.title || 'New tab')].filter(Boolean));
}
chrome.tabs.onActivated.addListener(renderContext);
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (tab.active && tab.windowId === windowId && (change.title || change.favIconUrl || change.url)) renderContext();
});

// ---- menus ----

function closeMenu() {
  $('menu').hidden = true;
}

function openMenu(anchor, items) {
  const menu = $('menu');
  if (!menu.hidden && menu.anchor === anchor) return closeMenu();
  menu.anchor = anchor;
  menu.replaceChildren(
    ...items.map((it) =>
      it.group
        ? h('div', { class: 'group' }, it.group)
        : h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(Boolean(it.on)), onclick: () => { closeMenu(); it.run(); } }, h('div', {}, it.text, it.sub && h('small', {}, it.sub)), it.on && icon('check', 14)),
    ),
  );
  menu.hidden = false;
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  menu.style.left = Math.max(12, Math.min(a.left, innerWidth - m.width - 12)) + 'px';
  menu.style.top = Math.max(8, a.top - m.height - 6) + 'px';
  (menu.querySelector('[aria-checked=true]') || menu.querySelector('button'))?.focus();
}
$('menu').addEventListener('keydown', (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const all = [...$('menu').querySelectorAll('button')];
  all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
});
document.addEventListener('pointerdown', (e) => {
  if (!$('menu').hidden && !$('menu').contains(e.target) && !$('menu').anchor.contains(e.target)) closeMenu();
});

function renderPills() {
  const auto = settings.mode === 'auto';
  $('mode').className = `pill${auto ? ' auto' : ''}`;
  $('mode').replaceChildren(icon(auto ? 'bolt' : 'hand', 14), h('span', {}, auto ? 'Act without asking' : 'Ask before acting'), icon('down', 10));
  $('model').replaceChildren(h('span', {}, settings.selected.model || 'Choose model'), icon('down', 10));
}

$('mode').addEventListener('click', () => {
  const set = (mode) => async () => {
    settings.mode = mode;
    renderPills();
    await save();
  };
  openMenu($('mode'), [
    { text: 'Ask before acting', sub: 'You approve each new site', on: settings.mode === 'ask', run: set('ask') },
    { text: 'Act without asking', sub: 'Still confirms sending, buying and deleting', on: settings.mode === 'auto', run: set('auto') },
  ]);
});

$('model').addEventListener('click', () => {
  const items = [];
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (!isConfigured(id, settings)) continue;
    items.push({ group: p.label });
    for (const model of settings.models[id] || p.fallbackModels) {
      items.push({
        text: model,
        on: settings.selected.provider === id && settings.selected.model === model,
        run: async () => {
          settings.selected = { provider: id, model };
          renderPills();
          await save();
        },
      });
    }
  }
  items.push({ text: items.length ? 'Add another provider…' : 'Add an API key…', run: showSettings });
  openMenu($('model'), items);
});

// ---- views ----

function showView(title, ...content) {
  $('chat').hidden = true;
  $('view').hidden = false;
  $('view').scrollTop = 0;
  $('back').hidden = false;
  for (const id of ['new', 'history', 'settings']) $(id).hidden = true;
  $('title').textContent = title;
  $('view').replaceChildren(...content);
}

function showChat() {
  $('chat').hidden = false;
  $('view').hidden = true;
  $('back').hidden = true;
  for (const id of ['new', 'history', 'settings']) $(id).hidden = false;
  setTitle(chatTitle);
  renderEmpty();
  renderContext();
  toBottom();
}

function providerField(id) {
  const p = PROVIDERS[id];
  const custom = id === 'custom';
  const url = custom && h('input', { type: 'url', placeholder: 'http://localhost:11434/v1', value: settings.customBaseUrl, 'aria-label': 'Base URL' });
  const key = h('input', { type: 'password', placeholder: custom ? 'API key, if needed' : 'API key', value: settings.keys[id], autocomplete: 'off', spellcheck: false, 'aria-label': `${p.label} API key` });
  const result = h('div', { class: 'result', role: 'status' });
  const show = (text, bad) => {
    result.textContent = text;
    result.classList.toggle('bad', Boolean(bad));
  };
  const count = settings.models[id]?.length;
  if (isConfigured(id, settings) && count) show(`Connected, ${count} model${count === 1 ? '' : 's'}`);

  const connectButton = h('button', { class: 'btn', type: 'button' }, 'Save');
  connectButton.addEventListener('click', async () => {
    settings.keys[id] = key.value.trim();
    if (custom) settings.customBaseUrl = url.value.trim();
    if (!isConfigured(id, settings)) {
      delete settings.models[id];
      if (settings.selected.provider === id) settings.selected = { provider: '', model: '' };
      await save();
      renderPills();
      return show('Removed');
    }
    connectButton.disabled = true;
    show('Checking…');
    try {
      const models = (await listModels({ baseUrl: baseUrlFor(id, settings), key: settings.keys[id] })).filter(isChatModel);
      if (!models.length) throw new Error('No chat models were returned.');
      settings.models[id] = models;
      if (!ready() || !settings.models[settings.selected.provider]?.includes(settings.selected.model)) {
        settings.selected = { provider: id, model: pickDefaultModel(id, models) };
      }
      show(`Connected, ${models.length} model${models.length === 1 ? '' : 's'}`);
    } catch (e) {
      show(e.status !== undefined ? friendlyError(e, p.label) : e.message, true);
    }
    connectButton.disabled = false;
    await save();
    renderPills();
  });

  return h(
    'div', { class: 'field' },
    h('label', {}, h('span', {}, custom ? 'Custom (OpenAI-compatible, e.g. Ollama)' : p.label), p.keyUrl && h('a', { href: p.keyUrl, target: '_blank', rel: 'noopener' }, 'Get a key')),
    custom && h('div', { class: 'row', style: 'margin-bottom:6px' }, url),
    h('div', { class: 'row' }, key, connectButton),
    result,
  );
}

function showSettings() {
  const sites = h('div');
  const renderSites = () =>
    sites.replaceChildren(
      ...(settings.allowedHosts.length
        ? settings.allowedHosts.map((host) =>
            h('div', { class: 'item' }, h('div', { class: 'open' }, host), h('button', { class: 'icon', type: 'button', 'aria-label': `Remove ${host}`, title: 'Remove', onclick: async () => {
              settings.allowedHosts = settings.allowedHosts.filter((x) => x !== host);
              await save();
              renderSites();
            } }, icon('trash', 14))))
        : [h('p', {}, 'None yet.')]),
    );
  renderSites();

  const blocked = h('textarea', { value: settings.blockedHosts.join('\n'), spellcheck: false, id: 'blocked', onchange: async () => {
    settings.blockedHosts = blocked.value.split(/[\n,]/).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean);
    blocked.value = settings.blockedHosts.join('\n');
    await save();
  } });
  const steps = h('input', { type: 'number', min: 5, max: 200, value: settings.maxSteps, id: 'steps', onchange: async () => {
    settings.maxSteps = Math.min(200, Math.max(5, Number(steps.value) || 40));
    steps.value = settings.maxSteps;
    await save();
  } });

  showView(
    'Settings',
    h('section', {}, h('h2', {}, 'AI providers'), h('p', {}, 'Keys are stored unencrypted in this Chrome profile and sent only to that provider. Page content and screenshots go to the provider you choose.'), ...Object.keys(PROVIDERS).map(providerField)),
    h('section', {}, h('h2', {}, 'Always allowed sites'), h('p', {}, `${APP_NAME} can act here without asking. It still confirms sending, buying and deleting.`), sites),
    h('section', {}, h('h2', {}, 'Blocked sites'), h('p', {}, `${APP_NAME} can't read or control these. One per line. A word without a dot blocks every site with that word in its address.`),
      h('div', { class: 'field' }, h('label', { htmlFor: 'blocked' }, 'Sites'), blocked),
      h('button', { class: 'btn', type: 'button', onclick: async () => {
        settings.blockedHosts = [...DEFAULT_BLOCKED];
        blocked.value = settings.blockedHosts.join('\n');
        await save();
      } }, 'Restore defaults')),
    h('section', {}, h('h2', {}, 'Limits'), h('div', { class: 'field' }, h('label', { htmlFor: 'steps' }, 'Model calls per message'), steps)),
  );
}

async function showHistory() {
  const { chats = [] } = await chrome.storage.local.get('chats');
  const list = h('section');
  const render = (items) =>
    list.replaceChildren(
      ...(items.length
        ? items.map((c) =>
            h('div', { class: 'item' },
              h('button', { class: 'open', type: 'button', onclick: () => openChat(c) }, h('b', {}, c.title), h('small', {}, new Date(c.time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))),
              h('button', { class: 'icon', type: 'button', 'aria-label': `Delete ${c.title}`, title: 'Delete', onclick: async () => {
                const now = (await chrome.storage.local.get('chats')).chats.filter((x) => x.id !== c.id);
                await chrome.storage.local.set({ chats: now });
                render(now);
              } }, icon('trash', 14))))
        : [h('p', {}, 'No chats yet.')]),
    );
  render(chats);
  showView('History', list);
}

async function openChat(c) {
  await stop();
  browser.reset();
  chatId = c.id;
  tokens = 0;
  showUsage();
  agent.messages = c.messages;
  chatTitle = c.title;
  renderHistoryMessages(c.messages);
  showChat();
  toBottom(true);
}

$('back').addEventListener('click', showChat);
$('new').addEventListener('click', newChat);
$('history').addEventListener('click', showHistory);
$('settings').addEventListener('click', showSettings);

// ---- start ----

renderPills();
renderSend();
renderEmpty();
renderContext();
input.focus();
