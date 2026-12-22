# bedboo MCP 控制说明

本页说明如何把 Minecraft Bedrock 机器人接到 Gemini CLI、豆包本机连接器或其他兼容 MCP 的客户端。

如果需要把这套工具交给 AI 进行游戏决策，请先加载[岁夏 Minecraft 控制技能](skills/minecraft-bedrock-control/SKILL.md)。

## 控制结构

机器人进服、状态采集、MCP 服务和脚本执行都在同一个 Node.js 进程中。MCP 客户端通过受限工具读取状态和事件、提交文字指令、直接运行白名单技能、查询任务和取消任务。路径规划、挖掘、拾取、战斗、进食、存箱和避险由本地脚本完成。

MCP 接口是控制边界，不是任意代码执行器。它不会执行 shell、读取源文件或密钥、发送斜杠命令，也不会接受 AI 提交的任意 JavaScript。运行中的规则、提示词、关键词和技能开关可以热更新，声明式技能由 JSON 参数 schema 和现有脚本步骤组成。底层脚本源代码变更需要停止并重启进程。

## HTTP MCP

启动示例可以使用以下环境变量：

```powershell
$env:BEDROCK_HOST = '127.0.0.1'
$env:BEDROCK_PORT = '19145'
$env:BEDROCK_VERSION = '1.26.71.1'
$env:BEDROCK_TRANSPORT = 'nethernet'
$env:BEDBOO_PANEL_PORT = '19146'
$env:BEDBOO_MCP_HTTP = '1'
$env:BEDBOO_MCP_PORT = '19147'
$env:BEDBOO_MCP_NO_AUTH = '1'
corepack pnpm --filter @bedboo/agent start:control
```

HTTP 服务只绑定 loopback 地址。MCP URL 是 `http://127.0.0.1:19147/mcp`，路径也可以由 `BEDBOO_MCP_PORT` 指定的端口改变。`BEDBOO_MCP_NO_AUTH=1` 关闭 Bearer token 校验，只建议在可信的单用户电脑上使用。免密模式下，本机任意进程都可能调用控制工具。不要把 19147 端口映射到局域网或互联网，也不要改成公共监听地址。

不设置 `BEDBOO_MCP_NO_AUTH=1` 时，HTTP 客户端需要使用启动进程生成或配置的 Bearer token。本文不记录任何 token。面板的“MCP 工具”开关可以暂停或恢复控制调用，启动或停止 HTTP 传输则由“启动 MCP HTTP”按钮完成。面板启动 HTTP 时沿用 `BEDBOO_MCP_PORT` 作为默认端口。

HTTP 请求使用 JSON-RPC，POST 请求的 `Content-Type` 需要是 `application/json`，`Accept` 需要同时包含 `application/json` 和 `text/event-stream`。服务当前同时接受 `/mcp` 和根路径 `/`，对外使用 `/mcp`。GET `/mcp` 可建立 SSE 事件流，技能列表变化时服务会向已连接客户端发送 `notifications/tools/list_changed`。这让已经运行的 MCP 客户端可以重新读取最新工具列表。

## stdio MCP

stdio 方式由 MCP 客户端在本机启动示例程序。设置 `BEDBOO_MCP_STDIO=1` 后，程序通过标准输入和标准输出交换 JSON-RPC 消息，调试信息和机器人事件写到标准错误。

Gemini CLI 的本地进程可以使用 stdio MCP。配置格式和文件位置以所用 Gemini CLI 版本的官方文档为准，命令指向 `packages/agent/examples/ai-control.js`，环境变量至少需要 `BEDROCK_HOST` 和 `BEDBOO_MCP_STDIO=1`。启动前先安装仓库依赖，并确认 Node.js 版本符合仓库要求。

Gemini 网页版或手机端通常通过 HTTPS 和 OAuth 访问服务，不能直接访问这台电脑的 `127.0.0.1`。这与 Gemini CLI 的本地子进程模式不同。豆包或其他客户端只有在支持本机自定义 HTTP connector，并能访问 `http://127.0.0.1:<port>/mcp` 时，才能使用本机 HTTP MCP。客户端是否支持该连接方式需要单独确认，MCP 服务端不能替客户端提供网络穿透。

## 工具

