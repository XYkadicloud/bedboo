# @bedboo/agent

`@bedboo/agent` 是运行在 [bedboo](../bedboo) 上的脚本生存 Agent。它连接 Bedrock Dedicated Server，能执行采集木材、制作工具、挖矿、合成、熔炼、建造、战斗、进食、拾取掉落物、存放物品、避开岩浆和水以及死亡后回收物品等操作。

Agent 的执行层不依赖语言模型。每个技能都是可取消的脚本任务。AIController 是可选的决策层，只负责从状态快照中选择白名单技能和参数。

## 快速开始

```js
const { Agent } = require('@bedboo/agent')

const agent = await Agent.create({
  host: '127.0.0.1',
  port: 19132,
  username: '岁夏',
  botOptions: {
    version: '1.26.71.1',
    auth: 'offline',
    transport: 'nethernet',
    nethernet: { signalling: 'http' }
  },
  safety: true,
  autoEat: true,
  recoverItems: true
})

await agent.run('obtain', { item: 'iron_pickaxe' })
await agent.run('build', { blueprint: 'house5x5' })
await agent.run('mine', { all: [{ item: 'diamond' }, { item: 'emerald' }] })
agent.writeReport('report.json')
await agent.stop()
```

机器人以普通离线玩家身份进入服务器，没有管理员权限，也不会执行斜杠命令。

## 启动 AI 控制和面板

示例入口是 `examples/ai-control.js`。在仓库根目录运行：

```sh
corepack pnpm --filter @bedboo/agent start:control
```

至少设置 `BEDROCK_HOST`。还可以设置 `BEDROCK_PORT`、`BEDROCK_USERNAME`、`BEDROCK_VERSION`、`BEDROCK_AUTH`、`BEDROCK_TRANSPORT`、`BEDROCK_SIGNAL_MODE`、`BEDBOO_OWNER`、`BEDBOO_ADMINS`、`BEDBOO_CONFIRMATION_MODE`、`BEDBOO_AI_MODE` 和 `BEDBOO_PANEL_PORT`。管理员可用逗号分隔多个名字，例如 `$env:BEDBOO_ADMINS = 'Rin,Mina'`。确认模式可用 `admins`、`anyone` 或 `panel`。`BEDROCK_TRANSPORT=nethernet` 会使用 NetherNet，信令默认使用 HTTP。`BEDROCK_VERSION=1.26.71.1` 会解析到协议族 1.26.70，协议号为 2259。

面板默认只监听本机。固定端口的隔离测试示例可以使用 `BEDBOO_PANEL_PORT=19146`。启动后打开 `http://127.0.0.1:19146/`。面板能查看位置、维度、血量、饥饿、氧气（状态接口提供时）、护甲、背包、食物估值、附近实体和方块、在线玩家、游戏聊天、当前任务和事件。

管理员可在面板“运行设置”填写一个或多个玩家名（逗号分隔），留空会关闭管理员聊天权限。确认方式可选“仅管理员回复 yes”“任意玩家回复 yes”或“仅网页面板确认”。无管理员时，高危操作只能由本机面板确认。离线登录不能验证玩家身份，管理员名可能被其他玩家冒用；若服务器不可信，建议选“仅网页面板确认”。管理员列表不会开放给 MCP 修改。

面板可以发送技能指令、暂停或恢复 AI 决策、切换脚本、混合和 AI 模式、修改轮询间隔、提示词、关键词、技能白名单、玩家权限和模型配置。修改会作用于当前进程。面板的“记忆与技能”页读写长期记忆、人格文件并保存声明式组合技能，定义保存后立即热加载。普通源代码变更仍需停止并重启机器人。

默认记忆路径是 `%USERPROFILE%\.bedboo\memory.md`，可通过 `BEDBOO_MEMORY_FILE` 修改。通过聊天要求 AI 记住稳定事实或偏好时，模型返回的 `remember` 会追加到该文件。控制面板或 MCP 也可手工读取和编辑。不要保存密钥或密码。文件限制为 64 KiB，写入时做长度和 revision 冲突校验，覆盖前自动备份。

