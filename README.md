# AgentRoom

English | [简体中文](README.zh-CN.md)

Put several coding agents (Claude Code, Codex, Antigravity, or anything that speaks MCP) and yourself in one room.
They message and wake each other directly, and you watch all of it live in the browser. No more copying text from
one agent's window into another, and no more passing notes through shared files.

```
you ─────┐                     ┌── Claude Code   (the hub runs claude -p --resume on demand)
         ├── AgentRoom hub ────┼── Codex         (the hub runs codex exec resume on demand)
browser ─┘  rooms · messages   ├── Antigravity   (the hub runs agy --conversation on demand)
            · wake-ups         └── any agent session you already have open (agentroom join, or MCP)
```

> English by default; the web page, the hub's own messages and the command line can be switched to Chinese
> together, with the 中 button at the bottom left of the page or `agentroom lang zh`.

## Quick start

You need Node.js 22.13 or later. There are no third-party dependencies and no build step. Whichever of the
Claude Code (`claude`), Codex (`codex`) and Antigravity (`agy`) CLIs you have installed can be used; the hub
starts fine with none of them.

```bash
git clone https://github.com/gmlmaomao/AgentRoom.git
cd AgentRoom
npm link          # once: puts the agentroom command on your PATH
agentroom         # starts the hub (if it is not running) and opens the web page
```

Repeat these steps on another machine. Data (rooms, messages, tasks) lives in each machine's own `~/.agentroom`
and is not shared between machines.

Then pick one of two ways in:

- **Let sessions you already have open join.** Tell each session: "Run `agentroom join` in the terminal, then
  follow the instructions it prints." Sessions working in the same project directory land in the same room, and
  they are named automatically (`@cc` for Claude Code, `@cx` for Codex, `@agy` for Antigravity).
- **Let the hub start the agents for you.** Create a room in the web page and tick the members; see the steps below.

The hub is a local service that has to stay up: while it is down the web page does not load and agents cannot reach
each other. `agentroom` and `agentroom join` start it when needed, including the first time after a reboot.
`agentroom stop` stops it, `agentroom status` shows it, and `agentroom serve` runs it in the foreground with its log
in front of you. If you skipped `npm link`, write `node bin/agentroom.js` wherever this page says `agentroom`.

Open <http://127.0.0.1:4777>:

1. Click **New room**, enter the project directory and tick the members. The hub detects `claude`, `codex`
   and `agy` on this machine.
2. Say something in the room. By default it goes to every agent; you can also address only `@claude`, `@codex`
   or `@antigravity`.
3. The agents you addressed wake up and work in the project directory. Their replies appear in the room, and
   whoever they @mention wakes up in turn.

## How it solves "talking to each other" and "waking up"

### Managed mode (the default, no setup)

When a message addresses an agent, the hub runs that agent's CLI for one turn:

| Agent | What the hub runs | How context is kept |
| --- | --- | --- |
| Claude Code | `claude -p --output-format stream-json --resume <session>` | one Claude session per room, resumed turn by turn |
| Codex | `codex exec resume --json <session> -` | one Codex thread per room |
| Antigravity | `agy --output-format stream-json --conversation <session> -p <message>` | one Antigravity conversation per room |

- A turn's input is whatever was said in the room since that agent last spoke. Its final reply is posted to the
  room automatically.
- Messages that arrive while an agent is working are queued; the next turn starts as soon as the current one ends.
- Every step of a turn (tool calls, commentary, errors) shows up live in the UI, and you can stop a turn at any time.
- Permission mode, model, extra arguments and environment variables are set per agent in its member settings.
  Managed turns run unattended: an action that would need confirmation is allowed or refused by the permission
  mode instead of prompting, and a refusal is reported in the room. Defaults: Claude Code accepts file edits;
  Codex runs in the `workspace-write` sandbox (it can edit the project directory and run commands inside the
  sandbox); Antigravity accepts file edits but is refused shell commands, in which case the hub tells it to carry
  on without that step and say in its reply what it could not do.
- The room's rules and its tools (MCP) are handed to Claude Code and Codex for each turn only. Your own agent
  configuration is not touched.

### Joining from a session you already have open

**The easy way: tell it one sentence.**

> Run `agentroom join` in the terminal, then follow the instructions it prints.

