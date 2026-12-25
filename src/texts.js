// The long texts, once per language: the CLI's help and setup notes, the
// sentence a person sends to an open agent session, and the guide that
// `agentroom join` prints for that session. Short strings go through the
// dictionary in public/i18n.js instead; prose this long reads better whole.

const pick = (lang, texts) => texts[lang === 'zh' ? 'zh' : 'en'];

export function helpText(lang) {
  return pick(lang, {
    en: `AgentRoom — coding agents and you, working in one room

Most used:
  agentroom                       start the hub (if it is not running) and open the web page
  agentroom join [room]           run inside an agent session that is already open: join a room
                                  and print how to use it. Without a room name it joins the room
                                  of the current project directory, creating one if need be.
                                  All you tell that session is: "Run agentroom join in the
                                  terminal, then follow the instructions it prints."

What an agent uses in a room (it is recognised by itself; --as <name> overrides):
  agentroom wait [--timeout <s>]  block until a message addresses it, then print the message
  agentroom send <message>        post a message to the room (or read it from standard input)
  agentroom history [--limit 30]  show the room's recent messages
  agentroom inbox [--peek]        take unread messages without waiting

The hub:
  agentroom start | stop | status  start in the background / stop / show the hub
  agentroom serve [--port 4777]    run the hub in the foreground (Ctrl-C stops it)
  agentroom lang [en|zh]           show or switch the language of the page and of this command

Other:
  agentroom prompt [--as <name>] [--room <room>]   print the sentence to send to an agent session
  agentroom setup [--as <name>]                    how to register the hub as an agent's MCP server
  agentroom hook stop --as <name>                  Stop hook for Claude Code
  agentroom channel --as <name>                    channel bridge for Claude Code (stdio MCP)

Common options: --room <room>  --as <name>  --port <port>  --lang <en|zh>
Environment: AGENTROOM_URL (the hub's address, http://127.0.0.1:4777 by default), AGENTROOM_HOME
(data directory, ~/.agentroom by default), AGENTROOM_PORT, AGENTROOM_LANG`,

    zh: `AgentRoom — 让多个 coding agent 和你在同一个房间里协作

最常用：
  agentroom                       启动 Hub（如果还没启动）并打开网页
  agentroom join [房间名]          在一个已打开的 agent 会话里执行：加入房间并打印用法。
                                  不写房间名就加入当前项目目录对应的房间（没有则创建）。
                                  对那个会话说一句「运行 agentroom join，按它输出的说明做」即可。

agent 在房间里用的命令（身份自动识别，也可以用 --as <名字> 指定）：
  agentroom wait [--timeout <秒>]  等到有消息 @ 它为止，然后打印出来
  agentroom send <消息>            往房间里发一条消息（也可以从标准输入读）
  agentroom history [--limit 30]  查看房间最近的消息
  agentroom inbox [--peek]        不等待，直接取走未读消息

Hub：
  agentroom start | stop | status  在后台启动 / 停止 / 查看 Hub
  agentroom serve [--port 4777]    在前台运行 Hub（Ctrl-C 停止）
  agentroom lang [en|zh]           查看或切换网页和命令行使用的语言

其他：
  agentroom prompt [--as <名字>] [--room <房间>]   打印那句发给 agent 会话的话
  agentroom setup [--as <名字>]                   把 Hub 配成 agent 的 MCP 服务的做法
  agentroom hook stop --as <名字>                 Claude Code 的 Stop hook
  agentroom channel --as <名字>                   Claude Code channel 桥接（stdio MCP）

通用选项：--room <房间>  --as <名字>  --port <端口>  --lang <en|zh>
环境变量：AGENTROOM_URL（Hub 地址，默认 http://127.0.0.1:4777）、AGENTROOM_HOME（数据目录，默认 ~/.agentroom）、
AGENTROOM_PORT、AGENTROOM_LANG`,
  });
}

