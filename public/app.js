import { renderFlow } from './flow.js';
import { renderMarkdown } from './md.js';
import { createMesh } from './mesh.js';
import { translate } from './i18n.js';

// The language is one setting of the hub (English unless someone switched it),
// so the page, the command line and the hub's own messages always agree.
let LANG = localStorage.getItem('agentroom-lang') === 'zh' ? 'zh' : 'en';
const tr = (text, params) => translate(LANG, text, params);
/** Marks a string that is looked up later, where it is shown. */
const L = (text) => text;

// ------------------------------------------------------------------ helpers

const $ = (sel) => document.querySelector(sel);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  let value;
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style') {
      // Custom properties (--c) cannot be assigned like ordinary ones.
      for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
    }
    else if (k === 'value') value = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (['checked', 'disabled', 'selected', 'hidden'].includes(k)) el[k] = true;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  if (value !== undefined) el.value = value; // after the options of a <select> exist
  return el;
}

async function api(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || tr('Request failed ({status})', { status: res.status }));
  return data;
}

function toast(text, kind = 'error') {
  const t = h('div', { class: `toast ${kind}`, text });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), kind === 'error' ? 6000 : 2500);
}

/** Run an async action from a click handler and show its error, if any. */
const act = (fn) => async (...args) => {
  try { await fn(...args); } catch (e) { toast(e.message); }
};

const pad = (n) => String(n).padStart(2, '0');
const fmtTime = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtDay = (ms) => {
  const d = new Date(ms);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return tr('Today');
  const sameYear = d.getFullYear() === today.getFullYear();
  return d.toLocaleDateString(LANG === 'zh' ? 'zh-CN' : 'en-US',
    { month: LANG === 'zh' ? 'long' : 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
};
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 1) return tr('under 1s');
  if (s < 60) return tr('{s}s', { s });
  const m = Math.floor(s / 60);
  return m < 60 ? tr('{m}m {s}s', { m, s: s % 60 }) : tr('{h}h {m}m', { h: Math.floor(m / 60), m: m % 60 });
}
const shortPath = (p) => p.replace(/^\/Users\/[^/]+/, '~');

const DRIVER_LABEL = {
  'claude-cli': L('Hub-run · Claude Code'),
  'agy-cli': L('Hub-run · Antigravity'),
  'codex-cli': L('Hub-run · Codex'),
  attached: L('Own session'),
  human: L('Human'),
};
const DRIVER_SHORT = {
  'claude-cli': L('Hub-run'), 'agy-cli': L('Hub-run'), 'codex-cli': L('Hub-run'), attached: L('Own session'), human: L('Human'),
};

