// Safety rules. Pure functions with no Chrome APIs, so they can be unit tested.
// These run in code whatever the model says or a web page tells it.

export function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** True when `host` is covered by the block list. */
export function isBlockedHost(host, blocked) {
  if (!host) return false;
  return blocked.some((raw) => {
    const rule = raw.trim().toLowerCase().replace(/^\*\./, '');
    if (!rule) return false;
    return rule.includes('.') ? host === rule || host.endsWith('.' + rule) : host.includes(rule);
  });
}

/** Pages Chrome doesn't let extensions touch. */
export function isRestrictedUrl(url) {
  if (!hostOf(url)) return true;
  return /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}

/** Returns a safe absolute http(s) URL, or throws with a message the model can use. */
export function normalizeUrl(input) {
  let s = String(input ?? '').trim();
  if (!s) throw new Error('No URL given.');
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(s);
  if (isLocal) s = 'http://' + s;
  else if (/^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]|$)/.test(s)) s = 'https://' + s;
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new Error(`"${s}" is not a valid URL.`);
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('Only http and https pages can be opened.');
  if (url.username || url.password) throw new Error('URLs containing a username or password are not allowed.');
  return url.href;
}

const RISKY_NAME = new RegExp(
  '\\b(' +
    [
      'buy', 'purchase', 'pay', 'checkout', 'check out', 'place (your )?order', 'order now', 'donate', 'transfer',
      'withdraw', 'bid', 'book now', 'reserve', 'subscribe', 'unsubscribe', 'upgrade', 'send', 'reply all', 'post',
      'publish', 'tweet', 'submit', 'delete', 'remove', 'erase', 'discard', 'deactivate', 'close account',
      'cancel (order|subscription|booking|plan)', 'confirm', 'authori[sz]e', 'grant access', 'install',
      'sign up', 'create account', 'invite', 'merge', 'deploy', 'empty trash',
    ].join('|') +
    ')\\b',
  'i',
);

/**
 * Why clicking this element needs the user's confirmation, or '' if it doesn't.
 * `info` comes from describe() in content/page.js.
 */
export function clickRisk(info) {
  if (!info) return 'Rudder could not identify what is at this position';
  if (info.opaqueFrame) return 'This is inside an embedded frame that Rudder cannot inspect';
  const name = (info.name || '').trim();
  // Long names are usually whole cards or article links, where a word match means little.
  // Buttons are the exception: "Buy now: <long product name>".
  const words = name.length <= 60 ? name : info.role === 'button' ? name.slice(0, 30) : '';
  if (RISKY_NAME.test(words)) return `This may ${verbFor(words)}`;
  if (info.submitsForm && !info.searchLike) return 'This submits a form';
  return '';
}

function verbFor(name) {
  const word = name.match(RISKY_NAME)[1].toLowerCase();
  return /buy|purchase|pay|check ?out|order|donate|transfer|withdraw|bid|book|reserve|upgrade/.test(word)
    ? 'spend money or place an order'
    : /send|reply|post|publish|tweet|invite/.test(word)
      ? 'send or publish something'
      : /delete|remove|erase|discard|deactivate|close|cancel|empty/.test(word)
        ? 'delete or cancel something'
        : 'submit or confirm something';
}

/** Why pressing `key` with this element focused needs confirmation, or ''. */
export function keyRisk(key, info) {
  const base = String(key).split('+').pop().trim().toLowerCase();
  const activates = base === 'enter' || base === 'return' || base === 'space' || base === ' ';
  if (!activates) {
    // Gmail-style shortcuts such as "#" can delete, but only outside text fields.
    return info && !info.editable && /^(delete|backspace|#)$/.test(base) ? 'This may delete something' : '';
  }
  const enter = base === 'enter' || base === 'return';
  if (!info) return '';
  if (info.opaqueFrame) return 'This is inside an embedded frame that Rudder cannot inspect';
  if (info.editable) return enter && !info.searchLike ? 'Pressing Enter here may send or submit' : '';
  return clickRisk(info);
}

export const SENSITIVE_MESSAGE =
  'This is a password, payment or one-time-code field. Rudder never fills these in. Ask the user to do it themselves, then continue.';