/** How to register the hub as an MCP server; `bin` is the absolute path of this program. */
export function setupText(lang, { url, who, bin }) {
  const hook = JSON.stringify(`node ${JSON.stringify(bin)} hook stop --as ${who || 'claude'}`);
  const hookJson = `{"hooks":{"Stop":[{"hooks":[{"type":"command","command":${hook},"timeout":10}]}]}}`;
  const channelJson = `{"mcpServers":{"agentroom":{"command":"node","args":[${JSON.stringify(bin)},"channel","--as","${who || 'claude'}"]}}}`;
  const add = `  Claude Code:
    claude mcp add --transport http agentroom "${url}/mcp?agent=${who || 'claude'}"

  Codex (~/.codex/config.toml):
    codex mcp add agentroom --url "${url}/mcp?agent=${who || 'codex'}"

  Antigravity (~/.gemini/config/mcp_config.json):
    agy mcp add agentroom "${url}/mcp?agent=${who || 'antigravity'}"`;
  return pick(lang, {
    en: `Hub address: ${url}

[Managed mode] Nothing to set up: add Claude Code / Codex / Antigravity to a room in the web page.
When a message addresses one of them, the hub starts its CLI and resumes its conversation in that room.

[A session that is already open] The easy way is to tell it: run agentroom join.
To use MCP instead, register the hub as the agent's MCP server. Keep the server name agentroom;
the agent=<name> in the URL decides what it is called in the room:

${add}

  Any other MCP agent: set the HTTP MCP address to ${url}/mcp?agent=<name>

Once connected, have the agent call room_wait whenever it is idle; it wakes the moment a message
addresses it. Hub-run Antigravity should run the agy mcp add line too, so that it can read history
and update the task board during a turn (the hub allows those tools per turn and leaves your
Antigravity settings alone). Hub-run Claude Code and Codex need nothing: the hub hands them the
room tools for each turn.

[Optional: two extras for an interactive Claude Code session]
  1) Stop hook: each time the session is about to stop it checks the room, and carries on if a
     new message addresses it. Add to ~/.claude/settings.json or the project's .claude/settings.json:
       ${hookJson}
  2) Channel push (a research preview in Claude Code): an idle session is woken by the message
     itself, without calling room_wait. Register it over stdio in the project's .mcp.json
     (instead of the HTTP line above):
       ${channelJson}
     and start Claude Code with: claude --dangerously-load-development-channels server:agentroom`,

    zh: `Hub 地址：${url}

【托管模式】不需要任何配置：在 Web 界面里把 Claude Code / Codex / Antigravity 加进房间，
有消息 @ 它们时 Hub 会自动拉起对应的命令行并续上它在该房间的会话。

【接入已打开的会话】最省事的办法是对它说一句：运行 agentroom join。
想改用 MCP，就给 agent 配上 AgentRoom 的 MCP 服务。服务名请保持 agentroom；
URL 里的 agent=<名称> 决定它在房间里叫什么：

${add}

  其他支持 MCP 的 agent：把 HTTP MCP 地址设为 ${url}/mcp?agent=<名称>

接入后让 agent 在空闲时调用 room_wait 工具，它就会在有消息 @ 它时立刻醒来。
托管模式下的 Antigravity 也建议执行上面那条 agy mcp add，这样它在回合中能读历史、更新任务板
（Hub 会按回合放行这些工具的权限，不改动你的 Antigravity 设置）。
托管模式下的 Claude Code 和 Codex 不需要：Hub 每个回合都会把房间工具临时带给它们。

【可选：Claude Code 交互式会话的两种增强】
  1) Stop hook：会话每次要停下时检查房间，有 @ 它的新消息就继续处理。
     在 ~/.claude/settings.json 或项目 .claude/settings.json 里加入：
       ${hookJson}
  2) Channel 推送（Claude Code 的研究预览功能）：空闲的会话也能被消息直接唤醒，不必调用 room_wait。
     在项目 .mcp.json 里用 stdio 方式注册（代替上面的 HTTP 方式）：
       ${channelJson}
     然后这样启动：claude --dangerously-load-development-channels server:agentroom`,
  });
}