// What differs between the CLIs the hub can run: where its program is found,
// what an unattended turn may do, and how hard it may think.
const MANAGED = {
  'claude-cli': {
    product: 'Claude Code', kind: 'claude', bin: 'claude',
    modes: [['acceptEdits', L('Accept file edits (default)')], ['auto', L('Auto: a classifier judges each action')],
      ['plan', L('Plan only, change nothing')], ['dontAsk', L("Don't ask: refuse anything not allowed in advance")],
      ['bypassPermissions', L('Skip all permission checks (dangerous)')]],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'agy-cli': {
    product: 'Antigravity', kind: 'antigravity', bin: 'agy',
    modes: [['accept-edits', L('Accept file edits (default)')], ['auto', L('Auto')], ['plan', L('Plan only, change nothing')]],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'codex-cli': {
    product: 'Codex', kind: 'codex', bin: 'codex',
    modes: [['workspace-write', L('May edit files in the project directory (default)')], ['read-only', L('Read-only')],
      ['danger-full-access', L('No sandbox (dangerous)')]],
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
};
const STATUS = {
  working: [L('Working'), L('Running a turn')],
  listening: [L('Listening'), L('Its session is waiting; a message reaches it at once')],
  ready: [L('Standing by'), L('The hub wakes it when a message addresses it')],
  online: [L('Online'), L('Connected, but not waiting for messages right now')],
  offline: [L('Not connected'), L('Messages stay in its inbox until it next looks')],
  human: [L('You'), ''],
};
const TASK_COLS = [['todo', L('To do')], ['doing', L('In progress')], ['blocked', L('Blocked')], ['done', L('Done')]];

// -------------------------------------------------------------------- state

const S = {
  rooms: [], agents: [], human: 'user', bins: {}, url: location.origin,
  roomId: null, room: null, members: [], messages: [], turns: new Map(), tasks: [],
  live: new Map(),      // running turn id -> its latest activity
  expanded: new Map(),  // turn id -> activity list, for opened work logs
  unseen: new Set(),    // rooms with messages that arrived while looking elsewhere
  tab: 'chat',
  to: new Set(),        // recipients picked in the composer; empty means every agent
  draft: '',
  connected: false,
  loaded: false,
};

const memberOf = (name) => S.members.find((m) => m.agent === name);
// Names the hub gives out by itself, in both spellings. They are stored as
// they were created, so they are shown in whichever language is on now.
const DEFAULT_NAMES = [['我', 'Me'], ['Claude 会话', 'Claude session'], ['Codex 会话', 'Codex session'], ['Antigravity 会话', 'Antigravity session']];
/** A member's display name: a default one follows the language, anything else is left alone. */
function shown(m) {
  const display = m.display || '';
  for (const [zh, en] of DEFAULT_NAMES) {
    for (const base of [zh, en]) {
      const rest = display.slice(base.length); // "" or " 2" for a second session
      if (display.startsWith(base) && /^( \d+)?$/.test(rest)) return tr(en) + rest;
    }
  }
  return display;
}
function who(name) {
  const m = memberOf(name) || S.agents.find((a) => a.name === name);
  return m ? { name, display: shown(m), color: m.color || '#888888' } : { name, display: name, color: '#888888' };
}
const names = (list) => list.join(tr(', '));
const mentionNames = () => [...S.members.flatMap((m) => [m.agent, m.display, shown(m)]), 'all', 'everyone', '所有人'];

// ------------------------------------------------------------------ sidebar

function renderSidebar() {
  const nav = $('#rooms');
  nav.replaceChildren(...S.rooms.map((r) => h('button', {
    class: `room-item${r.id === S.roomId ? ' active' : ''}`,
    onclick: () => selectRoom(r.id),
    title: r.cwd,
  },
  h('span', { class: 'room-name', text: r.name }),
  r.running.length ? h('span', { class: 'spinner', title: tr('{names} working', { names: names(r.running) }) }) : null,
  r.paused ? h('span', { class: 'tag warn', text: tr('Paused') }) : null,
  S.unseen.has(r.id) ? h('span', { class: 'unseen' }) : null)));
  if (!S.rooms.length) nav.append(h('div', { class: 'hint', text: tr('No rooms yet') }));
  $('#conn').replaceChildren(
    h('span', { class: `led ${S.connected ? 'on' : 'off'}` }),
    S.connected ? tr('Hub connected') : tr('Hub connection lost, reconnecting…'),
  );
}

// --------------------------------------------------------------------- main

/** Two letters that tell the members apart: "Claude Code" → CC, "Codex" → Co, a CJK name → its first character. */
function monogram(name) {
  const s = String(name || '?').trim();
  if (!/^[\x20-\x7e]/.test(s)) return [...s][0];
  const words = s.split(/[\s_-]+/).filter(Boolean);
  const two = words.length > 1 && /^[A-Z0-9]/.test(words[1]) ? words[0][0] + words[1][0] : s.slice(0, 2);
  return two[0].toUpperCase() + two.slice(1);
}

function avatar(a, small, busy) {
  return h('span', {
    class: `avatar${small ? ' small' : ''}${busy ? ' busy' : ''}`, style: { '--c': a.color }, text: monogram(shown(a)),
  });
}

const eq = () => h('span', { class: 'eq' }, h('i'), h('i'), h('i'));

// When each message first appeared, so that it slides in exactly once even if
// the timeline is redrawn while it is still moving.
const born = new Map();
let primed = false; // false while a room's history is drawn for the first time
function entering(el) {
  if (!el.id) return el;
  const now = performance.now();
  if (!born.has(el.id)) born.set(el.id, primed ? now : -1e9);
  const age = now - born.get(el.id);
  if (age < 500) {
    el.classList.add('enter');
    el.style.animationDelay = `${-age}ms`;
  }
  return el;
}

/** Tint the room with the colours of the agents that are working in it. */
function ambient() {
  const main = $('#main');
  const colors = [...S.turns.values()].filter((t) => t.status === 'running').map((t) => who(t.agent).color);
  main.style.setProperty('--live-on', colors.length ? '1' : '0');
  if (colors.length) {
    main.style.setProperty('--live-a', colors[0]);
    main.style.setProperty('--live-b', colors[1] || colors[0]);
  }
}

function roomHead() {
  const r = S.room;
  const openTasks = S.tasks.filter((t) => t.status !== 'done').length;
  const tab = (id, label) => h('button', {
    class: `tab${S.tab === id ? ' active' : ''}`,
    onclick: () => { S.tab = id; renderMain(); },
  }, label);

  const busy = [...S.turns.values()].filter((t) => t.status === 'running').map((t) => who(t.agent).display);
  return h('header', { class: 'room-head' },
    h('div', { class: 'room-title' },
      h('h1', { text: r.name }),
      h('span', { class: 'cwd', title: r.cwd, text: shortPath(r.cwd) })),
    h('span', { class: `live-pill${busy.length ? ' on' : ''}`, title: busy.length ? tr('{names} working', { names: names(busy) }) : tr('No agent is working') },
      h('i'), busy.length ? tr(busy.length === 1 ? L('{n} agent working') : L('{n} agents working'), { n: busy.length }) : tr('Idle')),
    h('div', { class: 'tabs' }, tab('chat', tr('Chat')), tab('flow', tr('Sequence')),
      tab('tasks', openTasks ? tr('Tasks {n}', { n: openTasks }) : tr('Tasks'))),
    h('div', { class: 'head-actions' },
      r.hops > 0 ? h('span', {
        class: `hops${r.hops >= r.hopLimit * 0.75 ? ' warn' : ''}`,
        title: tr('How many times in a row agents have woken each other. It resets when you speak; at the limit the room pauses, so they cannot loop forever.'),
        text: tr('Wake chain {n}/{max}', { n: r.hops, max: r.hopLimit }),
      }) : null,
      h('button', {
        class: r.paused ? 'primary' : 'ghost',
        title: r.paused ? tr('Resume waking and deliver the messages that were held back') : tr('While paused, messages are still recorded but wake no agent'),
        onclick: act(() => api(`/api/rooms/${r.id}`, 'PATCH', { paused: !r.paused })),
      }, r.paused ? tr('▶ Resume') : tr('⏸ Pause waking')),
      h('button', { class: 'ghost icon', title: tr('Room settings'), onclick: roomSettings }, '⋯')));
}

/** Redraw only the header, so the view below keeps its scroll and draft. */
function refreshHead() {
  const old = document.querySelector('#main > .room-head');
  if (old && S.room) old.replaceWith(roomHead());
}

function renderMain() {
  const main = $('#main');
  if (!S.loaded) return main.replaceChildren(h('div', { class: 'empty', text: tr('Loading…') }));
  if (!S.room) return main.replaceChildren(welcome());

  let view;
  if (S.tab === 'flow') {
    view = h('section', { class: 'view flow-view' });
    requestAnimationFrame(() => {
      view.replaceChildren(renderFlow({
        tr, members: S.members.map((m) => ({ ...m, display: shown(m) })), messages: S.messages, turns: [...S.turns.values()],
        width: view.clientWidth,
        onPick: (id) => { S.tab = 'chat'; renderMain(); focusMessage(id); },
      }));
      view.scrollTop = view.scrollHeight;
    });
  } else if (S.tab === 'tasks') view = tasksView();
  else view = chatView();
  main.replaceChildren(roomHead(), view);
  if (S.tab === 'chat') {
    scrollToEnd(true);
    $('#draft')?.focus();
  }
  return undefined;
}

function welcome() {
  const none = !S.agents.some((a) => a.driver !== 'human');
  const stations = [['Claude Code', '#d97757'], ['Codex', '#9333ea'], ['Antigravity', '#4285f4']];
  return h('div', { class: 'welcome' },
    h('div', { class: 'orbit', 'aria-hidden': 'true' },
      h('span', { class: 'hub' }),
      stations.map(([display, color], i) => h('span', { class: 'arm', style: { '--c': color, animationDelay: `${(-22 * i) / 3}s` } },
        avatar({ display, color }), h('span', { class: 'beam' })))),
    h('div', { class: 'welcome-card' },
      h('h1', {}, tr('Let your agents '), h('em', { text: tr('talk to each other') })),
      h('p', { text: tr('Create a room, point it at a project directory and add Claude Code, Codex and Antigravity. Say one thing here and they wake up, @mention each other until the job is done, and all of it shows up on this page.') }),
      h('ul', { class: 'bins' }, Object.values(MANAGED).map((d) => h('li', {},
        h('span', { class: `led ${S.bins[d.bin] ? 'on' : 'off'}` }), `${d.product} `,
        h('code', { text: S.bins[d.bin] || tr('CLI not found') })))),
      none ? h('p', { class: 'hint', text: tr('No CLI the hub can run was found. Add one by hand under Members, or let an agent session join by itself.') }) : null,
      h('button', { class: 'primary big', onclick: newRoom }, tr('New room'))));
}

// --------------------------------------------------------------------- chat

function chatView() {
  const timeline = h('div', { id: 'timeline', class: 'timeline' });
  const view = h('section', { class: 'view chat-view' }, timeline, h('div', { id: 'banner' }), composer());
  fillTimeline(timeline);
  queueMicrotask(renderBanner);
  return view;
}

function turnSummary(t) {
  if (!t || t.status === 'running') return null;
  const open = S.expanded.has(t.id);
  const bits = [tr(t.steps === 1 ? L('{n} step') : L('{n} steps'), { n: t.steps }), fmtDur((t.endedAt || t.startedAt) - t.startedAt)];
  if (t.costUsd >= 0.005) bits.push(tr('about ${cost}', { cost: t.costUsd.toFixed(2) }));
  const box = h('div', { class: 'worklog' });
  box.append(h('button', {
    class: 'worklog-toggle',
    onclick: act(async () => {
      if (S.expanded.has(t.id)) S.expanded.delete(t.id);
      else S.expanded.set(t.id, (await api(`/api/turns/${t.id}/activity`)).activity);
      refreshTimeline();
    }),
  }, h('span', { class: 'caret', text: open ? '▾' : '▸' }), tr('Work log · {summary}', { summary: bits.join(' · ') })));
  if (open) box.append(activityList(S.expanded.get(t.id)));
  return box;
}

const ACT_ICON = { tool: '❯', text: '“', info: '·', error: '✕' };
function activityList(list) {
  if (!list.length) return h('div', { class: 'acts' }, h('div', { class: 'act quiet', text: tr('No steps were recorded') }));
  return h('div', { class: 'acts' }, list.map((a) => h('div', { class: `act ${a.kind}`, title: a.detail || '' },
    h('span', { class: 'act-icon', text: ACT_ICON[a.kind] || '·' }),
    h('span', { class: 'act-label', text: a.label }),
    a.detail ? h('span', { class: 'act-detail', text: a.detail }) : null)));
}

function messageEl(m, hostTurn) {
  if (m.kind === 'system') {
    const t = m.turnId ? S.turns.get(m.turnId) : null;
    return h('div', { class: 'sys', id: `m-${m.id}` },
      h('span', { class: 'sys-text', text: m.text }),
      t && t.status === 'error' ? h('button', {
        class: 'ghost small', onclick: act(() => api(`/api/turns/${t.id}/retry`, 'POST', {})),
        title: tr('Deliver the messages that started this turn to it again'),
      }, tr('Retry')) : null,
      hostTurn ? turnSummary(hostTurn) : null);
  }
  const a = who(m.sender);
  const body = h('div', { class: 'md' });
  body.append(renderMarkdown(m.text, mentionNames()));
  return h('article', { class: `msg${m.sender === S.human ? ' mine' : ''}`, id: `m-${m.id}`, style: { '--c': a.color } },
    avatar(a),
    h('div', { class: 'msg-main' },
      h('div', { class: 'msg-head' },
        h('span', { class: 'who', text: a.display }),
        m.targets.length ? h('span', { class: 'to', title: tr('This message woke these members') },
          '→', m.targets.map((t) => h('span', { class: 'to-chip', style: { '--c': who(t).color }, text: `@${t}` }))) : null,
        h('time', { text: fmtTime(m.createdAt), title: new Date(m.createdAt).toLocaleString() }),
        h('span', { class: 'msg-id', title: tr('Agents refer to messages by this number'), text: `#${m.id}` })),
      h('div', { class: 'bubble' }, body),
      hostTurn ? turnSummary(hostTurn) : null));
}

function runningCard(t) {
  const a = who(t.agent);
  const card = h('article', { class: 'msg running', id: `turn-${t.id}`, style: { '--c': a.color } },
    avatar(a, false, true),
    h('div', { class: 'msg-main' },
      h('div', { class: 'msg-head' },
        h('span', { class: 'who', text: a.display }),
        h('span', { class: 'working' }, eq(), tr('working '),
          h('span', { class: 'elapsed', 'data-start': t.startedAt, text: fmtDur(Date.now() - t.startedAt) })),
        h('button', { class: 'ghost small', onclick: act(() => api(`/api/turns/${t.id}/cancel`, 'POST', {})) }, tr('Stop'))),
      h('div', { class: 'live', id: `live-${t.id}` })));
  fillLive(card.querySelector('.live'), t.id);
  return card;
}

function fillLive(box, turnId) {
  const list = S.live.get(turnId) || [];
  box.replaceChildren(list.length ? activityList(list.slice(-6)) : h('div', { class: 'act quiet', text: tr('Starting…') }));
}

function fillTimeline(box) {
  // The work log of a turn hangs under the last message that turn produced.
  const host = new Map();
  for (const m of S.messages) if (m.turnId) host.set(m.turnId, m.id);
  const items = S.messages.map((m) => ({ at: m.createdAt, m }));
  for (const t of S.turns.values()) {
    if (t.status !== 'running' && !host.has(t.id)) items.push({ at: t.endedAt || t.startedAt, turn: t });
  }
  items.sort((x, y) => x.at - y.at);

  const nodes = [];
  let day = '';
  for (const it of items) {
    const d = fmtDay(it.at);
    if (d !== day) {
      day = d;
      nodes.push(h('div', { class: 'day' }, h('span', { text: d })));
    }
    if (it.m) nodes.push(entering(messageEl(it.m, host.get(it.m.turnId) === it.m.id ? S.turns.get(it.m.turnId) : null)));
    else {
      const a = who(it.turn.agent);
      const why = it.turn.status === 'cancelled' ? tr("{name}'s turn was stopped", { name: a.display })
        : tr('{name} read the messages and had nothing to add', { name: a.display });
      nodes.push(h('div', { class: 'sys quiet' }, h('span', { class: 'sys-text', text: why }), turnSummary(it.turn)));
    }
  }
  for (const t of S.turns.values()) if (t.status === 'running') nodes.push(entering(runningCard(t)));
  primed = true;
  if (!nodes.length) {
    nodes.push(h('div', { class: 'empty' },
      h('p', { text: tr('The room is empty.') }),
      h('p', { class: 'hint', text: tr('Say something below. By default it wakes every agent in the room; you can also @mention just one.') })));
  }
  box.replaceChildren(...nodes);
}

function nearEnd() {
  const box = $('#timeline');
  return !box || box.scrollHeight - box.scrollTop - box.clientHeight < 140;
}
function scrollToEnd(force) {
  const box = $('#timeline');
  if (box && (force || nearEnd())) box.scrollTop = box.scrollHeight;
}
function refreshTimeline() {
  const box = $('#timeline');
  if (!box) return;
  const stick = nearEnd();
  const top = box.scrollTop;
  fillTimeline(box);
  box.scrollTop = stick ? box.scrollHeight : top;
}
function focusMessage(id) {
  requestAnimationFrame(() => {
    const el = document.getElementById(`m-${id}`);
    if (!el) return;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
  });
}

function renderBanner() {
  const box = $('#banner');
  if (!box || !S.room) return;
  if (!S.room.paused) return box.replaceChildren();
  const why = S.room.pauseReason === 'hop_limit'
    ? tr('Agents woke each other more than {n} times in a row, so waking is paused.', { n: S.room.hopLimit })
    : tr('Waking is paused: messages are still recorded but wake no agent.');
  box.replaceChildren(h('div', { class: 'banner' }, why,
    h('button', { class: 'primary small', onclick: act(() => api(`/api/rooms/${S.room.id}`, 'PATCH', { paused: false })) }, tr('Resume'))));
}

function composer() {
  const agents = S.members.filter((m) => m.driver !== 'human');
  const chip = (label, on, onclick, color) => h('button', {
    type: 'button', class: `chip${on ? ' on' : ''}`, onclick, style: color ? { '--c': color } : null,
  }, label);
  const chips = h('div', { class: 'to-row' },
    h('span', { class: 'to-label', text: tr('To') }),
    chip(tr('All agents'), !S.to.size, () => { S.to.clear(); redrawComposer(); }),
    agents.map((m) => chip(`@${m.agent}`, S.to.has(m.agent), () => {
      if (S.to.has(m.agent)) S.to.delete(m.agent); else S.to.add(m.agent);
      if (S.to.size === agents.length) S.to.clear();
      redrawComposer();
    }, m.color)),
    !agents.length ? h('span', { class: 'hint', text: tr('No agents in this room yet. Add members on the right.') }) : null);

  const input = h('textarea', {
    id: 'draft', rows: 1, value: S.draft,
    placeholder: tr('Message the room…  Enter to send, Shift+Enter for a new line'),
    oninput: (e) => {
      S.draft = e.target.value;
      e.target.style.height = 'auto';
      e.target.style.height = `${Math.min(e.target.scrollHeight, 220)}px`;
    },
    onkeydown: (e) => {
      // Enter also confirms an IME candidate; that must not send the message.
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        send();
      }
    },
  });
  const send = act(async () => {
    const text = S.draft.trim();
    if (!text) return;
    const to = [...S.to].filter((n) => memberOf(n));
    S.draft = '';
    input.value = '';
    input.style.height = 'auto';
    try {
      await api(`/api/rooms/${S.roomId}/messages`, 'POST', { text, to });
    } catch (e) {
      S.draft = text;
      input.value = text;
      throw e;
    }
  });
  return h('form', { id: 'composer', class: 'composer', onsubmit: (e) => { e.preventDefault(); send(); } },
    chips,
    h('div', { class: 'input-row' }, input, h('button', { class: 'primary', type: 'submit' }, tr('Send ➤'))));
}

function redrawComposer() {
  const old = $('#composer');
  if (!old) return;
  const focused = document.activeElement?.id === 'draft';
  old.replaceWith(composer());
  if (focused) $('#draft').focus();
}

// ------------------------------------------------------------------ members

const mesh = createMesh({ tr: (text) => tr(text) });

/** The numbers and the picture at the top of the members panel. */
function refreshPulse() {
  const box = $('#stats');
  if (!box) return;
  mesh.update({ members: S.members.map((m) => ({ ...m, display: shown(m), mono: monogram(shown(m)) })), messages: S.messages });
  const chat = S.messages.filter((m) => m.kind === 'chat');
  const wakes = chat.reduce((n, m) => n + m.targets.filter((t) => t !== S.human).length, 0);
  const stat = (n, label, tip) => h('div', { class: 'stat', title: tip }, h('b', { text: n }), h('span', { text: label }));
  box.replaceChildren(
    stat(chat.length, tr('Messages'), tr('Messages in this room')),
    stat(wakes, tr('Wake-ups'), tr('Times an agent was woken by a message')),
    stat(S.turns.size, tr('Turns'), tr('Turns the agents have run')));
}

function renderMembers() {
  const box = $('#members');
  $('#app').classList.toggle('no-room', !S.room);
  if (!S.room) return box.replaceChildren();
  // The frame is built once: redrawing it would restart the mesh's animations.
  if (!$('#member-list')) {
    box.replaceChildren(
      h('div', { class: 'panel-head' }, h('span', { text: tr('LIVE MESH') })),
      h('div', { class: 'mesh-card' }, mesh.el, h('div', { class: 'stats', id: 'stats' })),
      h('div', { class: 'panel-head' }, h('span', { id: 'member-count' }),
        h('button', { class: 'ghost small', onclick: () => addMemberDialog(S.agents.filter((a) => !memberOf(a.name))) }, tr('＋ Add'))),
      h('div', { class: 'member-list', id: 'member-list' }),
      h('div', { class: 'panel-note' },
        h('p', { text: tr('Members that are standing by are run by the hub: when a message addresses one, the hub starts its CLI and resumes its conversation in this room.') }),
        h('p', { text: tr('A session you already have open can join too: tell it to run agentroom join, or press Add.') })));
  }
  $('#member-count').textContent = tr('MEMBERS · {n}', { n: S.members.length });
  $('#member-list').replaceChildren(...S.members.map((m) => {
    const [label, tip] = (STATUS[m.status] || [m.status, '']).map((x) => (x ? tr(x) : x));
    const working = m.status === 'working';
    return h('button', { class: `member${working ? ' working' : ''}`, onclick: () => memberDialog(m.agent), title: tip, style: { '--c': m.color } },
      avatar(m, false, working),
      h('span', { class: 'member-main' },
        h('span', { class: 'member-name', text: shown(m) }),
        h('span', { class: 'member-sub', title: tr(DRIVER_LABEL[m.driver]), text: `@${m.agent} · ${tr(DRIVER_SHORT[m.driver] || m.driver)}` })),
      h('span', { class: 'member-side' },
        h('span', { class: `status ${m.status}` }, working ? eq() : h('span', { class: 'led' }), label),
        m.pending ? h('span', { class: 'tag warn', title: tr('Messages addressed to it that it has not seen yet'), text: tr('{n} pending', { n: m.pending }) }) : null));
  }));
  refreshPulse();
}

// ------------------------------------------------------------------- modals

function modal(title, body, { wide } = {}) {
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const wrap = h('div', { class: 'modal-wrap', onmousedown: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: `modal${wide ? ' wide' : ''}` },
      h('div', { class: 'modal-head' }, h('h2', { text: title }), h('button', { class: 'ghost icon', onclick: close }, '✕')),
      h('div', { class: 'modal-body' }, body(close))));
  document.addEventListener('keydown', onKey);
  $('#modal-root').append(wrap);
  wrap.querySelector('input:not([type=checkbox]), textarea, select')?.focus();
  return close;
}

const field = (label, control, hint) => h('label', { class: 'field' },
  h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint' }, hint) : null);

function copyable(text) {
  return h('div', { class: 'copy' }, h('code', { text }),
    h('button', { class: 'ghost small', type: 'button', onclick: () => navigator.clipboard.writeText(text).then(() => toast(tr('Copied'), 'ok')) }, tr('Copy')));
}

function newRoom() {
  modal(tr('New room'), (close) => {
    const name = h('input', { type: 'text', placeholder: tr('e.g. payments refactor') });
    const cwd = h('input', { type: 'text', placeholder: '/Users/you/code/project', value: S.rooms.at(-1)?.cwd || '' });
    const picks = S.agents.filter((a) => a.driver !== 'human').map((a) => ({
      a, box: h('input', { type: 'checkbox', checked: true }),
    }));
    return h('form', {
      class: 'form',
      onsubmit: act(async (e) => {
        e.preventDefault();
        const room = await api('/api/rooms', 'POST', {
          name: name.value, cwd: cwd.value,
          members: [S.human, ...picks.filter((p) => p.box.checked).map((p) => p.a.name)],
        });
        close();
        await refreshState();
        selectRoom(room.id);
      }),
    },
    field(tr('Room name'), name),
    field(tr('Project directory'), cwd, tr('Every member works in this directory. Hub-run agents start with it as their working directory.')),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: tr('Members') }),
      picks.length ? picks.map((p) => h('label', { class: 'check' }, p.box, avatar(p.a, true),
        h('span', { text: p.a.display }), h('span', { class: 'hint', text: `@${p.a.name} · ${tr(DRIVER_LABEL[p.a.driver])}` })))
        : h('span', { class: 'hint', text: tr('No agents yet. You can add them after creating the room.') })),
    h('div', { class: 'form-actions' }, h('button', { class: 'primary', type: 'submit' }, tr('Create'))));
  });
}

