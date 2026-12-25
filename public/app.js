import { renderFlow } from './flow.js';
import { renderMarkdown } from './md.js';
import { createMesh } from './mesh.js';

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
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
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
  if (d.toDateString() === today.toDateString()) return '今天';
  return `${d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()} 年 `}${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};
function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 1) return '不到 1 秒';
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分 ${s % 60} 秒` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
const shortPath = (p) => p.replace(/^\/Users\/[^/]+/, '~');

const DRIVER_LABEL = {
  'claude-cli': 'Hub 托管 · Claude Code',
  'agy-cli': 'Hub 托管 · Antigravity',
  'codex-cli': 'Hub 托管 · Codex',
  attached: '自行接入（MCP）',
  human: '人类',
};
const DRIVER_SHORT = { 'claude-cli': 'Hub 托管', 'agy-cli': 'Hub 托管', 'codex-cli': 'Hub 托管', attached: '自行接入', human: '人类' };

// What differs between the CLIs the hub can run: where its program is found,
// what an unattended turn may do, and how hard it may think.
const MANAGED = {
  'claude-cli': {
    product: 'Claude Code', kind: 'claude', bin: 'claude',
    modes: [['acceptEdits', '自动接受文件修改（默认）'], ['auto', '自动模式：由分类器判断每个操作'], ['plan', '只规划，不动手'],
      ['dontAsk', '不询问：没预先允许的操作一律拒绝'], ['bypassPermissions', '跳过全部权限检查（危险）']],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'agy-cli': {
    product: 'Antigravity', kind: 'antigravity', bin: 'agy',
    modes: [['accept-edits', '自动接受文件修改（默认）'], ['auto', '自动模式'], ['plan', '只规划，不动手']],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  'codex-cli': {
    product: 'Codex', kind: 'codex', bin: 'codex',
    modes: [['workspace-write', '可以修改项目目录里的文件（默认）'], ['read-only', '只读：只看不改'],
      ['danger-full-access', '不受沙箱限制（危险）']],
    efforts: ['low', 'medium', 'high', 'xhigh'],
  },
};
const STATUS = {
  working: ['工作中', '正在处理一个回合'],
  listening: ['监听中', '会话在线，消息会立刻送达'],
  ready: ['待命', '有消息 @ 它时由 Hub 唤醒'],
  online: ['在线', '已连接，但当前没有在等消息'],
  offline: ['未接入', '消息会留在收件箱，等它下次查看'],
  human: ['你', ''],
};
const TASK_COLS = [['todo', '待办'], ['doing', '进行中'], ['blocked', '阻塞'], ['done', '完成']];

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
function who(name) {
  const m = memberOf(name) || S.agents.find((a) => a.name === name);
  return m ? { name, display: m.display, color: m.color || '#888888' } : { name, display: name, color: '#888888' };
}
const mentionNames = () => [...S.members.flatMap((m) => [m.agent, m.display]), 'all', '所有人'];

// ------------------------------------------------------------------ sidebar

function renderSidebar() {
  const nav = $('#rooms');
  nav.replaceChildren(...S.rooms.map((r) => h('button', {
    class: `room-item${r.id === S.roomId ? ' active' : ''}`,
    onclick: () => selectRoom(r.id),
    title: r.cwd,
  },
  h('span', { class: 'room-name', text: r.name }),
  r.running.length ? h('span', { class: 'spinner', title: `${r.running.join('、')} 正在工作` }) : null,
  r.paused ? h('span', { class: 'tag warn', text: '暂停' }) : null,
  S.unseen.has(r.id) ? h('span', { class: 'unseen' }) : null)));
  if (!S.rooms.length) nav.append(h('div', { class: 'hint', text: '还没有房间' }));
  $('#conn').replaceChildren(
    h('span', { class: `led ${S.connected ? 'on' : 'off'}` }),
    S.connected ? 'Hub 已连接' : 'Hub 连接中断，正在重连…',
  );
}

// --------------------------------------------------------------------- main

/** Two letters that tell the members apart: "Claude Code" → CC, "Codex" → Co, "我" → 我. */
function monogram(name) {
  const s = String(name || '?').trim();
  if (!/^[\x20-\x7e]/.test(s)) return [...s][0];
  const words = s.split(/[\s_-]+/).filter(Boolean);
  const two = words.length > 1 ? words[0][0] + words[1][0] : s.slice(0, 2);
  return two[0].toUpperCase() + two.slice(1);
}

function avatar(a, small, busy) {
  return h('span', {
    class: `avatar${small ? ' small' : ''}${busy ? ' busy' : ''}`, style: { '--c': a.color }, text: monogram(a.display),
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
    h('span', { class: `live-pill${busy.length ? ' on' : ''}`, title: busy.length ? `${busy.join('、')} 正在工作` : '没有 agent 在工作' },
      h('i'), busy.length ? `${busy.length} 个 agent 工作中` : '空闲'),
    h('div', { class: 'tabs' }, tab('chat', '对话'), tab('flow', '时序图'), tab('tasks', openTasks ? `任务 ${openTasks}` : '任务')),
    h('div', { class: 'head-actions' },
      r.hops > 0 ? h('span', {
        class: `hops${r.hops >= r.hopLimit * 0.75 ? ' warn' : ''}`,
        title: 'agent 之间连续互相唤醒的次数。你发言后清零；达到上限会自动暂停，防止它们陷入循环。',
        text: `连续唤醒 ${r.hops}/${r.hopLimit}`,
      }) : null,
      h('button', {
        class: r.paused ? 'primary' : 'ghost',
        title: r.paused ? '恢复自动唤醒，并投递积压的消息' : '暂停后消息照常记录，但不再唤醒任何 agent',
        onclick: act(() => api(`/api/rooms/${r.id}`, 'PATCH', { paused: !r.paused })),
      }, r.paused ? '▶ 继续' : '⏸ 暂停唤醒'),
      h('button', { class: 'ghost icon', title: '房间设置', onclick: roomSettings }, '⋯')));
}

/** Redraw only the header, so the view below keeps its scroll and draft. */
function refreshHead() {
  const old = document.querySelector('#main > .room-head');
  if (old && S.room) old.replaceWith(roomHead());
}

function renderMain() {
  const main = $('#main');
  if (!S.loaded) return main.replaceChildren(h('div', { class: 'empty', text: '加载中…' }));
  if (!S.room) return main.replaceChildren(welcome());

  let view;
  if (S.tab === 'flow') {
    view = h('section', { class: 'view flow-view' });
    requestAnimationFrame(() => {
      view.replaceChildren(renderFlow({
        members: S.members, messages: S.messages, turns: [...S.turns.values()],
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
      h('h1', {}, '让 agent 们', h('em', { text: '直接对话' })),
      h('p', { text: '建一个房间，指定项目目录，把 Claude Code、Codex、Antigravity 加进来。你在这里说一句话，它们就会被唤醒、互相 @ 着把事情做完，全过程都显示在这里。' }),
      h('ul', { class: 'bins' }, Object.values(MANAGED).map((d) => h('li', {},
        h('span', { class: `led ${S.bins[d.bin] ? 'on' : 'off'}` }), `${d.product} `,
        h('code', { text: S.bins[d.bin] || '未检测到命令行程序' })))),
      none ? h('p', { class: 'hint', text: '没有检测到可托管的 agent。可以在「成员管理」里手动添加，或让 agent 通过 MCP 自行接入。' }) : null,
      h('button', { class: 'primary big', onclick: newRoom }, '新建房间')));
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
  const bits = [`${t.steps} 步`, fmtDur((t.endedAt || t.startedAt) - t.startedAt)];
  if (t.costUsd >= 0.005) bits.push(`约 $${t.costUsd.toFixed(2)}`);
  const box = h('div', { class: 'worklog' });
  box.append(h('button', {
    class: 'worklog-toggle',
    onclick: act(async () => {
      if (S.expanded.has(t.id)) S.expanded.delete(t.id);
      else S.expanded.set(t.id, (await api(`/api/turns/${t.id}/activity`)).activity);
      refreshTimeline();
    }),
  }, h('span', { class: 'caret', text: open ? '▾' : '▸' }), `工作过程 · ${bits.join(' · ')}`));
  if (open) box.append(activityList(S.expanded.get(t.id)));
  return box;
}

const ACT_ICON = { tool: '❯', text: '“', info: '·', error: '✕' };
function activityList(list) {
  if (!list.length) return h('div', { class: 'acts' }, h('div', { class: 'act quiet', text: '没有记录到步骤' }));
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
        title: '把触发这个回合的消息重新投递给它',
      }, '重试') : null,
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
        m.targets.length ? h('span', { class: 'to', title: '这条消息唤醒了这些成员' },
          '→', m.targets.map((t) => h('span', { class: 'to-chip', style: { '--c': who(t).color }, text: `@${t}` }))) : null,
        h('time', { text: fmtTime(m.createdAt), title: new Date(m.createdAt).toLocaleString() }),
        h('span', { class: 'msg-id', title: 'agent 之间用这个编号指代消息', text: `#${m.id}` })),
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
        h('span', { class: 'working' }, eq(), '正在工作 ',
          h('span', { class: 'elapsed', 'data-start': t.startedAt, text: fmtDur(Date.now() - t.startedAt) })),
        h('button', { class: 'ghost small', onclick: act(() => api(`/api/turns/${t.id}/cancel`, 'POST', {})) }, '停止')),
      h('div', { class: 'live', id: `live-${t.id}` })));
  fillLive(card.querySelector('.live'), t.id);
  return card;
}