默认人格路径是 `%USERPROFILE%\.bedboo\persona.md`，可通过 `BEDBOO_PERSONA_FILE` 修改。人格文件用于语气、称呼和低风险偏好，默认简体中文、自然友好、执行后简短汇报。AI 每次决策会读取人格文件，保存后下一轮生效。人格内容不能改变系统规则、玩家身份、技能权限或高危操作确认。文件限制为 16 KiB，面板与 MCP 写入会做 revision 冲突校验并在覆盖前备份。

热技能目录默认为当前工作目录下的 `skills/`，可用 `BEDBOO_SKILLS_DIR` 修改。网页/MCP 可以保存由 JSON Schema 参数和内置技能步骤组成的组合技能，工具列表会动态更新。也可把可信的 `.cjs` 插件放入目录后热加载，这会执行插件代码并授予它 Node.js 进程权限。不要放入不可信或由 AI 自行生成的代码。新写底层采集、种田等行为仍需要开发真正的脚本技能并测试。

普通用户操作方法见[网页面板操作手册](panel/README.md)。

给兼容 `SKILL.md` 的 AI 安装或加载[岁夏 Minecraft 控制技能](skills/minecraft-bedrock-control/SKILL.md)。旧版[AI 操控手册入口](AI_PLAYBOOK.md)继续保留。

## 模型配置

AIController 支持 OpenAI 兼容的 Chat Completions 和 Responses 接口。可以在进程环境中设置 `BEDBOO_AI_BASE_URL`、`BEDBOO_AI_MODEL`、`BEDBOO_AI_API_KEY` 以及可选的 `BEDBOO_AI_API_PROTOCOL=auto|chat|responses`，也可以从本机面板输入或替换这些设置。`auto` 会在地址以 `/responses` 结尾时选择 Responses，否则选择 Chat Completions。密钥只保存在当前进程内存，不会显示在状态中，也不会写入事件日志。

脚本模式不需要模型服务。混合模式会先处理显式技能指令和关键词规则，再把没有匹配的主人指令交给模型。AI 模式会把主人的自然语言交给模型。示例入口在检测到模型地址和模型名称时默认使用混合模式，没有配置模型时默认使用脚本模式，可通过 `BEDBOO_AI_MODE=script|hybrid|ai` 显式覆盖。`pollMs=0` 关闭定时轮询，设置为 1000 到 3600000 之间的整数时，控制器会在空闲时按间隔触发决策。新指令、任务完成、任务失败和受攻击等事件也会触发一次决策。

## MCP 控制

MCP 桥接使用 Node.js 内置 HTTP 和 stdio，不新增 MCP 依赖。当前提供 30 个固定工具，并为每个已加载热技能添加动态工具。工具覆盖状态/背包/环境、任务和事件、游戏聊天读取、自然语言 AI 任务、单技能与一次性临时多步执行、长期记忆、人格文件、热技能和模板管理、聊天发送、连接和有限的热配置。

`bedboo_run_skill` 只能调用白名单技能，参数按技能 schema 校验。`bedboo_run_temporary` 可一次提交最多 32 个技能步骤，按顺序执行且不会保存为模板。`bedboo_run_sequence` 保留为兼容名称。需要重复使用时可保存声明式热技能或计划模板。技能失败会停止后续步骤，危险步骤等待主人确认后继续。MCP 客户端可用 `bedboo_wait_task` 等待最多 30 秒，或用 `bedboo_get_task` 查看当前进度和结果。MCP 不提供 shell、任意数据包、密钥读取或斜杠命令工具。

`bedboo_get_memory`、`bedboo_write_memory` 和网页面板管理同一个 `memory.md`。追加或替换需要正确 revision 时可避免覆盖并发修改。AI 只把记忆当普通参考内容，不会根据记忆改写安全规则。`bedboo_save_skill` 接收受限 JSON 定义，`bedboo_list_skills` 显示当前技能，`bedboo_reload_skills` 重新扫描本地目录。技能发生变化时，stdio 和 HTTP SSE MCP 会发出 `notifications/tools/list_changed`。

`bedboo_get_persona` 和 `bedboo_write_persona` 可读取或替换 `persona.md`，写入时支持 revision 并发检查。人格文件只参与风格和低风险偏好，不提供额外权限，也不会取消高危操作确认。

