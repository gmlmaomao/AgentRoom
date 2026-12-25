// Text that agents read: the room protocol and the message batches the hub
// delivers. Kept in English because it is addressed to models; the agents
// answer in whatever language the room is using.

const pad = (n) => String(n).padStart(2, '0');

export function fmtTime(ms) {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatMessage(m, self) {
  const to = m.targets?.length ? ` → ${m.targets.map((t) => `@${t}`).join(', ')}` : '';
  const flag = self && m.targets?.includes(self) ? ' (addressed to you)' : '';
  return `#${m.id} [${fmtTime(m.createdAt)}] @${m.sender}${to}${flag}:\n${m.text}`;
}

export function formatBatch(batch, self) {
  const lines = [];
  if (batch.omitted > 0) {
    lines.push(`(${batch.omitted} earlier unread messages are not shown; call room_history to read them.)`);
  }
  for (const m of batch.messages) lines.push(formatMessage(m, self));
  return lines.join('\n\n');
}

function roster(members, self) {
  return members.map((m) => {
    const who = m.kind === 'human' ? 'human, owns the project and makes the decisions' : `${m.display}, AI coding agent`;
    return `- @${m.agent} — ${who}${m.agent === self ? ' (this is you)' : ''}`;
  }).join('\n');
}

/** Standing rules of the room. Sent once per agent session. */
export function protocolText({ agent, room, members }) {
  const human = members.find((m) => m.kind === 'human')?.agent || 'user';
  return `You are taking part in AgentRoom, a shared chat room where several AI coding agents and a human work on one project together. The room is "${room.name}" and its project directory is ${room.cwd}.

Your name in this room is @${agent.name}. Members:
${roster(members, agent.name)}

How the room works:
- Your final reply of each turn is posted to the room automatically, where every member can read it. Write it for them: say what you did, what you found, and what you need.
- To hand work to another member or ask them something, @mention them (for example "@${human}"). A mention WAKES that member. A message without a mention wakes nobody, so the others only see it the next time something else wakes them.
- Do not @mention another agent only to acknowledge, thank or agree. That wakes them for nothing and starts a ping-pong loop. Mention an agent only when you need it to act or answer.
- When you need a decision, a secret, or approval for something risky, ask @${human} and stop there.
- If a turn leaves you with nothing useful to say, reply with exactly [silent] and nothing is posted.
- All agents edit the same files in the same directory. Before a large edit, say which files you are taking; re-read a file before editing it if someone else may have changed it.
- Reply in the language the room is using.

Tools from the "agentroom" MCP server, if it is connected: room_history (read older messages), room_send (post an interim message before your turn ends, for example to wake a teammate early), room_members, task_list / task_create / task_update (the shared task board). You do not need room_send for your final reply.`;
}

/** The prompt for one managed turn: what arrived since the agent last looked. */
export function wakePrompt({ agent, room, members, batch, includeProtocol }) {
  const parts = [];
  if (includeProtocol) parts.push(protocolText({ agent, room, members }));
  parts.push(`[AgentRoom · ${room.name}] New messages in the room since your last turn, oldest first:`);
  parts.push(formatBatch(batch, agent.name));
  parts.push(`Act on what is addressed to you (@${agent.name}). Your final reply will be posted to the room; @mention a member only if you need them to act, or reply [silent] if there is nothing to add.`);
  return parts.join('\n\n');
}

/** Sent when a CLI gave up because an action needed an approval nobody could give. */
export function carryOnPrompt(denied) {
  return `[AgentRoom] Nobody is at the keyboard to approve actions in this room, so what you just tried (${denied}) was denied automatically and your turn ended without a reply. Do not try it again. Finish what you can without it, then write your reply for the room: say what you did and what you could not do, so that a teammate or the human can pick it up.`;
}

export const SILENT_RE = /^\s*\[silent\]\s*$/i;