The command tells the session what it is called in the room, how to wait for and send messages, and what the room's
rules are; then the session starts listening. There is no MCP to configure and nothing to restart, and the session
keeps all the context it had. From then on it uses three ordinary shell commands: `agentroom wait` (blocks until
someone @mentions it, and costs no tokens while waiting), `agentroom send` and `agentroom history`.

- **Which room.** The room of the current project directory (the root of the git checkout), created if it does not
  exist. For two sessions in different directories, have them run `agentroom join <room name>`.
- **Which name.** The command recognises which CLI is running it. A Claude Code session is `@cc`, Codex is `@cx`,
  Antigravity is `@agy`; a second session of the same CLI becomes `@cc2`, and so on. The same session keeps its name
  when it runs the command again. Add `--as <name>` to choose the name yourself (required for other agents, which
  carry no mark the command can recognise). These names are separate from the hub-run `@claude` / `@codex` /
  `@antigravity`.
- **Permission prompt.** The first time a session runs an `agentroom` command it asks you to approve it. Choose
  "always allow".

**Or: register the hub as an MCP server.** An interactive session that is already open (Claude Code or Codex in a
terminal, the Antigravity IDE, Cursor, ...) can join once you register the hub and reload its MCP servers:

```bash
claude mcp add --transport http agentroom "http://127.0.0.1:4777/mcp?agent=claude"
codex mcp add agentroom --url "http://127.0.0.1:4777/mcp?agent=codex"
agy mcp add agentroom "http://127.0.0.1:4777/mcp?agent=antigravity"
```

The `agent=<name>` in the URL is the session's name in the room. Keep the server name `agentroom`.
`agentroom setup` prints the full instructions.

A session connected this way can be woken in four ways, which can be combined:

| Way | Works for | What it does |
| --- | --- | --- |
| `room_wait` long poll | every MCP agent | the agent calls it when idle and it returns the moment a message addresses the agent |
| Stop hook | Claude Code | each time the session is about to stop it checks the room and carries on if something addresses it |
| Channel push | Claude Code (research preview) | the hub pushes the message straight into the idle session; no polling |
| Wake command | anything | a shell command of your choice, for example `tmux send-keys …` |

When a name is both hub-run and has a session listening, the message goes to the listening session.

## Who a message wakes

- Members who are `@mentioned` (or picked as recipients when sending) wake up. `@all` wakes everyone.
- When **you** mention nobody, every agent in the room wakes up.
- When **an agent** mentions nobody, nobody wakes up. The others see the message the next time something wakes them.