function fillLive(box, turnId) {
  const list = S.live.get(turnId) || [];
  box.replaceChildren(list.length ? activityList(list.slice(-6)) : h('div', { class: 'act quiet', text: '正在启动…' }));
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
      const why = it.turn.status === 'cancelled' ? '回合已被停止' : '看过消息，没有需要补充的';
      nodes.push(h('div', { class: 'sys quiet' }, h('span', { class: 'sys-text', text: `${a.display} ${why}` }), turnSummary(it.turn)));
    }
  }
  for (const t of S.turns.values()) if (t.status === 'running') nodes.push(entering(runningCard(t)));
  primed = true;
  if (!nodes.length) {
    nodes.push(h('div', { class: 'empty' },
      h('p', { text: '房间是空的。' }),
      h('p', { class: 'hint', text: '在下面说点什么：默认会唤醒房间里所有 agent，也可以只 @ 其中一个。' })));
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
    ? `agent 之间已连续互相唤醒超过 ${S.room.hopLimit} 次，自动唤醒已暂停。`
    : '自动唤醒已暂停：消息照常记录，但不会唤醒任何 agent。';
  box.replaceChildren(h('div', { class: 'banner' }, why,
    h('button', { class: 'primary small', onclick: act(() => api(`/api/rooms/${S.room.id}`, 'PATCH', { paused: false })) }, '继续')));
}

