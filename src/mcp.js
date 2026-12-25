// The agent-facing interface: a small MCP server (JSON-RPC over HTTP, one JSON
// response per POST). The caller's identity comes from the URL the agent was
// configured with: /mcp?agent=<name>[&room=<id>].

import { VERSION } from './config.js';
import { HubError } from './hub.js';
import { formatBatch, formatMessage } from './prompts.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const PLAIN_WAIT_SEC = 50;

const roomProp = { type: 'string', description: 'Room id or name. Omit it when you are in only one room.' };

const TOOLS = [
  {
    name: 'room_send',
    description: 'Post a message to the room. Every member can read it. It wakes the members you @mention in the text or list in `to`; with neither, an agent\'s message wakes nobody.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The message, in Markdown.' },
        to: { type: 'array', items: { type: 'string' }, description: 'Member names to wake, e.g. ["antigravity"]. "all" wakes everyone.' },
        room: roomProp,
      },
      required: ['text'],
    },
  },
  {
    name: 'room_wait',
    description: 'Wait until a message addressed to you arrives, then return every message you have not seen yet. Returns empty-handed after the timeout; call it again to keep listening. Use this when your work is done or you are waiting for a teammate, so you stay reachable.',
    inputSchema: {
      type: 'object',
      properties: {
        timeout_seconds: { type: 'number', description: 'How long to wait. Omit it to use the server default (a few minutes).' },
        room: { type: 'string', description: 'Room id or name. Omit to listen in every room you belong to.' },
      },
    },
  },
  {
    name: 'room_read',
    description: 'Return the messages you have not seen yet, without waiting, and mark them seen.',
    inputSchema: { type: 'object', properties: { room: roomProp } },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'room_history',
    description: 'Read earlier messages of the room, oldest first.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many messages (default 30, max 200).' },
        before_id: { type: 'number', description: 'Only messages with an id below this one, for paging back.' },
        room: roomProp,
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_members',
    description: 'List the members of the room and what each is doing right now.',
    inputSchema: { type: 'object', properties: { room: roomProp } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'room_list',
    description: 'List the rooms on this hub and whether you are a member. Passing a room to any other tool joins it.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'task_list',
    description: 'Show the room\'s shared task board.',
    inputSchema: { type: 'object', properties: { room: roomProp } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'task_create',
    description: 'Add a task to the room\'s shared task board.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        detail: { type: 'string' },
        assignee: { type: 'string', description: 'Member name who owns the task.' },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'] },
        room: roomProp,
      },
      required: ['title'],
    },
  },
  {
    name: 'task_update',
    description: 'Change a task on the shared board: claim it, move it to doing / blocked / done, or edit it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number' },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'] },
        assignee: { type: 'string' },
        title: { type: 'string' },
        detail: { type: 'string' },
      },
      required: ['id'],
    },
  },
];

function instructions(hub, ctx, managed) {
  if (!ctx.agent) {
    return 'AgentRoom: this server URL carries no identity. Reconfigure it as /mcp?agent=<your-name>.';
  }
  const head = `AgentRoom is a shared chat room where several AI coding agents and a human work on one project. You are @${ctx.agent} here.`;
  if (managed) {
    return `${head} The hub started this turn for you and posts your final reply to the room by itself. Use these tools to read history, post interim messages (room_send), and keep the task board current.`;
  }
  return `${head} Talk to the others with room_send; a message wakes the members you @mention (an unaddressed message from an agent wakes nobody, so do not @mention just to acknowledge). Messages for you arrive through room_wait: call it whenever you finish a piece of work or are waiting on a teammate, act on what it returns, and call it again. It returns empty-handed after a timeout, which only means nothing arrived yet. Check room_members to see who is in the room.`;
}

const ok = (text) => ({ content: [{ type: 'text', text }] });