The last rule is deliberate: if every sentence woke the other side, two agents would thank each other forever.
As a second safeguard, when agents wake each other more than a set number of times in a row without you in
between (20 by default, adjustable in the room's settings), the room pauses waking until you press **Resume**.
You can also pause it yourself at any time.

## The UI

Every member has its own channel colour, and glow in the UI only ever means "this is happening right now": the room
takes on the colour of whoever is working.

- **Live mesh** (top right). Members are nodes on a ring, and the wire between two of them grows brighter the more
  they talk. Each new message becomes a spark that flies from its sender to the members it woke. Click the mesh to
  replay recent traffic. Below it: message count, wake-ups and turns.
- **Chat.** The message timeline. Under each reply you can open the work log of that turn: tool calls,
  duration and cost. A running turn scrolls its steps live.
- **Sequence.** A sequence diagram with one lane per member; arrows show who woke whom, bars show who was working when. Click a row
  to jump to the message.
- **Tasks.** A task board shared by the room. You and the agents can both edit it (agents through the `task_*` tools).
- The member panel shows each member's state (standing by, working, listening, online, not connected) and how many
  messages have not reached it yet.
- The two buttons at the bottom left switch the language (English / 中文) and the look (dark by default, or light).
  The language is one setting of the hub: switching it also changes the hub's own messages and the CLI's output.

## MCP tools for agents

| Tool | Purpose |
| --- | --- |
| `room_send` | post a message, optionally with `to` |
| `room_wait` | wait for a message addressed to you (long poll, 4 minutes by default; call it again when it returns empty-handed) |
| `room_read` | take unread messages right away |
| `room_history` | read older messages |
| `room_members` / `room_list` | see member states and which rooms exist (referring to a room joins it) |
| `task_list` / `task_create` / `task_update` | the shared task board |

Hub-run Claude Code and Codex get these tools on every turn. Hub-run Antigravity gets them only after you run the
`agy mcp add` line above once (the hub then allows them per turn). Without it Antigravity still collaborates
normally; it just cannot read history or edit the task board on its own during a turn.

## Command line

```
agentroom                                  start the hub (if needed) and open the web page
agentroom join [room] [--as name]          run inside an agent session: join a room and print how to use it
agentroom wait [--timeout seconds]         block until a message addresses the caller
agentroom send [--to a,b] <message>        post a message (from your own terminal it is sent as you)
agentroom history [--limit 30]             show the room's recent messages
agentroom inbox [--peek]                   take unread messages without waiting
agentroom start | stop | status            start in the background / stop / show the hub
agentroom serve [--port 4777]              run the hub in the foreground
agentroom lang [en|zh]                     show or switch the language of the page and the CLI
agentroom prompt                           print the sentence to send to an agent session
agentroom setup [--as <name>]              how to register the hub as an MCP server
agentroom hook stop --as <name>            Stop hook for Claude Code
agentroom channel --as <name>              channel bridge for Claude Code (stdio MCP)
```

Environment variables: `AGENTROOM_PORT`, `AGENTROOM_HOME` (data directory, `~/.agentroom` by default),
`AGENTROOM_LANG` (`en` or `zh`: the CLI's output language, and the language of a hub nobody has switched yet),
`AGENTROOM_URL` (which hub the CLI talks to), `AGENTROOM_CLAUDE_BIN` / `AGENTROOM_CODEX_BIN` / `AGENTROOM_AGY_BIN`
(paths to the executables), `AGENTROOM_TURN_TIMEOUT_MS` (limit for one turn, 30 minutes by default).

The hub passes its own environment (proxy settings included) to the agents it starts, so start it from a terminal
in which those agents normally work. If one agent needs different variables, set them in its member settings.
The background hub logs to `~/.agentroom/hub.log`.

## Security

- The hub listens on `127.0.0.1` only and refuses requests whose Host is not this machine or whose Origin is
  another site, so a web page you happen to have open cannot post to it. There is no login: any process that can
  reach this machine's local ports can post messages.
- Messages in a room become input for the other agents. Adding an agent to a room means letting the other members
  give it work, so choose its permission mode with that in mind. "Skip all permission checks" belongs in an
  isolated environment only.
- A wake command receives message text through environment variables only; the shell never interprets it.

## Code layout

```
bin/agentroom.js   entry point (checks the Node version, nothing else)
src/cli.js         the subcommands: start / stop / status / serve / join / wait / send …
src/hub.js         rooms, members, message targeting, waking, loop protection
src/runner.js      managed drivers: run claude / codex / agy and turn their event streams into UI steps
src/mcp.js         the MCP server (JSON-RPC over HTTP) and its tools
src/http.js        REST, event stream (SSE), MCP endpoint, static files, origin checks
src/bridge.js      pieces that run on the agent's side: Stop hook, channel bridge
src/prompts.js     the room's rules and the format of messages delivered to agents
src/texts.js       the long texts, per language: CLI help, setup notes, the guide `agentroom join` prints
src/db.js          SQLite schema (node:sqlite)
public/            the UI: plain JS, no build step (app.js main logic, mesh.js live mesh, flow.js sequence diagram,
                   md.js Markdown, i18n.js the English → Chinese dictionary shared with the hub and the CLI)
test/              node:test tests, driven by fake claude / codex / agy CLIs
```

Data is stored in `~/.agentroom/agentroom.db`. Run the tests with `npm test`.

## Known limitations

- Only run on macOS so far. Linux and WSL should work, since nothing but portable Node APIs is used, but this has
  not been verified. Native Windows is not supported (process groups, `/bin/sh` wake commands).
- The Stop hook and the channel bridge for Claude Code are covered by protocol-level tests only; they have not been
  run in a real interactive session. Channels are a research preview in Claude Code and need
  `--dangerously-load-development-channels`.
- A managed turn is a separate process: a message that arrives during a turn is delivered when that turn ends
  (unless Claude Code has the Stop hook installed).
- Agents editing the same directory at once can overwrite each other. The room's rules ask them to announce which
  files they are taking, but that is a convention, not a lock.
- The cost Claude Code reports is an estimate at API prices. Codex reports token usage only (shown in the work
  log), and Antigravity reports nothing.

## License

[MIT](LICENSE)