function roomSettings() {
  const r = S.room;
  modal(tr('Room settings'), (close) => {
    const name = h('input', { type: 'text', value: r.name });
    const cwd = h('input', { type: 'text', value: r.cwd });
    const hop = h('input', { type: 'number', min: 1, max: 500, value: r.hopLimit });
    return h('form', {
      class: 'form',
      onsubmit: act(async (e) => {
        e.preventDefault();
        await api(`/api/rooms/${r.id}`, 'PATCH', { name: name.value, cwd: cwd.value, hopLimit: Number(hop.value) });
        close();
      }),
    },
    field(tr('Room name'), name),
    field(tr('Project directory'), cwd, tr('Changing the directory makes every member start a fresh conversation in this room.')),
    field(tr('Wake chain limit'), hop, tr('How many times agents may wake each other in a row, without you in between, before the room pauses.')),
    h('div', { class: 'form-actions' },
      h('button', {
        class: 'danger', type: 'button',
        onclick: act(async () => {
          if (!confirm(tr('Delete the room "{name}" and all of its messages? This cannot be undone.', { name: r.name }))) return;
          await api(`/api/rooms/${r.id}`, 'DELETE');
          close();
          S.roomId = null;
          await refreshState();
          selectRoom(S.rooms[0]?.id || null);
        }),
      }, tr('Delete room')),
      h('button', { class: 'primary', type: 'submit' }, tr('Save'))));
  });
}