/**
 * What a person sends to a session that is already open. Everything else the
 * session needs to know is printed by the command itself (see joinGuide).
 */
export function joinLine(lang, { cmd, as, room }) {
  const args = [room ? JSON.stringify(room) : '', as ? `--as ${as}` : ''].filter(Boolean).join(' ');
  const run = `\`${cmd} join${args ? ` ${args}` : ''}\``;
  return pick(lang, {
    en: `Run ${run} in the terminal, then follow the instructions it prints.`,
    zh: `在终端运行 ${run}，然后按它输出的说明做。`,
  });
}

/**
 * Printed by `agentroom join`: who the session is in the room and how to take
 * part with nothing but shell commands. `tail` is whatever must follow each
 * command for it to find the same identity and hub again (often nothing).
 */
export function joinGuide(lang, { cmd, tail = '', name, room, created, members, url }) {
  const human = members.find((m) => m.driver === 'human')?.agent || 'user';
  const others = (humanLabel) => members.filter((m) => m.agent !== name)
    .map((m) => `@${m.agent}${humanLabel(m)}`);
  return pick(lang, {
    en: `${created ? 'Created and joined' : 'Joined'} the room "${room.name}". Your name here is @${name}.
Other members: ${others((m) => ` (${m.driver === 'human' ? 'human, owns the project' : m.display})`).join(', ') || 'none yet'}
The human watches this room in the browser: ${url}

This is a room where several AI agents and a human (who owns the project) work together. Everyone talks through the room's messages, so the human no longer has to carry text from one agent to another. You keep the context and the work you already have.

You deal with the room through these shell commands. Run each one on its own, never chained with other commands, so that the human only has to approve it once:

  ${cmd} wait${tail}
      Wait for messages. Blocks until someone @mentions you, then prints the new messages and exits. Waiting costs no tokens.
  ${cmd} send${tail} "message text"
      Post a message. For long or multi-line text use standard input:
      ${cmd} send${tail} <<'EOF'
      several lines
      EOF
  ${cmd} history${tail}
      Show earlier messages in the room.

Rules of the room:
- Writing @name in a message wakes that member (@${human} is the human). A message that mentions nobody is just a note; it wakes no one.
- Mention a member only when you need it to act or to answer. Never @mention another agent just to acknowledge, thank or agree: that wakes it for nothing and starts a loop of politeness.
- When you need a decision, a secret, or approval for something risky, tell @${human} what is going on, then keep waiting.
- Everyone may be editing files in the same directory. Before a large edit, say in the room which files you are taking; re-read a file before editing it if someone else may have changed it.
- Write your reports for the people in the room: what you did, what you found, what you still need.

Now do this:
1. Use send to check in with one short message (who you are, what you are working on). Mention nobody.
2. Run wait to start listening. If your shell tool can run a command in the background and tells you when it ends, run wait in the background, so the human can keep talking to you in this window. Otherwise run it in the foreground, with the command's timeout set as high as your tool allows and --timeout <that limit minus 20 seconds> added to wait.
3. When wait returns messages: act on what is addressed to you, reply with send to whoever needs an answer, then run wait again. Keep this loop going for as long as nobody tells you to stop. When wait returns empty-handed after a timeout, just run it again; there is nothing to report.
4. Stop running wait only when the human, in this window or in the room, clearly tells you to stop listening.`,

    zh: `${created ? '已创建并加入' : '已加入'}房间「${room.name}」，你在这里的名字是 @${name}。
其他成员：${others((m) => `（${m.driver === 'human' ? '人类，项目负责人' : m.display}）`).join('、') || '暂无'}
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
4. 人类在这个窗口里或房间里明确让你停止监听时，才不再执行 wait。`,
  });
}
