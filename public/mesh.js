// The live picture of a room: every member is a station on a ring, every pair
// is joined by a wire that grows brighter the more they talk, and each new
// message crosses its wire as a spark from the sender to whoever it woke.

const NS = 'http://www.w3.org/2000/svg';
const W = 280;
const H = 192;
const CX = 140;
const CY = 86;
const RX = 92;
const RY = 54;

function svg(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v);
  if (text !== undefined) n.textContent = text;
  return n;
}

const pair = (a, b) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/**
 * Returns {el, update, pulse, relabel}. `update` takes the room's members (with
 * `agent`, `display`, `mono`, `color`, `status`, `pending`) and its messages;
 * `pulse(sender, targets)` sends a spark for one message.
 */
export function createMesh({ tr = (text) => text } = {}) {
  const el = document.createElement('div');
  el.className = 'mesh';
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img' });
  /** Set the words on the mesh; called again when the language changes. */
  const relabel = () => {
    el.title = tr('Click to replay recent traffic');
    root.setAttribute('aria-label', tr('Who is talking to whom in this room'));
  };
  relabel();
  const defs = svg('defs');
  const edgeLayer = svg('g');
  const sparkLayer = svg('g');
  const nodeLayer = svg('g');
  root.append(defs, edgeLayer, sparkLayer, nodeLayer);
  el.append(root);

  const pos = new Map();
  const nodes = new Map();
  const edges = new Map();
  const colors = new Map();
  let key = '';
  let radius = 13;
  let recent = [];
  const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  function build(members) {
    pos.clear();
    nodes.clear();
    edges.clear();
    colors.clear();
    defs.replaceChildren();
    edgeLayer.replaceChildren();
    nodeLayer.replaceChildren();
    radius = members.length > 6 ? 10 : 13;
    members.forEach((m, i) => {
      // The first member (the human) sits at the bottom, the rest go round.
      const a = Math.PI / 2 + (i * 2 * Math.PI) / members.length;
      pos.set(m.agent, members.length === 1 ? { x: CX, y: CY } : { x: CX + RX * Math.cos(a), y: CY + RY * Math.sin(a) });
      colors.set(m.agent, m.color);
    });
    members.forEach((a, i) => {
      members.slice(i + 1).forEach((b, j) => {
        const p = pos.get(a.agent);
        const q = pos.get(b.agent);
        const id = `mesh-wire-${i}-${i + 1 + j}`;
        const grad = svg('linearGradient', { id, gradientUnits: 'userSpaceOnUse', x1: p.x, y1: p.y, x2: q.x, y2: q.y });
        grad.append(svg('stop', { offset: 0, 'stop-color': a.color }), svg('stop', { offset: 1, 'stop-color': b.color }));
        defs.append(grad);
        const line = svg('line', { x1: p.x, y1: p.y, x2: q.x, y2: q.y, stroke: `url(#${id})`, class: 'edge' });
        edgeLayer.append(line);
        edges.set(pair(a.agent, b.agent), line);
      });
    });
    for (const m of members) {
      const p = pos.get(m.agent);
      const g = svg('g', { class: 'node', transform: `translate(${p.x} ${p.y})` });
      g.style.setProperty('--c', m.color);
      g.append(
        svg('circle', { class: 'halo', r: radius + 11 }),
        svg('circle', { class: 'ring', r: radius + 4.5 }),
        svg('circle', { class: 'core', r: radius }),
        svg('circle', { class: 'gloss', r: radius * 0.42, cx: -radius * 0.3, cy: -radius * 0.34 }),
        svg('text', { class: 'mono', y: 3.5 }, m.mono),
      );
      if (members.length <= 8) g.append(svg('text', { class: 'name', y: radius + 17 }, m.display));
      g.append(svg('title', {}, `${m.display} · @${m.agent}`));
      nodeLayer.append(g);
      nodes.set(m.agent, g);
    }
  }

  function update({ members, messages }) {
    const k = members.map((m) => `${m.agent}|${m.color}|${m.display}`).join(',');
    if (k !== key) {
      key = k;
      build(members);
    }
    recent = messages.filter((m) => m.kind === 'chat' && m.targets.length).slice(-12);

    const traffic = new Map();
    for (const m of messages) {
      for (const t of m.targets || []) traffic.set(pair(m.sender, t), (traffic.get(pair(m.sender, t)) || 0) + 1);
    }
    for (const [p, line] of edges) {
      const n = traffic.get(p) || 0;
      line.style.opacity = n ? Math.min(0.9, 0.3 + n * 0.07) : 0.1;
      line.style.strokeWidth = `${n ? Math.min(2.6, 1 + n * 0.18) : 1}px`;
      line.style.strokeDasharray = n ? 'none' : '1 5';
    }
    for (const m of members) {
      const g = nodes.get(m.agent);
      const cls = `node ${m.status}`;
      if (g.getAttribute('class') !== cls) g.setAttribute('class', cls);
      g.querySelector('.badge')?.remove();
      if (m.pending) {
        const badge = svg('g', { class: 'badge', transform: `translate(${radius * 0.85} ${-radius * 0.85})` });
        badge.append(svg('circle', { r: 6.5 }), svg('text', { y: 3 }, String(Math.min(m.pending, 99))));
        g.append(badge);
      }
    }
  }

  function ripple(name) {
    const g = nodes.get(name);
    if (!g) return;
    const ring = svg('circle', { class: 'ripple', r: radius + 2 });
    g.append(ring);
    ring.animate([{ transform: 'scale(1)', opacity: 0.9 }, { transform: 'scale(2.3)', opacity: 0 }],
      { duration: 700, easing: 'ease-out' }).onfinish = () => ring.remove();
  }

  function pulse(from, targets) {
    const a = pos.get(from);
    if (!a || still || !el.isConnected) return;
    for (const t of targets) {
      const b = pos.get(t);
      if (!b || t === from) continue;
      const line = edges.get(pair(from, t));
      line?.classList.add('hot');
      // A bright head and two fading followers.
      for (let i = 0; i < 3; i++) {
        const dot = svg('circle', { class: 'spark', r: 3.4 - i * 0.9 });
        dot.style.setProperty('--c', colors.get(from) || '#ffffff');
        sparkLayer.append(dot);
        const peak = 1 - i * 0.28;
        dot.animate([
          { transform: `translate(${a.x}px, ${a.y}px)`, opacity: 0 },
          { opacity: peak, offset: 0.15 },
          { opacity: peak, offset: 0.85 },
          { transform: `translate(${b.x}px, ${b.y}px)`, opacity: 0 },
        ], { duration: 850, delay: i * 70, easing: 'cubic-bezier(.45, 0, .25, 1)', fill: 'backwards' }).onfinish = () => {
          dot.remove();
          if (i === 0) {
            ripple(t);
            line?.classList.remove('hot');
          }
        };
      }
    }
  }

  el.addEventListener('click', () => {
    recent.forEach((m, i) => setTimeout(() => pulse(m.sender, m.targets), i * 420));
  });

  return { el, update, pulse, relabel };
}