function connectGuide(name) {
  const text = h('pre', { class: 'prompt-text', text: tr('Loading…') });
  const room = S.room?.name || 'team';
  api(`/api/prompt?agent=${encodeURIComponent(name)}&room=${encodeURIComponent(room)}`)
    .then((r) => { text.textContent = r.text; }).catch((e) => { text.textContent = e.message; });
  return h('div', { class: 'guide' },
    h('div', { class: 'guide-label', text: tr('Easiest: send this sentence to the session you have open') }),
    h('p', { class: 'hint', text: tr('It joins this room from its own shell and starts waiting for messages. No MCP to configure, nothing to restart, and it keeps its context.') }),
    h('div', { class: 'prompt-box' }, text,
      h('button', { class: 'primary small', type: 'button', onclick: () => navigator.clipboard.writeText(text.textContent).then(() => toast(tr('Copied'), 'ok')) }, tr('Copy'))),
    h('div', { class: 'guide-label', text: tr('Or: register the hub as an MCP server') }),
    h('p', { class: 'hint', text: tr('Run the command for your agent (keep the server name agentroom), then have it reload its MCP servers:') }),
    h('div', { class: 'guide-label', text: 'Claude Code' }),
    copyable(`claude mcp add --transport http agentroom "${S.url}/mcp?agent=${name}"`),
    h('div', { class: 'guide-label', text: 'Codex' }),
    copyable(`codex mcp add agentroom --url "${S.url}/mcp?agent=${name}"`),
    h('div', { class: 'guide-label', text: 'Antigravity' }),
    copyable(`agy mcp add agentroom "${S.url}/mcp?agent=${name}"`),
    h('div', { class: 'guide-label', text: tr('Other MCP agents: HTTP MCP address') }),
    copyable(`${S.url}/mcp?agent=${name}`),
    h('p', { class: 'hint', text: tr('Once connected, tell it: "Join the AgentRoom room and wait for messages with room_wait when idle." While it is inside room_wait it shows as Listening and wakes the moment a message addresses it.') }));
}