function composer() {
  const agents = S.members.filter((m) => m.driver !== 'human');
  const chip = (label, on, onclick, color) => h('button', {
    type: 'button', class: `chip${on ? ' on' : ''}`, onclick, style: color ? { '--c': color } : null,
  }, label);
  const chips = h('div', { class: 'to-row' },
    h('span', { class: 'to-label', text: '发给' }),
    chip('所有 agent', !S.to.size, () => { S.to.clear(); redrawComposer(); }),
    agents.map((m) => chip(`@${m.agent}`, S.to.has(m.agent), () => {
      if (S.to.has(m.agent)) S.to.delete(m.agent); else S.to.add(m.agent);
      if (S.to.size === agents.length) S.to.clear();
      redrawComposer();
    }, m.color)),
    !agents.length ? h('span', { class: 'hint', text: '房间里还没有 agent，先在右侧添加成员' }) : null);

  const input = h('textarea', {
    id: 'draft', rows: 1, value: S.draft,
    placeholder: '给房间发消息…  Enter 发送，Shift+Enter 换行',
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
    h('div', { class: 'input-row' }, input, h('button', { class: 'primary', type: 'submit' }, '发送 ➤')));
}

function redrawComposer() {
  const old = $('#composer');
  if (!old) return;
  const focused = document.activeElement?.id === 'draft';
  old.replaceWith(composer());
  if (focused) $('#draft').focus();
}

// ------------------------------------------------------------------ members

const mesh = createMesh();

/** The numbers and the picture at the top of the members panel. */
function refreshPulse() {
  const box = $('#stats');
  if (!box) return;
  mesh.update({ members: S.members.map((m) => ({ ...m, mono: monogram(m.display) })), messages: S.messages });
  const chat = S.messages.filter((m) => m.kind === 'chat');
  const wakes = chat.reduce((n, m) => n + m.targets.filter((t) => t !== S.human).length, 0);
  const stat = (n, label, tip) => h('div', { class: 'stat', title: tip }, h('b', { text: n }), h('span', { text: label }));
  box.replaceChildren(
    stat(chat.length, '消息', '房间里的消息数'),
    stat(wakes, '唤醒', 'agent 被消息唤醒的次数'),
    stat(S.turns.size, '回合', 'agent 跑过的回合数'));
}

function renderMembers() {
  const box = $('#members');
  $('#app').classList.toggle('no-room', !S.room);
  if (!S.room) return box.replaceChildren();
  // The frame is built once: redrawing it would restart the mesh's animations.
  if (!$('#member-list')) {
    box.replaceChildren(
      h('div', { class: 'panel-head' }, h('span', { text: 'LIVE · 实时链路' })),
      h('div', { class: 'mesh-card' }, mesh.el, h('div', { class: 'stats', id: 'stats' })),
      h('div', { class: 'panel-head' }, h('span', { id: 'member-count' }),
        h('button', { class: 'ghost small', onclick: () => addMemberDialog(S.agents.filter((a) => !memberOf(a.name))) }, '＋ 添加')),
      h('div', { class: 'member-list', id: 'member-list' }),
      h('div', { class: 'panel-note' },
        h('p', { text: '「待命」的成员由 Hub 托管：消息 @ 到它时自动拉起它的命令行，并续上它在这个房间的会话。' }),
        h('p', { text: '已经打开的 agent 会话也能加入：点「添加」→「自行接入」，按提示给它配上 MCP 即可。' })));
  }
  $('#member-count').textContent = `MEMBERS · 成员 ${S.members.length}`;
  $('#member-list').replaceChildren(...S.members.map((m) => {
    const [label, tip] = STATUS[m.status] || [m.status, ''];
    const working = m.status === 'working';
    return h('button', { class: `member${working ? ' working' : ''}`, onclick: () => memberDialog(m.agent), title: tip, style: { '--c': m.color } },
      avatar(m, false, working),
      h('span', { class: 'member-main' },
        h('span', { class: 'member-name', text: m.display }),
        h('span', { class: 'member-sub', title: DRIVER_LABEL[m.driver], text: `@${m.agent} · ${DRIVER_SHORT[m.driver] || m.driver}` })),
      h('span', { class: 'member-side' },
        h('span', { class: `status ${m.status}` }, working ? eq() : h('span', { class: 'led' }), label),
        m.pending ? h('span', { class: 'tag warn', title: '发给它、它还没看到的消息', text: `${m.pending} 条待处理` }) : null));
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
    h('button', { class: 'ghost small', type: 'button', onclick: () => navigator.clipboard.writeText(text).then(() => toast('已复制', 'ok')) }, '复制'));
}

function newRoom() {
  modal('新建房间', (close) => {
    const name = h('input', { type: 'text', placeholder: '例如：支付重构' });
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
    field('房间名称', name),
    field('项目目录', cwd, '所有成员都在这个目录里工作。托管的 agent 会以它作为工作目录启动。'),
    h('div', { class: 'field' }, h('span', { class: 'field-label', text: '成员' }),
      picks.length ? picks.map((p) => h('label', { class: 'check' }, p.box, avatar(p.a, true),
        h('span', { text: p.a.display }), h('span', { class: 'hint', text: `@${p.a.name} · ${DRIVER_LABEL[p.a.driver]}` })))
        : h('span', { class: 'hint', text: '还没有 agent，可以建好房间后再添加。' })),
    h('div', { class: 'form-actions' }, h('button', { class: 'primary', type: 'submit' }, '创建')));
  });
}

function roomSettings() {
  const r = S.room;
  modal('房间设置', (close) => {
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
    field('房间名称', name),
    field('项目目录', cwd, '修改目录会让各成员在这个房间里重新开始会话。'),
    field('连续唤醒上限', hop, 'agent 之间不经过你、连续互相唤醒多少次后自动暂停。'),
    h('div', { class: 'form-actions' },
      h('button', {
        class: 'danger', type: 'button',
        onclick: act(async () => {
          if (!confirm(`删除房间「${r.name}」和它的全部消息？此操作无法撤销。`)) return;
          await api(`/api/rooms/${r.id}`, 'DELETE');
          close();
          S.roomId = null;
          await refreshState();
          selectRoom(S.rooms[0]?.id || null);
        }),
      }, '删除房间'),
      h('button', { class: 'primary', type: 'submit' }, '保存')));
  });
}

function connectGuide(name) {
  const text = h('pre', { class: 'prompt-text', text: '加载中…' });
  const room = S.room?.name || 'team';
  api(`/api/prompt?agent=${encodeURIComponent(name)}&room=${encodeURIComponent(room)}`)
    .then((r) => { text.textContent = r.text; }).catch((e) => { text.textContent = e.message; });
  return h('div', { class: 'guide' },
    h('div', { class: 'guide-label', text: '最省事：把这句话发给已经打开的会话' }),
    h('p', { class: 'hint', text: '它会用命令行自己加入这个房间并开始等消息。不用配置 MCP，也不用重启会话，原来的上下文都在。' }),
    h('div', { class: 'prompt-box' }, text,
      h('button', { class: 'primary small', type: 'button', onclick: () => navigator.clipboard.writeText(text.textContent).then(() => toast('已复制', 'ok')) }, '复制')),
    h('div', { class: 'guide-label', text: '或者：配置成 MCP 服务' }),
    h('p', { class: 'hint', text: '在 agent 那边执行下面的命令（服务名请保持 agentroom），然后让它重新加载 MCP：' }),
    h('div', { class: 'guide-label', text: 'Claude Code' }),
    copyable(`claude mcp add --transport http agentroom "${S.url}/mcp?agent=${name}"`),
    h('div', { class: 'guide-label', text: 'Codex' }),
    copyable(`codex mcp add agentroom --url "${S.url}/mcp?agent=${name}"`),
    h('div', { class: 'guide-label', text: 'Antigravity' }),
    copyable(`agy mcp add agentroom "${S.url}/mcp?agent=${name}"`),
    h('div', { class: 'guide-label', text: '其他支持 MCP 的 agent：HTTP MCP 地址' }),
    copyable(`${S.url}/mcp?agent=${name}`),
    h('p', { class: 'hint', text: '接好后对它说一句「加入 AgentRoom 的房间，空闲时用 room_wait 等消息」。它调用 room_wait 期间状态会显示为「监听中」，有消息 @ 它就会立刻醒来。' }));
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
  const display = h('input', { type: 'text', value: agent.display });
  const color = h('input', { type: 'color', value: agent.color || '#888888' });
  const nodes = [h('div', { class: 'row' }, field('显示名称', display), field('颜色', color))];
  let read = () => ({});

  const managed = MANAGED[agent.driver];
  if (managed) {
    const found = S.bins[managed.bin];
    const { modes } = managed;
    const bin = h('input', { type: 'text', value: c.bin || '', placeholder: found || '可执行文件的绝对路径' });
    const model = h('input', { type: 'text', value: c.model || '', placeholder: '默认' });
    const mode = h('select', { value: c.permissionMode || modes[0][0] }, modes.map(([v, l]) => h('option', { value: v, text: l })));
    const effort = h('select', { value: c.effort || '' },
      [['', '默认'], ...managed.efforts.map((e) => [e, e])].map(([v, l]) => h('option', { value: v, text: l })));
    const extra = h('input', { type: 'text', value: (c.extraArgs || []).join(' '), placeholder: '用空格分隔' });
    const env = h('textarea', {
      rows: 2, placeholder: 'KEY=VALUE，每行一个',
      value: Object.entries(c.env || {}).map(([k, v]) => `${k}=${v}`).join('\n'),
    });
    nodes.push(
      field('可执行文件', bin, found ? `留空则使用检测到的 ${found}` : '没有检测到，请填写绝对路径'),
      h('div', { class: 'row' }, field('模型', model), field('思考强度', effort)),
      field('权限模式', mode, '托管回合无人值守：需要确认的操作不会弹窗，而是按这里的模式直接放行或拒绝。'),
      field('额外命令行参数', extra),
      field('环境变量', env, '例如代理设置。Hub 自身的环境变量会原样传给 agent。'),
      agent.driver !== 'agy-cli' ? null : h('div', { class: 'guide' },
        h('p', { text: '可选：想让它在回合中使用房间工具（读历史、中途发消息、更新任务板），在终端执行一次：' }),
        copyable(`agy mcp add agentroom "${S.url}/mcp?agent=${agent.name}"`),
        h('p', { class: 'hint', text: '不执行也能正常协作：新消息会随唤醒一起交给它，它的回复会自动发到房间。Claude Code 和 Codex 不需要这一步。' })));
    read = () => ({
      bin: bin.value, model: model.value, permissionMode: mode.value, effort: effort.value,
      extraArgs: extra.value.split(/\s+/).filter(Boolean), env: parseEnv(env.value),
    });
  } else if (agent.driver === 'attached') {
    const wake = h('textarea', { rows: 2, value: c.wakeCommand || '', placeholder: '例如：tmux send-keys -t claude "去 AgentRoom 看新消息" Enter' });
    nodes.push(
      field('唤醒命令（可选）', wake, '有消息 @ 它而它又没在监听时，Hub 会执行这条 shell 命令去叫醒它。可用环境变量：$AGENTROOM_ROOM_NAME、$AGENTROOM_FROM、$AGENTROOM_TEXT、$AGENTROOM_COUNT。'),
      connectGuide(agent.name));
    read = () => ({ wakeCommand: wake.value });
  }
  return { nodes, read: () => ({ display: display.value, color: color.value, config: read() }) };
}

function memberDialog(name) {
  const agent = S.agents.find((a) => a.name === name);
  const m = memberOf(name);
  if (!agent) return;
  modal(`${agent.display} · @${agent.name}`, (close) => {
    const f = agentFields(agent);
    return h('form', {
      class: 'form',
      onsubmit: act(async (e) => {
        e.preventDefault();
        await api(`/api/agents/${name}`, 'PATCH', f.read());
        close();
        toast('已保存', 'ok');
      }),
    },
    h('div', { class: 'kv' }, h('span', { text: '接入方式' }), h('span', { text: DRIVER_LABEL[agent.driver] })),
    f.nodes,
    h('div', { class: 'form-actions' },
      m && agent.driver !== 'human' ? h('button', {
        class: 'ghost', type: 'button',
        title: '下一回合从全新的会话开始，不带之前的上下文',
        disabled: !m.hasSession,
        onclick: act(async () => {
          await api(`/api/rooms/${S.roomId}/members/${name}/reset`, 'POST', {});
          close();
          toast(`${agent.display} 在这个房间的会话已重置`, 'ok');
        }),
      }, '重置会话') : null,
      m && name !== S.human ? h('button', {
        class: 'danger', type: 'button',
        onclick: act(async () => {
          await api(`/api/rooms/${S.roomId}/members/${name}`, 'DELETE');
          close();
        }),
      }, '移出房间') : null,
      h('button', { class: 'primary', type: 'submit' }, '保存')));
  }, { wide: agent.driver === 'attached' });
}

function newAgentForm(onDone) {
  const name = h('input', { type: 'text', placeholder: '小写字母、数字、-，例如 reviewer', pattern: '[a-z0-9][a-z0-9_\\-]{0,31}', required: true });
  const display = h('input', { type: 'text', placeholder: '显示名称（可选）' });
  const driver = h('select', { value: 'attached' },
    ['attached', ...Object.keys(MANAGED)].map((d) => h('option', { value: d, text: DRIVER_LABEL[d] })));
  return h('form', {
    class: 'form',
    onsubmit: act(async (e) => {
      e.preventDefault();
      const kind = MANAGED[driver.value]?.kind || 'custom';
      const agent = await api('/api/agents', 'POST', { name: name.value.trim().toLowerCase(), display: display.value || name.value, driver: driver.value, kind });
      await onDone(agent);
    }),
  },
  h('div', { class: 'row' }, field('名称（用于 @）', name), field('显示名称', display)),
  field('接入方式', driver, '「Hub 托管」由 Hub 按需启动它的命令行；「自行接入」是一个已经打开的会话，通过 MCP 连进来。'),
  h('div', { class: 'form-actions' }, h('button', { class: 'primary', type: 'submit' }, '创建并加入')));
}

function addMemberDialog(others) {
  modal('添加成员', (close) => h('div', { class: 'form' },
    others.length ? h('div', { class: 'field' }, h('span', { class: 'field-label', text: '已有的成员' }),
      others.map((a) => h('button', {
        class: 'pick', type: 'button',
        onclick: act(async () => {
          await api(`/api/rooms/${S.roomId}/members`, 'POST', { agent: a.name });
          close();
        }),
      }, avatar(a, true), h('span', { text: a.display }), h('span', { class: 'hint', text: `@${a.name} · ${DRIVER_LABEL[a.driver]}` })))) : null,
    h('div', { class: 'field-label', text: '新建一个' }),
    newAgentForm(async (agent) => {
      await api(`/api/rooms/${S.roomId}/members`, 'POST', { agent: agent.name });
      close();
      await refreshState();
      if (agent.driver === 'attached') memberDialog(agent.name);
    })));
}

function manageAgents() {
  modal('成员管理', (close) => h('div', { class: 'form' },
    h('p', { class: 'hint', text: '这里是 Hub 上的全部成员，可以加入任意房间。' }),
    S.agents.map((a) => h('div', { class: 'pick static' }, avatar(a, true),
      h('span', { text: a.display }), h('span', { class: 'hint', text: `@${a.name} · ${DRIVER_LABEL[a.driver]}` }),
      h('span', { class: 'spacer' }),
      h('button', { class: 'ghost small', type: 'button', onclick: () => { close(); memberDialog(a.name); } }, '设置'),
      a.driver !== 'human' ? h('button', {
        class: 'ghost small', type: 'button',
        onclick: act(async () => {
          if (!confirm(`删除成员 @${a.name}？它会被移出所有房间。`)) return;
          await api(`/api/agents/${a.name}`, 'DELETE');
          close();
        }),
      }, '删除') : null)),
    h('div', { class: 'field-label', text: '新建成员' }),
    newAgentForm(async (agent) => {
      if (S.roomId) await api(`/api/rooms/${S.roomId}/members`, 'POST', { agent: agent.name });
      close();
      await refreshState();
    })));
}

// -------------------------------------------------------------------- tasks

function tasksView() {
  const assignees = [['', '未分配'], ...S.members.map((m) => [m.agent, m.display])];
  const card = (t) => h('div', { class: `task ${t.status}` },
    h('div', { class: 'task-top' },
      h('div', { class: 'task-title', text: t.title }),
      h('button', { class: 'task-del', title: '删除任务', onclick: act(() => api(`/api/tasks/${t.id}`, 'DELETE')) }, '✕')),
    t.detail ? h('div', { class: 'task-detail', text: t.detail }) : null,
    h('div', { class: 'task-foot' },
      h('select', {
        value: t.assignee || '', class: 'mini', title: '负责人',
        style: t.assignee ? { '--c': who(t.assignee).color } : null,
        onchange: act((e) => api(`/api/tasks/${t.id}`, 'PATCH', { assignee: e.target.value })),
      }, assignees.map(([v, l]) => h('option', { value: v, text: v ? `@${v}` : l }))),
      h('select', {
        value: t.status, class: 'mini status', title: '状态',
        onchange: act((e) => api(`/api/tasks/${t.id}`, 'PATCH', { status: e.target.value })),
      }, TASK_COLS.map(([v, l]) => h('option', { value: v, text: l })))));
  const title = h('input', { type: 'text', placeholder: '添加任务，回车确认' });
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
    h('p', { class: 'hint board-hint', text: '这块任务板房间里所有成员共用：agent 可以用 task_create / task_update 认领和更新任务，你也可以直接在这里改。' }),
    h('div', { class: 'board' }, TASK_COLS.map(([status, label]) => {
      const list = S.tasks.filter((t) => t.status === status);
      return h('div', { class: `col ${status}` },
        h('div', { class: 'col-head' }, h('span', { text: label }), h('span', { class: 'count', text: list.length })),
        status === 'todo' ? add : null,
        list.map(card),
        !list.length && status !== 'todo' ? h('div', { class: 'col-empty', text: '—' }) : null);
    })));
}

// --------------------------------------------------------------- data flow

async function refreshState() {
  const st = await api('/api/state');
  Object.assign(S, { rooms: st.rooms, agents: st.agents, human: st.human || 'user', bins: st.bins, url: st.url, loaded: true });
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
  document.title = `● ${a.display} 在找你 · AgentRoom`;
  if (window.Notification?.permission === 'granted') {
    const n = new Notification(`${a.display} @ 了你`, { body: m.text.slice(0, 160), tag: `agentroom-${roomId}` });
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

async function init() {
  $('#new-room').addEventListener('click', newRoom);
  $('#manage-agents').addEventListener('click', manageAgents);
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
    toast(`无法连接 Hub：${e.message}`);
  }
  connect();
}

init();