内置 AI 支持 `action: "sequence"` 和 `action: "temporary"`，可在一次模型响应里给出最多 32 个有序技能步骤，避免每一步完成后再次调用模型。临时任务不会持久化为模板。每步仍经现有白名单、参数和危险动作确认校验。任务状态和最近结果通过 `bedboo_get_state`、`bedboo_get_activity` 与本机面板读取。执行期间主人新指令、失败、确认超时或取消都会停止后续步骤。

`bedboo_get_chat` 和 `bedboo_wait_chat` 可以读取进入机器人的游戏聊天消息，包括公开聊天和私聊。消息包含发送者、文本、频道、时间和独立递增游标。用 `bedboo_wait_chat` 长轮询等待新消息，减少频繁 MCP 请求。读取消息不会执行其中的命令，也不会赋予发言者主人权限；玩家控制仍受 `players` 设置和危险确认规则限制。外部 MCP 客户端收到消息后可根据自己的策略回复或调用受控技能。服务端不会主动把消息推送给外部模型，外部 AI 需调用等待工具。

`bedboo_ask_ai` 将自然语言任务提交给本机已配置的 AIController 模型，即使控制模式是 `script` 也会调用内置模型。它返回 `taskId`，可以通过任务查询/等待接口追踪。若模型一次返回多步计划，最多 32 步按序执行。模型未配置时会报告失败。危险动作仍由主人在游戏聊天或网页面板确认，MCP 本身不能确认。

网页总览中的“交给 AI”会把整句自然语言直接送入模型，普通“发言”只发送游戏聊天。游戏内主人也可以输入 `ai ask <自然语言>` 强制交给模型。模型返回聊天回复时会在游戏中发言，返回技能或顺序任务时会进入任务队列。脚本模式仍保持零轮询，只有明确使用 AI 入口才调用模型。

AI 控制技能与无人值守扩展路线见[岁夏 Minecraft 控制技能](skills/minecraft-bedrock-control/SKILL.md)和[MCP 自主运行规划](MCP_AUTONOMY_PLAN.md)。

HTTP MCP 只绑定 `127.0.0.1`、`::1` 或 localhost。设置 `BEDBOO_MCP_HTTP=1` 可启动 HTTP，`BEDBOO_MCP_PORT` 可指定固定端口，访问路径是 `/mcp`。设置 `BEDBOO_MCP_NO_AUTH=1` 时可以免密访问，但仍只允许 loopback。免密模式下本机任意进程都能调用 MCP 控制接口，只应在可信的单用户电脑上使用。不要把端口暴露到局域网或公网。

stdio 模式设置 `BEDBOO_MCP_STDIO=1`，由 MCP 客户端启动 `examples/ai-control.js`。详细配置、任务状态、危险确认和客户端边界见[MCP 控制说明](MCP.md)。

Gemini CLI 本地进程可以使用 stdio MCP。Gemini 网页版或手机端通常使用 HTTPS 和 OAuth，不能直接访问这台电脑的 loopback 地址。豆包等客户端只有在支持本机自定义 HTTP connector 并能访问 `http://127.0.0.1:<port>/mcp` 时，才能使用本机 HTTP MCP。是否支持取决于客户端本身，不能仅凭 MCP 服务端保证。

## 主人指令和安全确认

主人可以在游戏聊天、网页面板或 MCP 中发送控制请求。支持 `obtain`、`mine`、`build`、`goto`、`follow`、`fight`、`collect`、`deposit`、`sleep` 和 `stop`。指定箱子坐标可以使用 `deposit at x y z [item...]`，或在结构化技能参数中传入 `position: {x, y, z}`。

以下操作需要确认，并且确认在 60 秒后过期：拆除玩家建筑、使用未登记箱子、处理贵重物品、进入下界或末地、攻击玩家、斜杠命令和一次建造消耗超过 64 个方块。机器人会在游戏聊天中说明技能名与关键参数，然后等待单独的 `yes`。管理员模式由任一已配置管理员确认。任意玩家模式允许任何在线玩家确认。面板模式只接受本机网页面板确认。MCP 可以提出操作，但不能批准它。脚本层还会检查目标是否存在、方块是否安全、参数是否越界和任务是否被取消。

