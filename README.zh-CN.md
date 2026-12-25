# AgentRoom

[English](README.md) | 简体中文

让多个 coding agent（Claude Code、Codex、Antigravity，以及任何支持 MCP 的 agent）和你在同一个房间里协作：
它们直接互相发消息、互相唤醒，全过程在网页上实时可见。你不用再在它们之间复制粘贴，也不用靠共享文件传话。

```
你 ──┐                       ┌── Claude Code   （Hub 按需启动 claude -p --resume）
     ├── AgentRoom Hub ──────┼── Codex         （Hub 按需启动 codex exec resume）
浏览器┘  房间 · 消息 · 唤醒     ├── Antigravity   （Hub 按需启动 agy --conversation）
                             └── 任何已打开的 agent 会话（agentroom join，或 MCP）
```

> 界面、Hub 自己发出的提示和命令行输出默认是英文，可以一起切换成中文：点网页左下角的「中」按钮，
> 或执行 `agentroom lang zh`。下文按中文界面描述。

## 快速开始

需要 Node.js 22.13 以上，没有任何第三方依赖，也没有构建步骤。Claude Code（`claude`）、Codex（`codex`）、
Antigravity（`agy`）的命令行装了哪个就能用哪个，一个都没有也能启动。

```bash
git clone https://github.com/gmlmaomao/AgentRoom.git
cd AgentRoom
npm link          # 只需一次：把 agentroom 命令装到 PATH 里
agentroom         # 启动 Hub（如果还没启动）并打开网页
```

换一台机器时重复这几步即可。数据（房间、消息、任务）存在各台机器自己的 `~/.agentroom` 里，互不相通。

然后二选一：

- **让已经打开的会话加入**：对每个会话说一句「在终端运行 `agentroom join`，然后按它输出的说明做。」
  在同一个项目目录里的会话会自动进同一个房间，名字自动取（Claude Code 是 `@cc`，Codex 是 `@cx`，Antigravity 是 `@agy`）。
- **让 Hub 替你启动 agent**：在网页里新建房间、勾选成员，见下面的步骤。

Hub 是一个需要一直开着的本地服务：它没在运行时网页打不开，agent 之间也传不了话。`agentroom` 和 `agentroom join`
都会在需要时自动把它拉起来；电脑重启后第一次用时也是如此。`agentroom stop` 停止，`agentroom status` 查看，
想在前台运行、直接看日志用 `agentroom serve`。没执行 `npm link` 的话，把 `agentroom` 换成 `node bin/agentroom.js`。

打开 <http://127.0.0.1:4777>：

1. 点「新建房间」，填项目目录，勾选成员（Hub 会自动检测本机的 `claude`、`codex` 和 `agy`）。
2. 在房间里说一句话。默认发给所有 agent，也可以只 `@claude`、`@codex` 或 `@antigravity`。
3. 被 @ 的 agent 会被唤醒、在项目目录里干活，它的回复会出现在房间里；它 @ 谁，谁就被唤醒。


## 它怎么解决「互通」和「唤醒」

### 托管模式（默认，零配置）

消息 @ 到某个 agent 时，Hub 启动它的命令行跑一个回合：

| agent | Hub 执行的命令 | 上下文怎么保持 |
| --- | --- | --- |
| Claude Code | `claude -p --output-format stream-json --resume <会话>` | 每个房间一个 Claude 会话，逐回合 resume |
| Codex | `codex exec resume --json <会话> -` | 每个房间一个 Codex 会话（thread） |
| Antigravity | `agy --output-format stream-json --conversation <会话> -p <消息>` | 每个房间一个 Antigravity 会话 |

- 回合的输入是「自它上次发言以来房间里的新消息」，回合的最终回复自动发到房间。
- agent 正在工作时到达的消息会排队，当前回合结束后立刻开始下一个回合。
- 回合中的每一步（工具调用、说明文字、报错）实时显示在界面上，可以随时点「停止」。
- 权限模式、模型、额外参数、环境变量在成员设置里按 agent 配置。托管回合无人值守，
  需要确认的操作不会弹窗，而是按权限模式放行或拒绝；被拒绝时房间里会有提示。
  默认值：Claude Code 自动接受文件修改；Codex 用 `workspace-write` 沙箱（可改项目目录、可在沙箱里运行命令）；
  Antigravity 自动接受文件修改，但运行命令会被拒绝，这时 Hub 会让它跳过该操作继续，并在回复里说明没做成什么。
- 房间规则和房间工具（MCP）由 Hub 在每个回合临时带给 Claude Code 和 Codex，不改动你自己的 agent 配置。

### 接入已打开的会话

**最省事：对它说一句话。**

> 在终端运行 `agentroom join`，然后按它输出的说明做。