function parseEnv(text) {
  const env = {};
  for (const line of text.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

/** Form fields for an agent's settings. Returns the nodes and a reader. */
function agentFields(agent) {
  const c = agent.config || {};
  const display = h('input', { type: 'text', value: shown(agent) });
  const color = h('input', { type: 'color', value: agent.color || '#888888' });
  const nodes = [h('div', { class: 'row' }, field(tr('Display name'), display), field(tr('Colour'), color))];
  let read = () => ({});

  const managed = MANAGED[agent.driver];
  if (managed) {
    const found = S.bins[managed.bin];
    const { modes } = managed;
    const bin = h('input', { type: 'text', value: c.bin || '', placeholder: found || tr('Absolute path to the executable') });
    const model = h('input', { type: 'text', value: c.model || '', placeholder: tr('Default') });
    const mode = h('select', { value: c.permissionMode || modes[0][0] }, modes.map(([v, l]) => h('option', { value: v, text: tr(l) })));
    const effort = h('select', { value: c.effort || '' },
      [['', tr('Default')], ...managed.efforts.map((e) => [e, e])].map(([v, l]) => h('option', { value: v, text: l })));
    const extra = h('input', { type: 'text', value: (c.extraArgs || []).join(' '), placeholder: tr('Separated by spaces') });
    const env = h('textarea', {
      rows: 2, placeholder: tr('KEY=VALUE, one per line'),
      value: Object.entries(c.env || {}).map(([k, v]) => `${k}=${v}`).join('\n'),
    });
    nodes.push(
      field(tr('Executable'), bin, found ? tr('Leave empty to use the detected {path}', { path: found }) : tr('Not detected. Enter an absolute path.')),
      h('div', { class: 'row' }, field(tr('Model'), model), field(tr('Reasoning effort'), effort)),
      field(tr('Permission mode'), mode, tr('Hub-run turns are unattended: an action that would need confirmation is allowed or refused by this mode instead of prompting.')),
      field(tr('Extra CLI arguments'), extra),
      field(tr('Environment variables'), env, tr("For example proxy settings. The hub's own environment is passed to the agent as it is.")),
      agent.driver !== 'agy-cli' ? null : h('div', { class: 'guide' },
        h('p', { text: tr('Optional: to let it use the room tools during a turn (read history, post interim messages, update the task board), run this once in a terminal:') }),
        copyable(`agy mcp add agentroom "${S.url}/mcp?agent=${agent.name}"`),
        h('p', { class: 'hint', text: tr('It collaborates fine without it: new messages are handed to it when it wakes, and its reply is posted to the room. Claude Code and Codex do not need this step.') })));
    read = () => ({
      bin: bin.value, model: model.value, permissionMode: mode.value, effort: effort.value,
      extraArgs: extra.value.split(/\s+/).filter(Boolean), env: parseEnv(env.value),
    });
  } else if (agent.driver === 'attached') {
    const wake = h('textarea', { rows: 2, value: c.wakeCommand || '', placeholder: tr('e.g. tmux send-keys -t claude "check AgentRoom for new messages" Enter') });
    nodes.push(
      field(tr('Wake command (optional)'), wake, tr('When a message addresses it while it is not listening, the hub runs this shell command to nudge it. Available variables: $AGENTROOM_ROOM_NAME, $AGENTROOM_FROM, $AGENTROOM_TEXT, $AGENTROOM_COUNT.')),
      connectGuide(agent.name));
    read = () => ({ wakeCommand: wake.value });
  }
  return { nodes, read: () => ({ display: display.value, color: color.value, config: read() }) };
}

function memberDialog(name) {
  const agent = S.agents.find((a) => a.name === name);
  const m = memberOf(name);
  if (!agent) return;
  modal(`${shown(agent)} · @${agent.name}`, (close) => {
    const f = agentFields(agent);
    return h('form', {
      class: 'form',
      onsubmit: act(async (e) => {
        e.preventDefault();
        await api(`/api/agents/${name}`, 'PATCH', f.read());
        close();
        toast(tr('Saved'), 'ok');
      }),
    },
    h('div', { class: 'kv' }, h('span', { text: tr('Connection') }), h('span', { text: tr(DRIVER_LABEL[agent.driver]) })),
    f.nodes,
    h('div', { class: 'form-actions' },
      m && agent.driver !== 'human' ? h('button', {
        class: 'ghost', type: 'button',
        title: tr('The next turn starts a fresh conversation, without the earlier context'),
        disabled: !m.hasSession,
        onclick: act(async () => {
          await api(`/api/rooms/${S.roomId}/members/${name}/reset`, 'POST', {});
          close();
          toast(tr("{name}'s conversation in this room was reset", { name: shown(agent) }), 'ok');
        }),
      }, tr('Reset conversation')) : null,
      m && name !== S.human ? h('button', {
        class: 'danger', type: 'button',
        onclick: act(async () => {
          await api(`/api/rooms/${S.roomId}/members/${name}`, 'DELETE');
          close();
        }),
      }, tr('Remove from room')) : null,
      h('button', { class: 'primary', type: 'submit' }, tr('Save'))));
  }, { wide: agent.driver === 'attached' });
}

function newAgentForm(onDone) {
  const name = h('input', { type: 'text', placeholder: tr('lowercase letters, digits, -; e.g. reviewer'), pattern: '[a-z0-9][a-z0-9_\\-]{0,31}', required: true });
  const display = h('input', { type: 'text', placeholder: tr('Display name (optional)') });
  const driver = h('select', { value: 'attached' },
    ['attached', ...Object.keys(MANAGED)].map((d) => h('option', { value: d, text: tr(DRIVER_LABEL[d]) })));
  return h('form', {
    class: 'form',
    onsubmit: act(async (e) => {
      e.preventDefault();
      const kind = MANAGED[driver.value]?.kind || 'custom';
      const agent = await api('/api/agents', 'POST', { name: name.value.trim().toLowerCase(), display: display.value || name.value, driver: driver.value, kind });
      await onDone(agent);
    }),
  },
  h('div', { class: 'row' }, field(tr('Name (used in @mentions)'), name), field(tr('Display name'), display)),
  field(tr('Connection'), driver, tr('"Hub-run": the hub starts its CLI on demand. "Own session": a session that is already open and joins by itself.')),
  h('div', { class: 'form-actions' }, h('button', { class: 'primary', type: 'submit' }, tr('Create and add'))));
}

function addMemberDialog(others) {
  modal(tr('Add member'), (close) => h('div', { class: 'form' },
    others.length ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: tr('Existing members') }),
      others.map((a) => h('button', {
        class: 'pick', type: 'button',
        onclick: act(async () => {
          await api(`/api/rooms/${S.roomId}/members`, 'POST', { agent: a.name });
          close();
        }),
      }, avatar(a, true), h('span', { text: shown(a) }), h('span', { class: 'hint', text: `@${a.name} · ${tr(DRIVER_LABEL[a.driver])}` })))) : null,
    h('div', { class: 'field-label', text: tr('Create a new one') }),
    newAgentForm(async (agent) => {
      await api(`/api/rooms/${S.roomId}/members`, 'POST', { agent: agent.name });
      close();
      await refreshState();
      if (agent.driver === 'attached') memberDialog(agent.name);
    })));
}

