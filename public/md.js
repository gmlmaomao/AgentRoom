// A small Markdown renderer that only ever creates DOM nodes and sets text.
// Message text comes from agents, so nothing here goes through innerHTML.

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function inlineRegex(mentions) {
  const names = [...mentions].sort((a, b) => b.length - a.length).map(esc);
  const mention = names.length ? `|(@(?:${names.join('|')})(?![a-z0-9_-]))` : '|($^)';
  return new RegExp(
    '(`[^`\\n]+`)'
    + '|(\\*\\*[^*\\n]+\\*\\*)'
    + '|(\\[[^\\]\\n]+\\]\\([^\\s)]+\\))'
    + '|(https?:\\/\\/[^\\s<>()，。；！？、]*[^\\s<>().,;:!?，。；：！？、）】"\'])'
    + mention,
    'gi',
  );
}

function inline(parent, text, re) {
  let last = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const [tok, code, bold, link, url, mention] = m;
    if (code) parent.append(el('code', null, tok.slice(1, -1)));
    else if (bold) {
      const b = el('strong');
      inline(b, tok.slice(2, -2), new RegExp(re.source, re.flags));
      parent.append(b);
    } else if (link) {
      const mm = /^\[([^\]]+)\]\((.+)\)$/.exec(tok);
      if (/^https?:\/\//i.test(mm[2])) {
        const a = el('a', null, mm[1]);
        a.href = mm[2];
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.append(a);
      } else {
        // Agents like to write file:// links. A browser page cannot open
        // those, so show the label and keep the target as a tooltip.
        const span = el('span', 'path', mm[1]);
        span.title = mm[2].replace(/^file:\/\//, '');
        parent.append(span);
      }
    } else if (url) {
      const a = el('a', null, tok);
      a.href = tok;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      parent.append(a);
    } else if (mention) parent.append(el('span', 'mention', tok));
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

function tableRow(line) {
  return line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
}

/** Render `text` as Markdown. `mentions` is the list of names to highlight. */
export function renderMarkdown(text, mentions = []) {
  const re = inlineRegex(mentions.map((n) => n.toLowerCase()));
  const root = document.createDocumentFragment();
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  let para = null;
  let list = null;
  const flush = () => { para = null; list = null; };

  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i += 1;
      const pre = el('pre');
      if (fence[2]) pre.dataset.lang = fence[2];
      pre.append(el('code', null, body.join('\n')));
      root.append(pre);
      continue;
    }
    if (!line.trim()) {
      flush();
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const hEl = el(`h${Math.min(6, heading[1].length + 2)}`);
      inline(hEl, heading[2], re);
      root.append(hEl);
      i += 1;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      flush();
      root.append(el('hr'));
      i += 1;
      continue;
    }
    if (line.includes('|') && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1] || '')) {
      flush();
      const table = el('table');
      const head = el('tr');
      for (const c of tableRow(line)) {
        const th = el('th');
        inline(th, c, re);
        head.append(th);
      }
      table.append(head);
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const tr = el('tr');
        for (const c of tableRow(lines[i])) {
          const td = el('td');
          inline(td, c, re);
          tr.append(td);
        }
        table.append(tr);
        i += 1;
      }
      const wrap = el('div', 'table-wrap');
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      flush();
      const bq = el('blockquote');
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      bq.append(renderMarkdown(body.join('\n'), mentions));
      root.append(bq);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const tag = ordered ? 'ol' : 'ul';
      if (!list || list.tagName.toLowerCase() !== tag) {
        para = null;
        list = el(tag);
        if (ordered) list.start = parseInt(item[2], 10) || 1;
        root.append(list);
      }
      const li = el('li');
      if (item[1].length >= 2) li.classList.add('nested');
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]);
      if (task) {
        li.classList.add('todo');
        li.append(el('span', `box${task[1] === ' ' ? '' : ' on'}`, task[1] === ' ' ? '' : '✓'));
        inline(li, task[2], re);
      } else inline(li, item[3], re);
      list.append(li);
      i += 1;
      continue;
    }
    if (list && /^\s{2,}\S/.test(line) && list.lastChild) {
      list.lastChild.append(el('br'));
      inline(list.lastChild, line.trim(), re);
      i += 1;
      continue;
    }
    list = null;
    if (!para) {
      para = el('p');
      root.append(para);
    } else para.append(el('br'));
    inline(para, line, re);
    i += 1;
  }
  return root;
}