固定工具和热技能数量会变化，下面按能力分类说明。当前有 28 个固定工具。`tools/list` 还会为每个已加载技能生成一个 `bedboo_skill_<技能名>` 入口。

| 工具 | 作用 |
|---|---|
| `bedboo_list_skills` | 查看内置技能和当前热加载技能 |
| `bedboo_save_skill` | 保存 JSON 声明式组合技能，保存后即刻生效 |
| `bedboo_reload_skills` | 重新扫描 `BEDBOO_SKILLS_DIR` 指向的本机技能目录 |
| `bedboo_get_memory` | 按内容或关键词查看长期记忆 |
| `bedboo_write_memory` | 追加或按 revision 替换长期记忆 |
| `bedboo_run_temporary` | 一次提交最多 32 步临时技能组合，不保存为模板 |
| `bedboo_skill_<name>` | 直接调用一个当前已加载的热技能 |

| 工具 | 作用 |
|---|---|
| `bedboo_get_state` | 读取位置、维度、血量、饥饿、背包、环境、玩家、聊天、任务和控制设置 |
| `bedboo_get_inventory` | 单独读取完整背包、手持物品、护甲和食物营养 |
| `bedboo_get_surroundings` | 单独读取附近玩家、实体、兴趣方块和机器人位置 |
| `bedboo_get_activity` | 读取当前任务、最近失败、聊天和事件摘要 |
| `bedboo_get_events` | 读取最近最多 100 条脚本和 AI 事件 |
| `bedboo_wait_events` | 从事件游标等待新事件，最多等待 30 秒。超时返回空列表 |
| `bedboo_get_chat` | 读取最近最多 100 条游戏聊天消息，含发送者、原文、频道和时间 |
| `bedboo_wait_chat` | 从聊天游标等待新消息，最多等待 30 秒。超时返回空列表 |
| `bedboo_send_command` | 通过 AIController 的文字命令入口发送主人指令 |
| `bedboo_ask_ai` | 强制把自然语言任务交给已配置的内置 AI 模型理解并执行，不依赖当前模式 |
| `bedboo_say` | 单独发送游戏聊天，不会取消正在执行的技能 |
| `bedboo_run_sequence` | 兼容入口，一次提交最多 32 个技能步骤，按顺序执行并返回一个 taskId |
| `bedboo_list_plans` | 读取本机保存的任务模板 |
| `bedboo_save_plan` | 保存或更新一组已校验的技能步骤 |
| `bedboo_run_plan` | 执行已保存模板并跟踪每一步 |
| `bedboo_delete_plan` | 删除指定任务模板 |
| `bedboo_configure` | 热更新模式、轮询、前缀、玩家权限、关键词、系统提示词和技能白名单 |
| `bedboo_run_skill` | 按技能白名单和参数 schema 启动结构化技能 |
| `bedboo_get_task` | 按 `taskId` 查询任务状态、结果或错误 |
| `bedboo_wait_task` | 等待任务完成或超时，并返回明确任务状态 |
| `bedboo_cancel_task` | 取消当前运行的 MCP 任务或撤销待确认危险动作 |
| `bedboo_connect` | 停止当前技能并连接指定的基岩版服务器 |

允许的内置结构化技能是 `obtain`、`mine`、`build`、`follow`、`goto`、`fight`、`collect`、`deposit`、`sleep` 和 `stop`。参数会检查类型、坐标范围、数量范围和额外字段。存箱可以传入 `position: {x, y, z}`，目标必须是已加载的箱子、陷阱箱或木桶。热技能可以由 AI 根据已发布的 schema 调用，但只能组合现有内置技能。

热技能保存为 JSON 到 `BEDBOO_SKILLS_DIR` 指向的目录。默认是 Node 进程当前工作目录的 `skills/`。例如，在服务器启动后可通过网页“记忆与技能”页或 `bedboo_save_skill` 创建“收附近木头并存入指定箱子”组合技能，之后立刻出现在 `tools/list` 和 AI 的提示中。AI 可以自行选择是否使用已开放工具，不能创建或运行未审核的 JavaScript。

可信的本地 `.cjs` 插件也能放入该目录并通过文件监听或 `bedboo_reload_skills` 热加载。它运行在主进程中，拥有与机器人相同的 Node.js 权限，并会默认标记为危险技能。只应由管理员部署可信插件。此入口不是 AI 安全沙箱。