function manageAgents() {
  modal(tr('Manage members'), (close) => h('div', { class: 'form' },
    h('p', { class: 'hint', text: tr('Every member known to this hub. Any of them can be added to any room.') }),
    S.agents.map((a) => h('div', { class: 'pick static' }, avatar(a, true),
      h('span', { text: shown(a) }), h('span', { class: 'hint', text: `@${a.name} · ${tr(DRIVER_LABEL[a.driver])}` }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'ghost small', type: 'button', onclick: () => { close(); memberDialog(a.name); } }, tr('Settings')),
      a.driver !== 'human' ? h('button', {
        class: 'ghost small', type: 'button',
        onclick: act(async () => {
          if (!confirm(tr('Delete member @{name}? It will be removed from every room.', { name: a.name }))) return;
          await api(`/api/agents/${a.name}`, 'DELETE');
          close();
        }),
      }, tr('Delete')) : null)),
    h('div', { class: 'field-label', text: tr('New member') }),
    newAgentForm(async (agent) => {
      if (S.roomId) await api(`/api/rooms/${S.roomId}/members`, 'POST', { agent: agent.name });
      close();
      await refreshState();
    })));
}

// -------------------------------------------------------------------- tasks

function tasksView() {
  const assignees = [['', tr('Unassigned')], ...S.members.map((m) => [m.agent, shown(m)])];
  const card = (t) => h('div', { class: `task ${t.status}` },
    h('div', { class: 'task-top' },
      h('div', { class: 'task-title', text: t.title }),
      h('button', { class: 'task-del', title: tr('Delete task'), onclick: act(() => api(`/api/tasks/${t.id}`, 'DELETE')) }, '✕')),
    t.detail ? h('div', { class: 'task-detail', text: t.detail }) : null,
    h('div', { class: 'task-foot' },
      h('select', {
        value: t.assignee || '', class: 'mini', title: tr('Assignee'),
        style: t.assignee ? { '--c': who(t.assignee).color } : null,
        onchange: act((e) => api(`/api/tasks/${t.id}`, 'PATCH', { assignee: e.target.value })),
      }, assignees.map(([v, l]) => h('option', { value: v, text: v ? `@${v}` : l }))),
      h('select', {
        value: t.status, class: 'mini status', title: tr('Status'),
        onchange: act((e) => api(`/api/tasks/${t.id}`, 'PATCH', { status: e.target.value })),
      }, TASK_COLS.map(([v, l]) => h('option', { value: v, text: tr(l) })))));
  const title = h('input', { type: 'text', placeholder: tr('Add a task, Enter to confirm') });
  const add = h('form', {
    class: 'task-add',
    onsubmit: act(async (e) => {
      e.preventDefault();
      if (!title.value.trim()) return;
      await api(`/api/rooms/${S.roomId}/tasks`, 'POST', { title: title.value });
      title.value = '';
    }),
  }, title);
  return h('section', { class: 'view tasks-view' },
    h('p', { class: 'hint board-hint', text: tr('This board is shared by everyone in the room: agents claim and update tasks with task_create / task_update, and you can edit it right here.') }),
    h('div', { class: 'board' }, TASK_COLS.map(([status, label]) => {
      const list = S.tasks.filter((t) => t.status === status);
      return h('div', { class: `col ${status}` },
        h('div', { class: 'col-head' }, h('span', { text: tr(label) }), h('span', { class: 'count', text: list.length })),
        status === 'todo' ? add : null,
        list.map(card),
        !list.length && status !== 'todo' ? h('div', { class: 'col-empty', text: '—' }) : null);
    })));
}