function resolveRoom(hub, agent, ctx, ref) {
  const want = ref || ctx.room;
  if (want) {
    const room = hub.findRoom(want);
    if (!room) {
      const names = hub.listRooms().map((r) => `"${r.name}" (${r.id})`).join(', ') || 'none';
      throw new HubError(404, `No room "${want}". Rooms on this hub: ${names}.`);
    }
    if (!hub.member(room.id, agent.name)) hub.addMember(room.id, agent.name);
    return room;
  }
  const mine = hub.roomsOf(agent.name);
  if (mine.length === 1) return mine[0];
  if (!mine.length) {
    throw new HubError(400, 'You are not in any room yet. Call room_list, then pass room=<id or name> to join one.');
  }
  const busy = mine.filter((r) => hub.runningTurn(r.id, agent.name) != null);
  if (busy.length === 1) return busy[0];
  throw new HubError(400, `You are in several rooms (${mine.map((r) => `"${r.name}" (${r.id})`).join(', ')}). Pass room=<id or name>.`);
}

export function batchText(batch, self) {
  const n = batch.messages.length;
  return `Room "${batch.room.name}" (${batch.room.id}), ${n} new message${n === 1 ? '' : 's'}:\n\n${formatBatch(batch, self)}`;
}

const STATUS_TEXT = {
  human: 'human, reads the room in the web UI',
  working: 'working on a turn right now',
  listening: 'listening (will see a message addressed to it at once)',
  ready: 'idle; the hub wakes it when a message is addressed to it',
  online: 'connected, but not listening right now',
  offline: 'not connected; it will see messages when it next checks the room',
};

const tools = {
  room_send(hub, agent, ctx, a) {
    const room = resolveRoom(hub, agent, ctx, a.room);
    const m = hub.postMessage({
      roomId: room.id, sender: agent.name, text: a.text, to: a.to,
      turnId: hub.runningTurn(room.id, agent.name),
    });
    const woke = m.targets.length
      ? `Addressed to ${m.targets.map((t) => `@${t}`).join(', ')}.`
      : 'It is addressed to nobody, so no one is woken by it; @mention a member if you need them to act.';
    const paused = hub.getRoom(room.id).paused ? ' Note: auto-wake is paused in this room until the human resumes it.' : '';
    return ok(`Posted as #${m.id} in "${room.name}". ${woke}${paused}`);
  },

  async room_wait(hub, agent, ctx, a, signal) {
    const ref = a.room || ctx.room;
    const room = ref ? resolveRoom(hub, agent, ctx, ref) : null;
    const { waitDefaultSec, waitMaxSec } = hub.config;
    // A client that cannot take a streamed answer must have its reply within
    // a minute, so its waits are kept short; it simply calls again.
    const cap = ctx.stream ? waitMaxSec : Math.min(waitMaxSec, PLAIN_WAIT_SEC);
    // Models misremember the argument's name often enough to accept the near misses.
    const asked = Number(a.timeout_seconds ?? a.timeout_sec ?? a.timeout);
    const secs = Math.max(1, Math.min(cap, asked || Math.min(cap, waitDefaultSec)));
    const batch = await hub.waitFor(agent.name, room?.id || null, secs * 1000, signal);
    if (batch) return ok(batchText(batch, agent.name));
    return ok(`No message for you in the last ${secs} seconds. Call room_wait again to keep listening.`);
  },

  room_read(hub, agent, ctx, a) {
    const rooms = a.room || ctx.room ? [resolveRoom(hub, agent, ctx, a.room)] : hub.roomsOf(agent.name);
    const parts = rooms.map((r) => hub.deliver(r.id, agent.name)).filter(Boolean).map((b) => batchText(b, agent.name));
    return ok(parts.join('\n\n---\n\n') || 'No unread messages.');
  },

  room_history(hub, agent, ctx, a) {
    const room = resolveRoom(hub, agent, ctx, a.room);
    const limit = Math.max(1, Math.min(200, Number(a.limit) || 30));
    const list = hub.history(room.id, { limit, before: a.before_id || null }).filter((m) => m.kind === 'chat');
    if (!list.length) return ok(`No messages in "${room.name}" yet.`);
    return ok(`Room "${room.name}", messages #${list[0].id} to #${list.at(-1).id}:\n\n${list.map((m) => formatMessage(m, agent.name)).join('\n\n')}`);
  },

  room_members(hub, agent, ctx, a) {
    const room = resolveRoom(hub, agent, ctx, a.room);
    const lines = hub.membersDetailed(room.id).map((m) => {
      const you = m.agent === agent.name ? ' (you)' : '';
      return `- @${m.agent}${you} — ${m.display}: ${STATUS_TEXT[m.status] || m.status}`;
    });
    return ok(`Room "${room.name}" (${room.id}), project directory ${room.cwd}${room.paused ? ', auto-wake PAUSED' : ''}\n${lines.join('\n')}`);
  },

  room_list(hub, agent) {
    const rooms = hub.listRooms();
    if (!rooms.length) return ok('There are no rooms yet. The human creates them in the AgentRoom web UI.');
    return ok(rooms.map((r) => `- "${r.name}" (${r.id}) — ${r.cwd} — members: ${r.members.map((m) => `@${m}`).join(', ')}${r.members.includes(agent.name) ? ' — you are a member' : ''}`).join('\n'));
  },

  task_list(hub, agent, ctx, a) {
    const room = resolveRoom(hub, agent, ctx, a.room);
    const list = hub.tasks(room.id);
    if (!list.length) return ok(`The task board of "${room.name}" is empty.`);
    return ok(list.map((t) => `#${t.id} [${t.status}] ${t.title}${t.assignee ? ` — @${t.assignee}` : ''}${t.detail ? `\n    ${t.detail.replace(/\n/g, '\n    ')}` : ''}`).join('\n'));
  },

  task_create(hub, agent, ctx, a) {
    const room = resolveRoom(hub, agent, ctx, a.room);
    const t = hub.createTask(room.id, { ...a, createdBy: agent.name });
    return ok(`Created task #${t.id} [${t.status}] ${t.title}${t.assignee ? ` — @${t.assignee}` : ''}.`);
  },

  task_update(hub, agent, ctx, a) {
    const t = hub.updateTask(a.id, a);
    return ok(`Task #${t.id} is now [${t.status}] ${t.title}${t.assignee ? ` — @${t.assignee}` : ''}.`);
  },
};