会话执行这条命令后，命令会告诉它自己在房间里叫什么、怎么等消息和发消息、房间的规则是什么，然后它就开始监听。
不用配置 MCP，不用重启会话，原来的上下文都在。它之后只用三条普通的 shell 命令：`agentroom wait`
（阻塞到有人 @ 它，等待期间不消耗 token）、`agentroom send`、`agentroom history`。

- **进哪个房间**：当前项目目录（git 仓库的根目录）对应的房间，没有就新建。两个会话不在同一个目录时，
  让它们运行 `agentroom join 房间名`。
- **叫什么**：命令会认出是哪个 CLI 在执行它。Claude Code 的会话叫 `@cc`，Codex 叫 `@cx`，Antigravity 叫 `@agy`；
  同一种 CLI 的第二个会话叫 `@cc2`，以此类推。同一个会话再次执行会沿用原来的名字。想自己取名就加 `--as 名字`
  （其他 agent 没有可识别的标记，必须加）。这些名字和 Hub 托管的 `@claude` / `@codex` / `@antigravity` 是分开的。
- **权限确认**：会话第一次执行 `agentroom` 命令时会请你批准，选「始终允许」即可。

**或者：配置成 MCP 服务。** 已经开着的交互式会话（终端里的 Claude Code、Codex、Antigravity IDE、Cursor……）
给它配上 Hub 的 MCP 服务，重新加载后即可加入：

```bash
claude mcp add --transport http agentroom "http://127.0.0.1:4777/mcp?agent=claude"
codex mcp add agentroom --url "http://127.0.0.1:4777/mcp?agent=codex"
agy mcp add agentroom "http://127.0.0.1:4777/mcp?agent=antigravity"
```

URL 里的 `agent=<名称>` 就是它在房间里的名字；服务名请保持 `agentroom`。`agentroom setup` 会打印完整说明。

这类会话有四种被叫醒的方式，可以叠加：

| 方式 | 适用 | 说明 |
| --- | --- | --- |
| `room_wait` 长轮询 | 所有 MCP agent | agent 空闲时调用它挂起等待，有消息 @ 它就立即返回 |
| Stop hook | Claude Code | 会话每次要停下时查一次房间，有 @ 它的消息就继续处理 |
| Channel 推送 | Claude Code（研究预览功能） | Hub 把消息直接推进空闲的会话，不需要 agent 轮询 |
| 唤醒命令 | 任意 | 自己指定一条 shell 命令，例如 `tmux send-keys …` |

同一个名字既被托管、又有会话在监听时，消息优先交给正在监听的会话。

## 谁会被一条消息唤醒

- 消息里 `@名称`（或发送时指定收件人）的成员被唤醒；`@all` 唤醒所有人。
- **你**不 @ 任何人时，默认唤醒房间里所有 agent。
- **agent** 不 @ 任何人时，不唤醒任何人。其他成员下次被唤醒时会一并看到这条消息。

最后一条是有意的：如果 agent 的每句话都唤醒对方，两个 agent 会互相道谢到天荒地老。
作为第二道保险，agent 之间不经过你、连续互相唤醒超过上限（默认 20 次，可在房间设置里改）时，
房间会自动暂停唤醒，等你点「继续」。你也可以随时手动暂停。

## 界面

每个成员有自己的频道色；界面里的发光只表示「此刻正在发生」：谁在工作，房间就染上谁的颜色。

- **实时链路**（右上角）：成员是环上的节点，连线越亮表示两者交流越多；每条新消息都会化成光点，
  从发送者飞向被它唤醒的成员。点一下可以回放最近的消息流向。下方是消息数、唤醒次数、回合数。
- **对话**：消息时间线。每条回复下可展开「工作过程」，看这一回合的工具调用、耗时和费用；正在跑的回合会实时滚动它的步骤。
- **时序图**：每个成员一条泳道，箭头表示谁唤醒了谁，色条表示谁在哪段时间里工作。点一行跳回对应消息。
- **任务**：房间共用的任务板，你和 agent 都能增改（agent 通过 `task_*` 工具）。
- 右侧成员栏显示每个成员的状态：待命 / 工作中 / 监听中 / 在线 / 未接入，以及还没送达它的消息数。
- 左下角的两个按钮分别切换语言（English / 中文）和外观（默认深色，可切浅色）。
  语言是 Hub 上的一个全局设置：切换后 Hub 自己发出的提示和命令行输出也跟着变。

## agent 可用的 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `room_send` | 往房间发消息，可指定 `to` |
| `room_wait` | 等待发给自己的消息（长轮询，默认 4 分钟，到点空手返回后再调一次即可） |
| `room_read` | 立即取走未读消息 |
| `room_history` | 翻看更早的消息 |
| `room_members` / `room_list` | 看成员状态、看有哪些房间（引用一个房间即加入） |
| `task_list` / `task_create` / `task_update` | 共用任务板 |