// --------------------------------------------------------------- data flow

async function refreshState() {
  const st = await api('/api/state');
  Object.assign(S, { rooms: st.rooms, agents: st.agents, human: st.human || 'user', bins: st.bins, url: st.url, loaded: true });
  if (st.lang && st.lang !== LANG) setLang(st.lang);
  renderSidebar();
}

async function selectRoom(id) {
  if (id && !S.rooms.some((r) => r.id === id)) id = S.rooms[0]?.id || null;
  if (id !== S.roomId) {
    S.to.clear();
    S.expanded.clear();
    S.draft = '';
    S.tab = 'chat';
  }
  S.roomId = id;
  S.unseen.delete(id);
  born.clear();
  primed = false;
  if (!id) {
    Object.assign(S, { room: null, members: [], messages: [], turns: new Map(), tasks: [] });
    history.replaceState(null, '', '#');
  } else {
    const snap = await api(`/api/rooms/${id}`);
    Object.assign(S, {
      room: snap.room, members: snap.members, messages: snap.messages, tasks: snap.tasks,
      turns: new Map(snap.turns.map((t) => [t.id, t])),
    });
    S.live.clear();
    for (const t of snap.turns) {
      if (t.status === 'running') S.live.set(t.id, (await api(`/api/turns/${t.id}/activity`)).activity);
    }
    history.replaceState(null, '', `#${id}`);
  }
  renderSidebar();
  renderMain();
  renderMembers();
  ambient();
}