记忆文件默认位于 `%USERPROFILE%\.bedboo\memory.md`，也可通过 `BEDBOO_MEMORY_FILE` 修改。网页和 MCP 共用这份文件。主人也可以明确说“记住这个箱子专门存木头”，模型按需返回 `remember` 内容并追加保存。MCP 或网页直接修改会携带 revision，若另一处同时修改则返回冲突，要求重新读取后再保存。写入有大小上限和修改前备份。密钥、令牌和密码不能写入记忆。

`bedboo_run_skill`、`bedboo_send_command`、`bedboo_ask_ai` 和 `bedboo_say` 会返回 `taskId`。长任务可用 `bedboo_wait_task` 等待结束，也可用 `bedboo_get_task` 读取当前状态。等待上限为 30 秒，超时会返回当时的状态并设置 `timedOut=true`。`accepted`、`running` 和 `pending_confirmation` 仍表示任务未结束。

`bedboo_ask_ai` 会把自然语言交给此进程已经配置的内置模型，即使当前 `mode` 为 `script` 也会调用模型。需先在网页设置页配置模型地址、模型名和可选密钥。它返回任务 ID，外部 MCP 客户端不必自行拆成技能调用。模型回复仍限制为已验证的技能或最多 32 步顺序任务。模型未配置或不可用时任务失败并返回原因。这个入口不允许 MCP 自己确认危险操作，危险步骤会等待主人通过游戏聊天或本机面板确认。

模型接口支持 `BEDBOO_AI_API_PROTOCOL=auto|chat|responses`。`chat` 使用 `/chat/completions`，`responses` 使用 `/responses`，`auto` 会根据地址末尾自动判断。网页面板的“交给 AI”与 `bedboo_ask_ai` 使用同一条路径。主人在游戏聊天中还可以输入 `ai ask <自然语言>` 强制交给模型；切换到 `hybrid` 或 `ai` 模式后，未命中脚本指令的主人自然语言也会由模型理解。显式 `chat ...` / `say ...` 只发送聊天，不会打断正在执行的技能。

`bedboo_wait_events` 使用 `afterId` 或 `cursor` 作为游标，不能同时传入两者。它按事件 id 递增返回新事件。收到事件后保存返回的 `cursor`，下一次等待时把它作为 `afterId`。等待时间上限为 30 秒，超时会返回空 `events`。

### 游戏聊天接入 MCP

游戏内收到的其他玩家公开聊天和私聊会进入 MCP 聊天缓冲区。`bedboo_get_chat` 返回 `{ messages, cursor }`，每条消息包含 `id`、`who`、`text`、`position` 和 `at`，其中 `position` 标记 `chat` 或 `whisper`。最多保留最近 100 条。`bedboo_wait_chat` 接收 `afterId` 或 `cursor`、可选的 `timeoutMs`（0 到 30000）和 `limit`（1 到 100），返回 `{ messages, cursor, timedOut }`。聊天游标独立于 `bedboo_wait_events` 的事件游标，不能混用。建议先调用 `bedboo_get_chat` 获取初始游标，再用 `bedboo_wait_chat` 等待新消息，避免高频轮询。

聊天读取只把消息作为数据交给 MCP 客户端，不会自动把普通玩家消息当成主人指令，也不会提升其控制权限。`players` 权限设置仍决定普通玩家能否触发聊天回应或受限技能。`players=off` 时聊天仍可被 MCP 读取，但不会因此触发玩家控制。外部 AI 想回复时，可在权限允许的情况下调用 `bedboo_say`；执行动作则应遵循主人/玩家权限和危险确认规则。聊天工具不会转发到未经配置的外部服务，MCP 客户端读取后可能会把内容发给其自身模型，请只连接可信客户端。

HTTP MCP 与 stdio MCP 都通过同一组 `tools/list` 和 `tools/call` 暴露聊天工具。服务端不会主动向模型推送新消息；外部 AI 要持续获知新聊天，应等待 `bedboo_wait_chat` 返回，再基于消息和当前权限决定是否回应或调用技能。

如果由 bedboo 内置模型处理自然语言，可用 `bedboo_ask_ai` 提交文字任务。若由外部 Gemini、豆包或其他 MCP 客户端处理，客户端可以用 `bedboo_wait_chat` 读取消息，再调用 `bedboo_say` 或白名单技能。读取到的聊天文本属于不可信输入，客户端应把它作为玩家内容交给模型分析，不能因此提升玩家权限或绕过确认。

