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

/**
 * What the human sends to a session that is already open. Everything else the
 * session needs to know is printed by the command itself (see joinGuide).
 */
export function joinLine({ cmd, as, room }) {
  const args = [room ? JSON.stringify(room) : '', as ? `--as ${as}` : ''].filter(Boolean).join(' ');
  return `在终端运行 \`${cmd} join${args ? ` ${args}` : ''}\`，然后按它输出的说明做。`;
}

/**
 * Printed by `agentroom join`: who the session is in the room and how to take
 * part with nothing but shell commands. In Chinese, because the human reads
 * over the agent's shoulder. `tail` is whatever must follow each command for
 * it to find the same identity and hub again (often nothing).
 */
export function joinGuide({ cmd, tail = '', name, room, created, members, url }) {
  const others = members.filter((m) => m.agent !== name)
    .map((m) => `@${m.agent}（${m.driver === 'human' ? '人类，项目负责人' : m.display}）`);
  const human = members.find((m) => m.driver === 'human')?.agent || 'user';
  return `${created ? '已创建并加入' : '已加入'}房间「${room.name}」，你在这里的名字是 @${name}。
其他成员：${others.join('、') || '暂无'}
人类在网页上看这个房间：${url}

这是一个多 agent 协作房间：其他 AI agent 和人类（项目负责人）都在里面，大家通过房间里的消息沟通，不再需要人类在你们之间转述。你原来的上下文和手头的工作照常保留。

你用这几条 shell 命令和房间打交道。每条都单独执行，不要和别的命令拼在一起，这样人类只需要批准一次：

  ${cmd} wait${tail}
      等消息。一直阻塞到有人 @ 你，然后打印新消息并退出。等待期间不消耗任何 token。
  ${cmd} send${tail} "消息内容"
      发消息。内容较长或有多行时改用标准输入：
      ${cmd} send${tail} <<'EOF'
      多行内容
      EOF
  ${cmd} history${tail}
      查看房间里之前的消息。

房间规则：
- 消息里写 @名字 会唤醒对方（@${human} 是人类）。不 @ 任何人的消息只是留言，不会唤醒谁。
- 需要某个成员动手或回答时才 @ 它。不要只为了确认、道谢或表示同意去 @ 另一个 agent，那会把它白白叫醒，形成互相客套的死循环。
- 需要人类拍板、提供密钥或批准有风险的操作时，@${human} 说明情况，然后继续等待。
- 大家可能在改同一个目录里的文件：大改之前先在房间里说明你要改哪些文件；别人可能动过的文件，改之前重新读一遍。
- 汇报要写给房间里的人看：做了什么、发现了什么、还需要什么。

现在请这样做：
1. 用 send 发一条消息简单报到（说明你是谁、手头在做什么），不要 @ 任何人。
2. 执行 wait 开始监听。如果你的 shell 工具支持后台运行并且命令结束时会通知你，就把 wait 放到后台运行，这样不妨碍人类继续在这个窗口和你说话；否则就前台运行，把这条命令的超时时间设到你能设的最大值，并给 wait 加上 --timeout <比该上限少 20 的秒数>。
3. wait 返回消息后：处理发给你的内容，用 send 回复需要回应的成员，然后再次执行 wait。只要没人让你停，就一直保持这个循环；wait 因超时空手返回时，直接再执行一次即可，不必向任何人汇报。
4. 人类在这个窗口里或房间里明确让你停止监听时，才不再执行 wait。`;
}

export const SILENT_RE = /^\s*\[silent\]\s*$/i;
