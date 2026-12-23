// Thin wrapper over chrome.debugger. Input sent this way is real browser input, so sites
// that ignore scripted events still respond.

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'],
  return: ['Enter', 'Enter', 13, '\r'],
  tab: ['Tab', 'Tab', 9],
  escape: ['Escape', 'Escape', 27],
  esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46],
  space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38],
  up: ['ArrowUp', 'ArrowUp', 38],
  arrowdown: ['ArrowDown', 'ArrowDown', 40],
  down: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
  left: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39],
  right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36],
  end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34],
};
for (let i = 1; i <= 12; i++) KEYS['f' + i] = ['F' + i, 'F' + i, 111 + i];

const MODIFIERS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

/** "ctrl+shift+a" -> parameters for Input.dispatchKeyEvent. Exported for tests. */
export function parseKey(combo) {
  const raw = String(combo);
  const parts = raw === '+' ? ['+'] : raw.split('+').map((p) => (p === ' ' ? 'space' : p.trim()));
  const last = parts.pop();
  let modifiers = 0;
  for (const p of parts) {
    const bit = MODIFIERS[p.toLowerCase()];
    if (!bit) throw new Error(`Unknown modifier "${p}".`);
    modifiers |= bit;
  }
  const named = KEYS[last.toLowerCase()];
  if (named) {
    const [key, code, keyCode, text] = named;
    return { key, code, keyCode, text: modifiers & ~8 ? undefined : text, modifiers };
  }
  if ([...last].length !== 1) throw new Error(`Unknown key "${last}".`);
  const upper = last.toUpperCase();
  const code = /[A-Z]/.test(upper) ? 'Key' + upper : /\d/.test(last) ? 'Digit' + last : '';
  const key = modifiers & 8 ? upper : last;
  return {
    key,
    code,
    keyCode: /[A-Z0-9]/.test(upper) ? upper.charCodeAt(0) : 0,
    text: modifiers & ~8 ? undefined : key,
    modifiers,
  };
}

export class Cdp {
  attached = new Set();
  /** Called with {tabId, kind, message, defaultPrompt}; resolves {accept, text}. */
  onDialog = async () => ({ accept: false });
  onCancelled = () => {};
  onChange = () => {};

  constructor() {
    chrome.debugger.onEvent.addListener((source, method, params) => {
      if (method === 'Page.javascriptDialogOpening' && this.attached.has(source.tabId)) this.#dialog(source.tabId, params);
    });
    chrome.debugger.onDetach.addListener((source, reason) => {
      if (!this.attached.delete(source.tabId)) return;
      this.onChange([...this.attached]);
      if (reason === 'canceled_by_user') this.onCancelled();
    });
  }

  async #dialog(tabId, { type, message, defaultPrompt }) {
    let reply = { accept: type === 'alert' };
    try {
      reply = await this.onDialog({ tabId, kind: type, message, defaultPrompt });
    } catch {}
    await this.send(tabId, 'Page.handleJavaScriptDialog', { accept: reply.accept, promptText: reply.text }).catch(() => {});
  }

  async attach(tabId) {
    if (this.attached.has(tabId)) return;
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      const msg = String(e?.message || e);
      if (/already attached/i.test(msg)) throw new Error('Another debugger is using this tab. Ask the user to close it, then try again.');
      if (/chrome-extension/i.test(msg)) throw new Error('Another extension has a frame open in this page, so Chrome refused control. Ask the user to close that extension\'s popup or turn it off for this site.');
      throw new Error(`Chrome refused control of this tab: ${msg}`);
    }
    this.attached.add(tabId);
    this.onChange([...this.attached]);
    await this.send(tabId, 'Page.enable');
    // Lets the page behave as focused even while the user types in the side panel.
    await this.send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  }

  detachAll() {
    const tabs = [...this.attached];
    this.attached.clear();
    this.onChange([]);
    return Promise.all(tabs.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  }

  send(tabId, method, params = {}) {
    return chrome.debugger.sendCommand({ tabId }, method, JSON.parse(JSON.stringify(params)));
  }

  async click(tabId, x, y, { button = 'left', count = 1 } = {}) {
    const mouse = (type, extra) => this.send(tabId, 'Input.dispatchMouseEvent', { type, x, y, ...extra });
    await mouse('mouseMoved', { button: 'none' });
    const buttons = { left: 1, right: 2, middle: 4 }[button];
    for (let i = 1; i <= count; i++) {
      await mouse('mousePressed', { button, buttons, clickCount: i });
      await mouse('mouseReleased', { button, buttons: 0, clickCount: i });
    }
  }

  hover(tabId, x, y) {
    return this.send(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  }

  async key(tabId, combo, commands) {
    const { key, code, keyCode, text, modifiers } = parseKey(combo);
    const base = { key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    if (!commands && (modifiers === 2 || modifiers === 4) && key.toLowerCase() === 'a') commands = ['selectAll'];
    await this.send(tabId, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, text, unmodifiedText: text, commands });
    await this.send(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  insertText(tabId, text) {
    return this.send(tabId, 'Input.insertText', { text });
  }

  /** JPEG data URL of the visible part of the page, at most `maxWidth` wide. */
  async screenshot(tabId, maxWidth = 1280) {
    const { data } = await this.send(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 85 });
    const blob = await (await fetch('data:image/jpeg;base64,' + data)).blob();
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, maxWidth / bmp.width);
    const canvas = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(out);
    });
  }
}