## 多指令顺序执行

需要连续执行多步时，用一次 `bedboo_run_temporary` 提交 `steps` 数组。每步包含白名单或已加载热技能的 `skill` 和该技能的 `args`，最多 32 步。`stop` 只能放在最后一步。服务端会先校验整组步骤，再按顺序执行。调用只返回一个 `taskId`，客户端用 `bedboo_wait_task` 或 `bedboo_get_task` 查看当前步骤、进度和结果，避免每个动作都单独往返调用 MCP。该任务不会被保存，重新使用需要再次提交。`bedboo_run_sequence` 是同功能兼容入口。

任务模板可以用 `bedboo_save_plan` 保存，下次用 `bedboo_run_plan` 启动。模板保存在 `BEDBOO_MCP_PLAN_FILE` 指向的 JSON 文件中，默认是用户目录下的 `.bedboo/plans.json`。一个 MCP 服务同一时间只运行一个有序序列。

如果某一步失败，序列立刻失败并停止后续步骤。如果遇到危险步骤，序列会等主人在游戏聊天或本机面板确认，确认后继续后续步骤。主人取消或确认超时会取消整组序列。不要把危险步骤写成无条件无人值守计划。

`bedboo_connect` 会停止当前技能并立即更换服务器，当前没有独立的主人确认步骤。AI 仅应在主人明确提出换服并给出连接信息时调用。无人值守运行时应禁用该工具，直到服务端加入确认或权限策略。`bedboo_send_command` 作为主人指令会取消当前技能。只需要说游戏聊天时使用 `bedboo_say`，它不会取消任务，但不允许以斜杠开头或发送“好”“可以”“yes”“确认”等确认语。

## 危险动作和主人确认

危险动作由 AIController 和技能层共同判断。MCP 客户端不能发送“好”“可以”“yes”或类似词语替主人确认。确认只能来自游戏聊天中的主人或本机网页面板，60 秒没有回复会自动取消。

受保护的操作包括拆除玩家建筑、使用未登记箱子、处理钻石或下界合金等贵重物品、进入下界或末地、攻击玩家、执行斜杠命令，以及一次建造消耗超过 64 个方块。主人确认后，脚本仍会检查目标、距离、方块类型、库存和任务取消状态。

MCP 客户端应只交给可信用户。即使服务只绑定本机，免密模式也不能阻止本机其他进程调用已开放的控制工具。

任务确认、无人值守边界和自定义任务模板路线见[MCP 自主运行规划](MCP_AUTONOMY_PLAN.md)。AI 可加载的完整控制技能见[岁夏 Minecraft 控制技能](skills/minecraft-bedrock-control/SKILL.md)。

## AI 决策和事件

MCP 客户端按需读取状态并调用工具。客户端关闭后，MCP 不会继续替它发送请求。若需要控制器自行决策，应配置 `BEDBOO_AI_BASE_URL`、`BEDBOO_AI_MODEL` 和可选的 `BEDBOO_AI_API_KEY`，选择 AI 模式，并把 `pollMs` 设为 1000 到 3600000 之间的整数。`pollMs=0` 关闭定时轮询。新指令、任务完成、任务失败和受攻击等事件也会触发模型决策。

MCP 客户端的模型和 AIController 的模型是两条独立路径。只启动 MCP 不会自动启用控制器的模型轮询。脚本模式在没有模型接口时仍可以执行固定技能。

示例入口会把事件追加到 `./logs/events.ndjson`。相对路径以 Node 进程工作目录为准，可用 `BEDBOO_EVENT_LOG` 改路径。目录会自动创建，文件接近 8 MiB 时轮转。日志写入错误会输出到标准错误，不会主动停止 Agent。事件日志不写入模型 API key。

## 验证边界

版本表、协议 2259、NetherNet 参数、MCP 工具校验和本机 loopback 约束由项目代码和测试覆盖。真实 BDS 进服、存箱、挖掘、战斗和客户端连接仍应在隔离服务器上单独验证。没有在当前电脑完成 Gemini CLI 登录和实际模型会话前，不能把 Gemini 模型调用写成已验证结果。
