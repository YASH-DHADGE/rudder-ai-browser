// Small Markdown renderer that builds DOM nodes directly. Model output can contain text
// taken from web pages, so it never goes through innerHTML and never loads images.

const INLINE = /(`+)([\s\S]+?)\1|\*\*([\s\S]+?)\*\*|(?<![\w*])\*(?!\s)([^*\n]+?)\*(?!\w)|(?<!\w)_(?!\s)([^_\n]+?)_(?!\w)|~~([\s\S]+?)~~|!?\[([^\]\n]*)\]\((\S+?)(?:\s+"[^"]*")?\)|(https?:\/\/[^\s<>)\]]+[^\s<>)\].,;:!?'"])/;

function el(tag, ...children) {
  const n = document.createElement(tag);
  n.append(...children);
  return n;
}

function link(text, href) {
  let url;
  try {
    url = new URL(href);
  } catch {}
  if (!url || !/^https?:$/.test(url.protocol)) return document.createTextNode(text || href);
  const a = el('a');
  a.append(...(text ? inline(text) : [href]));
  a.href = url.href;
  a.title = url.href; // so the real destination is visible
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function inline(text) {
  const out = [];
  while (text) {
    const m = INLINE.exec(text);
    if (!m) {
      out.push(text);
      break;
    }
    if (m.index) out.push(text.slice(0, m.index));
    if (m[1]) out.push(el('code', m[2].trim()));
    else if (m[3] !== undefined) out.push(el('strong', ...inline(m[3])));
    else if (m[4] !== undefined) out.push(el('em', ...inline(m[4])));
    else if (m[5] !== undefined) out.push(el('em', ...inline(m[5])));
    else if (m[6] !== undefined) out.push(el('del', ...inline(m[6])));
    else if (m[8] !== undefined) out.push(link(m[7], m[8]));
    else out.push(link('', m[9]));
    text = text.slice(m.index + m[0].length);
  }
  return out;
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const BLOCK = /^(#{1,6}\s|```|\s*>|\s*([-*_])(\s*\2){2,}\s*$)/;
const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

function list(lines) {
  const [, indent, marker] = LIST.exec(lines[0]);
  const node = el(/\d/.test(marker) ? 'ol' : 'ul');
  if (/\d/.test(marker)) node.start = parseInt(marker, 10);
  let item = null;
  const items = [];
  for (const line of lines) {
    const m = LIST.exec(line);
    if (m && m[1].length <= indent.length + 1) items.push((item = { text: m[3], rest: [] }));
    else item.rest.push(line);
  }
  for (const it of items) {
    const li = el('li', ...inline(it.text));
    if (it.rest.some((l) => l.trim())) {
      const base = Math.min(...it.rest.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
      li.append(...blocks(it.rest.map((l) => l.slice(base))));
    }
    node.append(li);
  }
  return node;
}

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) code.push(lines[i]);
      i++;
      out.push(el('pre', el('code', code.join('\n'))));
      continue;
    }
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(line);
    if (h) {
      out.push(el('h' + Math.min(6, h[1].length + 1), ...inline(h[2])));
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(el('hr'));
      i++;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(el('blockquote', ...blocks(q)));
      continue;
    }
    if (line.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') && lines[i + 1].includes('-')) {
      const head = el('tr', ...cells(line).map((c) => el('th', ...inline(c))));
      const body = el('tbody');
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) body.append(el('tr', ...cells(lines[i]).map((c) => el('td', ...inline(c)))));
      const wrap = el('div', el('table', el('thead', head), body));
      wrap.className = 'table';
      out.push(wrap);
      continue;
    }
    if (LIST.test(line)) {
      const l = [];
      while (i < lines.length) {
        const cur = lines[i];
        const nextIsItem = LIST.test(lines[i + 1] || '') || /^\s{2,}\S/.test(lines[i + 1] || '');
        if (LIST.test(cur) || /^\s{2,}\S/.test(cur) || (!cur.trim() && nextIsItem)) l.push(cur);
        else break;
        i++;
      }
      out.push(list(l));
      continue;
    }
    const p = [];
    while (i < lines.length && lines[i].trim() && (!p.length || (!BLOCK.test(lines[i]) && !LIST.test(lines[i])))) p.push(lines[i++].trim());
    const node = el('p');
    p.forEach((t, k) => node.append(...(k ? [el('br')] : []), ...inline(t)));
    out.push(node);
  }
  return out;
}

export function renderMarkdown(target, text) {
  target.replaceChildren(...blocks(text.split(/\r?\n/)));
}