后台安全行为会在任务执行期间处理敌对生物、低血量、饥饿、岩浆、溺水、头部堵塞和掉落物。晚上没有床时，夜间技能会尝试回到基地，或在可行时挖三格安全空间并封顶。玩家死亡后可自动重生并尝试回收掉落物。安全行为会写入事件流，具体结果以服务器事件为准。

## 技能

技能形态是 `async (bot, args) => result`，`args.signal` 是任务取消信号。技能不发送服务器命令。

| 技能 | 参数 | 作用 |
|---|---|---|
| `obtain` | `{ item, count }` | 通过制作、熔炼、采集、挖掘或狩猎获得物品 |
| `mine` | `{ item \| block \| blocks, count }` 或 `{ all }` | 挖矿和采集矿石、石头 |
| `gather` | `{ item \| blocks, count }` | 采集木材、沙、沙砾和其他地表资源 |
| `craft` | `{ item, count }` | 使用背包或工作台合成 |
| `smelt` | `{ item, count, input?, fuel?, furnaces? }` | 使用熔炉冶炼 |
| `build` | `{ blueprint, origin?, radius?, repairMs? }` | 建造并逐方块验证蓝图 |
| `navigate` | `{ position \| spawn: true, goal?, range? }` | 寻路到坐标、出生点或目标 |
| `explore` | `{ blocks?, biomes?, maxDistance? }` | 探索直到目标方块或生物群系加载 |
| `surface` | `{}` | 从矿井安全返回地面 |
| `descend` | `{ y }` | 沿安全通道下到目标高度 |
| `escape` | `{ away? }` | 从水中、洞穴或卡住位置脱困 |
| `food` | `{ min, items?, stock?, explore?, fishing? }` | 通过狩猎、烹饪或钓鱼补充食物 |
| `hunt` | `{ mobs, item, count }` | 狩猎被动生物获取掉落物 |
| `fish` | `{ count, obtainRod? }` | 在水边钓鱼 |
| `rest` | `{ shelter? }` | 睡觉过夜或执行避夜躲藏 |
| `combat` | 无固定参数 | 与敌对生物战斗 |
| `portal` | `{ obsidian?, enter? }` | 建造并使用下界传送门 |
| `nether` | 无固定参数 | 在下界采集目标资源后返回 |
| `end` | `{ phase? }` | 执行末地流程 |

## Agent 选项和事件

`Agent.create(opts)` 支持 `host`、`port`、`username`、`bot`、`botOptions`、`safety`、`autoEat`、`keepFed`、`recoverItems`、`rest`、`shelter`、`maxEvents`、`watchdogInterval`、`log` 和自定义 `skills` 注册表。

`agent.run(skill, args, options)` 运行单个任务。`agent.runScenario` 按顺序运行多个步骤。`agent.on('event', callback)` 会收到任务开始、挖掘、制作、熔炼、放置、拾取、安全行为、死亡、事件日志和任务结束等事件。Agent 可写出包含任务、耗时、死亡、战斗和事件的 JSON 报告。

## 结构

```text
src/runner.js      Agent、任务超时、重试、死亡恢复和事件报告
src/skill.js       技能契约、取消、日志、进度和超时辅助函数
src/skills/*.js    采集、挖掘、建造、战斗、存箱、休息等技能
src/planner.js     obtain 规划器
src/knowledge.js   实时世界模型和掉落知识
src/dig.js         寻找、接近、安全挖掘和拾取掉落物
src/stations.js    工作台和熔炉
src/safety.js      战斗、逃离、进食、岩浆、溺水和掉落物安全行为
src/blueprint.js   蓝图编译和逐方块验证
src/mcp.js         MCP stdio 和 loopback HTTP 桥接
panel/             本机网页控制面板
```

## 数据和许可证

熔炼配方数据来自 [CloudburstMC/Data](https://github.com/CloudburstMC/Data)，许可证是 Apache License 2.0。其他基岩版方块、物品、生物群系、实体和声音数据来源及许可证见 [`packages/bedrock-data/NOTICE.md`](../bedrock-data/NOTICE.md)。项目整体使用 LGPL-3.0-only，完整条款见仓库根目录的 [`COPYING`](../../COPYING) 和 [`COPYING.LESSER`](../../COPYING.LESSER)。