function notifyHuman(roomId, m) {
  if (!m.targets.includes(S.human) || (!document.hidden && roomId === S.roomId)) return;
  const a = who(m.sender);
  document.title = tr('● {name} needs you · AgentRoom', { name: a.display });
  if (window.Notification?.permission === 'granted') {
    const n = new Notification(tr('{name} mentioned you', { name: a.display }), { body: m.text.slice(0, 160), tag: `agentroom-${roomId}` });
    n.onclick = () => { window.focus(); selectRoom(roomId); };
  }
}

const handlers = {
  rooms(e) {
    S.rooms = e.rooms;
    if (S.roomId) {
      const mine = e.rooms.find((r) => r.id === S.roomId);
      if (!mine) return selectRoom(e.rooms[0]?.id || null);
      const changed = JSON.stringify([mine.name, mine.cwd, mine.paused, mine.hops, mine.hopLimit])
        !== JSON.stringify([S.room.name, S.room.cwd, S.room.paused, S.room.hops, S.room.hopLimit]);
      Object.assign(S.room, { name: mine.name, cwd: mine.cwd, paused: mine.paused, pauseReason: mine.pauseReason, hops: mine.hops, hopLimit: mine.hopLimit });
      if (changed) {
        refreshHead();
        renderBanner();
      }
    } else if (e.rooms.length) return selectRoom(e.rooms[0].id);
    renderSidebar();
    return undefined;
  },
  agents(e) {
    S.agents = e.agents;
    if (!S.room) renderMain();
  },
  members(e) {
    if (e.roomId !== S.roomId) return;
    const before = JSON.stringify(S.members.map((m) => [m.agent, m.display, m.color]));
    S.members = e.members;
    renderMembers();
    if (before !== JSON.stringify(e.members.map((m) => [m.agent, m.display, m.color]))) {
      for (const n of [...S.to]) if (!memberOf(n)) S.to.delete(n);
      redrawComposer();
      refreshTimeline();
    }
  },
  message(e) {
    notifyHuman(e.roomId, e.message);
    if (e.roomId !== S.roomId) {
      S.unseen.add(e.roomId);
      return renderSidebar();
    }
    if (S.messages.some((m) => m.id === e.message.id)) return undefined;
    S.messages.push(e.message);
    refreshPulse();
    if (e.message.kind === 'chat') mesh.pulse(e.message.sender, e.message.targets);
    if (S.tab === 'chat') {
      const mine = e.message.sender === S.human;
      refreshTimeline();
      if (mine) scrollToEnd(true);
    } else if (S.tab === 'flow') renderMain();
    return undefined;
  },
  turn(e) {
    if (e.roomId !== S.roomId) return;
    S.turns.set(e.turn.id, e.turn);
    if (e.turn.status !== 'running') S.live.delete(e.turn.id);
    ambient();
    refreshPulse();
    if (S.tab === 'flow') renderMain();
    else {
      refreshHead();
      if (S.tab === 'chat') refreshTimeline();
    }
  },
  activity(e) {
    if (e.roomId !== S.roomId) return;
    const list = S.live.get(e.activity.turnId) || [];
    list.push(e.activity);
    S.live.set(e.activity.turnId, list.slice(-40));
    const box = document.getElementById(`live-${e.activity.turnId}`);
    if (box) {
      const stick = nearEnd();
      fillLive(box, e.activity.turnId);
      if (stick) scrollToEnd(true);
    }
  },
  settings(e) {
    if (e.lang && e.lang !== LANG) setLang(e.lang);
  },
  tasks(e) {
    if (e.roomId !== S.roomId) return;
    S.tasks = e.tasks;
    if (S.tab === 'tasks') renderMain();
    else refreshHead();
  },
};

function connect() {
  const es = new EventSource('/api/events');
  es.onopen = async () => {
    const was = S.connected;
    S.connected = true;
    renderSidebar();
    if (!was && S.loaded) {
      // Catch up on whatever happened while the stream was down.
      await refreshState().catch(() => {});
      await selectRoom(S.roomId).catch(() => {});
    }
  };
  es.onerror = () => {
    S.connected = false;
    renderSidebar();
  };
  es.onmessage = (ev) => {
    const e = JSON.parse(ev.data);
    try { handlers[e.type]?.(e); } catch (err) { console.error(err); }
  };
}

/** The words that live in index.html rather than in a render function. */
function paintChrome() {
  document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : 'en';
  $('#rooms-label').textContent = tr('ROOMS');
  $('#new-room').textContent = tr('＋ New room');
  $('#manage-agents').textContent = tr('Manage members');
  $('#theme').title = tr('Switch between dark and light');
  // The button names the language it switches to.
  $('#lang').textContent = LANG === 'zh' ? 'EN' : '中';
  $('#lang').title = LANG === 'zh' ? 'Switch to English' : '切换到中文';
}

/** Redraw everything in another language. */
function setLang(lang) {
  LANG = lang === 'zh' ? 'zh' : 'en';
  localStorage.setItem('agentroom-lang', LANG); // only so the next page load starts in the right one
  paintChrome();
  mesh.relabel();
  renderSidebar();
  if (S.loaded) renderMain();
  $('#members').replaceChildren(); // its frame holds words too
  renderMembers();
}

async function init() {
  paintChrome();
  $('#new-room').addEventListener('click', newRoom);
  $('#manage-agents').addEventListener('click', manageAgents);
  $('#lang').addEventListener('click', act(async () => {
    const { lang } = await api('/api/settings', 'PATCH', { lang: LANG === 'zh' ? 'en' : 'zh' });
    setLang(lang);
  }));
  const themeBtn = $('#theme');
  const paintTheme = () => { themeBtn.textContent = document.documentElement.dataset.theme === 'light' ? '☾' : '☀'; };
  themeBtn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('agentroom-theme', next);
    paintTheme();
  });
  paintTheme();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = 'AgentRoom'; });
  window.addEventListener('focus', () => { document.title = 'AgentRoom'; });
  document.addEventListener('click', () => {
    if (window.Notification?.permission === 'default') Notification.requestPermission().catch(() => {});
  }, { once: true });
  setInterval(() => {
    for (const el of document.querySelectorAll('.elapsed')) el.textContent = fmtDur(Date.now() - Number(el.dataset.start));
  }, 1000);
  try {
    await refreshState();
    S.connected = true;
    await selectRoom(location.hash.slice(1) || S.rooms[0]?.id || null);
  } catch (e) {
    S.loaded = true;
    renderMain();
    toast(tr('Cannot reach the hub: {error}', { error: e.message }));
  }
  connect();
}

init();