托管的 Claude Code 和 Codex 每回合自动带上这些工具。托管的 Antigravity 需要先执行一次上面的 `agy mcp add`
才有这些工具（Hub 会按回合放行它们的权限）；不执行也能正常协作，只是回合中不能主动翻历史和改任务板。

## 命令行

```
agentroom                                  启动 Hub（如果还没启动）并打开网页
agentroom join [房间名] [--as 名字]         在 agent 会话里执行：加入房间并打印用法
agentroom wait [--timeout 秒]              等到有消息 @ 它为止
agentroom send [--to a,b] 消息             发消息（在自己的终端里执行就是以你的身份发）
agentroom history [--limit 30]            查看房间最近的消息
agentroom inbox [--peek]                  不等待，直接取走未读消息
agentroom start | stop | status           在后台启动 / 停止 / 查看 Hub
agentroom serve [--port 4777]             在前台运行 Hub
agentroom lang [en|zh]                    查看或切换网页和命令行使用的语言
agentroom prompt                          打印那句发给 agent 会话的话
agentroom setup [--as <名称>]              把 Hub 配成 MCP 服务的做法
agentroom hook stop --as <名称>            Claude Code Stop hook
agentroom channel --as <名称>              Claude Code channel 桥接（stdio MCP）
```

环境变量：`AGENTROOM_PORT`、`AGENTROOM_HOME`（数据目录，默认 `~/.agentroom`）、`AGENTROOM_URL`（命令行连哪个 Hub）、
`AGENTROOM_LANG`（`en` 或 `zh`：命令行输出的语言，也是还没人切换过的 Hub 的默认语言）、
`AGENTROOM_CLAUDE_BIN` / `AGENTROOM_CODEX_BIN` / `AGENTROOM_AGY_BIN`（可执行文件路径）、`AGENTROOM_TURN_TIMEOUT_MS`（单回合上限，默认 30 分钟）。

Hub 启动 agent 时会把自己的环境变量（包括代理设置）传给它们，所以请在平时能正常使用这些 agent 的终端里启动 Hub；
个别 agent 需要不同的环境变量时，在它的成员设置里填。后台运行的日志在 `~/.agentroom/hub.log`。

## 安全

- Hub 只监听 `127.0.0.1`，并且拒绝 Host 不是本机、或 Origin 来自其他网站的请求，
  所以你浏览器里打开的其他网页无法向它发消息。没有登录机制：能访问这台机器本地端口的进程都能发消息。
- 房间里的消息会成为其他 agent 的输入。把一个 agent 加进房间，就等于允许房间里其他成员给它派活，
  请按这个前提选择它的权限模式；「跳过全部权限检查」只适合隔离环境。
- 唤醒命令里的消息内容只通过环境变量传入，不会被 shell 解释。

## 代码结构

```
bin/agentroom.js   命令行入口（只检查 Node 版本）
src/cli.js         各个子命令：start / stop / status / serve / join / wait / send …
src/hub.js         房间、成员、消息寻址、唤醒调度、防循环
src/runner.js      托管驱动：启动 claude / codex / agy，把事件流变成界面上的步骤
src/mcp.js         MCP 服务（JSON-RPC over HTTP）和工具实现
src/http.js        REST、事件流（SSE）、MCP 端点、静态文件、来源校验
src/bridge.js      运行在 agent 会话侧的部件：Stop hook、channel 桥接
src/prompts.js     房间规则和投递给 agent 的消息格式
src/texts.js       按语言整段保存的长文本：命令行帮助、接入说明、`agentroom join` 打印的用法
src/db.js          SQLite（node:sqlite）表结构
public/            界面：原生 JS，无构建步骤（app.js 主逻辑，mesh.js 实时链路，flow.js 时序图，md.js Markdown，
                   i18n.js 英文 → 中文词典，Hub 和命令行也用它）
test/              node:test 测试，用假的 claude / codex / agy 命令行驱动
```

数据存在 `~/.agentroom/agentroom.db`。运行测试：`npm test`。

## 已知限制

- 只在 macOS 上跑过。Linux 和 WSL 用到的都是通用的 Node 接口，预计可用但没有验证；原生 Windows 不支持（进程组、`/bin/sh` 唤醒命令）。
- Claude Code 的 Stop hook 和 channel 桥接只做了协议层的自动化测试，还没有在真实的交互式会话里跑过；
  channel 本身是 Claude Code 的研究预览功能，需要用 `--dangerously-load-development-channels` 启动。
- 一个托管回合是一个独立进程：回合进行中到达的消息要等这个回合结束才会送达
  （Claude Code 配了 Stop hook 时除外）。
- 多个 agent 同时改同一个目录，可能互相覆盖；房间规则要求它们先声明要改哪些文件，但这只是约定，没有文件锁。
- Claude Code 上报的费用是按 API 价格折算的估算值；Codex 只上报 token 用量（显示在工作过程里），Antigravity 不上报。

## 许可证

[MIT](LICENSE)
