// Sequence diagram of a room: one lane per member, one row per message, an
// arrow from the sender to everyone the message woke, and a bar on an agent's
// lane for the time it spent working on a turn.

const NS = 'http://www.w3.org/2000/svg';
const GUTTER = 62;
const ROW = 46;
const TOP = 18;
const MAX_ROWS = 200;

function svg(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (text !== undefined) n.textContent = text;
  return n;
}

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

function snippet(text, max, code) {
  const line = text.replace(/```[\s\S]*?```/g, ` ${code} `).replace(/\s+/g, ' ').trim();
  return [...line].length > max ? `${[...line].slice(0, max).join('')}…` : line;
}

export function renderFlow({ members, messages, turns, width, onPick, tr = (text) => text }) {
  const code = tr('[code]');
  const root = document.createElement('div');
  root.className = 'flow';
  const rows = messages.filter((m) => m.kind === 'chat').slice(-MAX_ROWS);
  if (!rows.length || !members.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = tr('No messages yet. After the first one, this view draws who woke whom, and when.');
    root.append(empty);
    return root;
  }

  // Senders who have since left the room still need a lane.
  const lanes = members.map((m) => ({ name: m.agent, display: m.display, color: m.color }));
  for (const m of rows) {
    if (!lanes.some((l) => l.name === m.sender)) lanes.push({ name: m.sender, display: m.sender, color: '#999999' });
  }
  const laneW = Math.max(150, Math.floor((Math.max(width, 480) - GUTTER - 12) / lanes.length));
  const x = (name) => GUTTER + laneW * (lanes.findIndex((l) => l.name === name) + 0.5);
  const y = (i) => TOP + ROW * i + ROW / 2;
  const W = GUTTER + laneW * lanes.length;
  const H = TOP + ROW * rows.length + 16;
  const labelMax = Math.max(10, Math.floor(laneW / 9));

  const head = document.createElement('div');
  head.className = 'flow-head';
  head.style.width = `${W}px`;
  head.style.paddingLeft = `${GUTTER}px`;
  for (const l of lanes) {
    const cell = document.createElement('div');
    cell.className = 'flow-lane';
    cell.style.width = `${laneW}px`;
    cell.style.setProperty('--c', l.color);
    const dot = document.createElement('span');
    dot.className = 'dot';
    const name = document.createElement('span');
    name.textContent = l.display;
    cell.append(dot, name);
    head.append(cell);
  }
  root.append(head);

  const s = svg('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, class: 'flow-svg' });
  for (const l of lanes) s.append(svg('line', { x1: x(l.name), x2: x(l.name), y1: 0, y2: H, class: 'lane-line' }));

  // Work bars: from the message that woke the agent to its last message of that turn.
  const rowOf = new Map(rows.map((m, i) => [m.id, i]));
  for (const t of turns) {
    if (!lanes.some((l) => l.name === t.agent)) continue;
    const starts = t.triggerIds.map((id) => rowOf.get(id)).filter((v) => v !== undefined);
    if (!starts.length) continue;
    const mine = rows.map((m, i) => (m.turnId === t.id ? i : -1)).filter((i) => i >= 0);
    const from = Math.min(...starts);
    const to = t.status === 'running' ? rows.length - 0.5 : (mine.length ? Math.max(...mine) : from + 0.4);
    if (to <= from) continue;
    const color = lanes.find((l) => l.name === t.agent).color;
    const bar = svg('rect', {
      x: x(t.agent) - 5, y: y(from), width: 10, height: (to - from) * ROW, rx: 5,
      fill: color, class: `work ${t.status}`,
    });
    const state = t.status === 'error' ? tr(' (failed)') : t.status === 'running' ? tr(' (running)') : '';
    bar.append(svg('title', {}, tr("{name}'s turn: {n} steps{state}", { name: t.agent, n: t.steps, state })));
    s.append(bar);
  }

  // While someone is working, the newest signal keeps moving along its wire.
  const live = turns.some((t) => t.status === 'running');
  rows.forEach((m, i) => {
    const g = svg('g', { class: `flow-row${live && i === rows.length - 1 ? ' fresh' : ''}`, tabindex: 0 });
    g.append(svg('rect', { x: 0, y: y(i) - ROW / 2, width: W, height: ROW, class: 'hit' }));
    g.append(svg('text', { x: GUTTER - 12, y: y(i) + 4, class: 'time', 'text-anchor': 'end' }, hhmm(m.createdAt)));
    const sx = x(m.sender);
    const color = lanes.find((l) => l.name === m.sender)?.color || '#999999';
    g.style.setProperty('--c', color);
    const targets = m.targets.filter((t) => lanes.some((l) => l.name === t));
    if (!targets.length) {
      g.append(svg('circle', { cx: sx, cy: y(i), r: 5, class: 'solo' }));
      const right = sx + laneW / 2 < W - 20;
      g.append(svg('text', {
        x: right ? sx + 12 : sx - 12, y: y(i) + 4, class: 'label quiet', 'text-anchor': right ? 'start' : 'end',
      }, snippet(m.text, labelMax, code)));
    } else {
      const xs = targets.map(x);
      const far = xs.reduce((a, b) => (Math.abs(b - sx) > Math.abs(a - sx) ? b : a));
      for (const tx of xs) {
        const dir = tx > sx ? 1 : -1;
        g.append(svg('line', { x1: sx, x2: tx - dir * 9, y1: y(i), y2: y(i), class: 'wire' }));
        g.append(svg('path', { d: `M ${tx - dir * 3} ${y(i)} l ${-dir * 9} -5 l 0 10 z`, class: 'head' }));
      }
      g.append(svg('circle', { cx: sx, cy: y(i), r: 4.5, class: 'origin' }));
      const span = Math.abs(far - sx);
      g.append(svg('text', { x: (sx + far) / 2, y: y(i) - 8, class: 'label', 'text-anchor': 'middle' },
        snippet(m.text, Math.max(labelMax, Math.floor(span / 9) - 2), code)));
    }
    g.append(svg('title', {}, `#${m.id} @${m.sender}${m.targets.length ? ` → ${m.targets.map((t) => `@${t}`).join(' ')}` : ''}\n${m.text.slice(0, 600)}`));
    g.addEventListener('click', () => onPick(m.id));
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter') onPick(m.id); });
    s.append(g);
  });

  root.append(s);
  return root;
}