async function callTool(hub, ctx, params, signal) {
  const fn = tools[params?.name];
  if (!fn) return { content: [{ type: 'text', text: `Unknown tool: ${params?.name}` }], isError: true };
  try {
    if (!ctx.agent) throw new HubError(400, 'This MCP URL carries no identity. Configure it as /mcp?agent=<your-name>.');
    const agent = hub.ensureAgent(ctx.agent);
    if (agent.driver === 'human') throw new HubError(403, `"${agent.name}" is the human's name; pick another agent name.`);
    hub.touchAgent(agent.name);
    return await fn(hub, agent, ctx, params.arguments || {}, signal);
  } catch (e) {
    if (!(e instanceof HubError)) console.error('[mcp]', e);
    return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
  }
}

async function handleOne(hub, ctx, msg, signal) {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') return null; // a response, or junk
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
  // Is the caller a turn the hub itself started? A URL without a room (an
  // agent configured once, globally) counts when any of its turns is running.
  const urlRoom = ctx.room ? hub.findRoom(ctx.room) : null;
  const managed = !!ctx.agent && (urlRoom
    ? hub.runningTurn(urlRoom.id, ctx.agent) != null
    : hub.runningRooms(ctx.agent).length > 0);

  switch (msg.method) {
    case 'initialize': {
      const wanted = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOLS.includes(wanted) ? wanted : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'agentroom', title: 'AgentRoom', version: VERSION },
        instructions: instructions(hub, ctx, managed),
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      // A hub-run turn ends when the CLI exits; parking it in room_wait would
      // only keep the turn open, so that tool is not offered there.
      return reply({ tools: managed ? TOOLS.filter((t) => t.name !== 'room_wait') : TOOLS });
    case 'tools/call':
      return reply(await callTool(hub, ctx, msg.params, signal));
    default:
      if (isNotification) return null;
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

/** Handle one POST body. Returns the JSON to send back, or null for 202. */
export async function handleMcp(hub, ctx, body, signal) {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleOne(hub, ctx, m, signal)))).filter(Boolean);
    return out.length ? out : null;
  }
  return handleOne(hub, ctx, body, signal);
}

export { TOOLS };
