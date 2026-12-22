# bedboo

[![CI](https://github.com/LiteLDev/bedboo/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/LiteLDev/bedboo/actions/workflows/ci.yml)
[![文档](https://img.shields.io/badge/docs-levimc.org%2Fbedboo-blue.svg?style=flat-square)](https://levimc.org/bedboo/)
[![许可证 LGPL-3.0-only](https://img.shields.io/badge/license-LGPL--3.0--only-blue.svg?style=flat-square)](COPYING.LESSER)

bedboo 是一个面向 Minecraft 基岩版专用服务器的机器人库。它提供与 mineflayer 接近的 API、事件和插件接口，让原本面向 Java 版的部分机器人逻辑可以在基岩版 BDS 上运行。

## 当前支持范围

`packages/bedboo` 当前依赖 bedrock-protocol 3.62.0、minecraft-data 3.120.0 和 mineflayer 4.39.0。`packages/bedrock-data` 已包含 1.26.70 数据目录。1.26.70 和 1.26.71.1 使用同一个协议族，协议号是 2259。`createBot({ version })` 可以接收协议族或具体 BDS build，机器人内部的 `bot.version` 使用协议族名称。

| 协议族 | 协议号 | 支持的 BDS build |
|---|---:|---|
| `1.26.40` | 2168 | `1.26.42.1`、`1.26.43.1`、`1.26.44.3` |
| `1.26.45` | 2169 | `1.26.45.1` |
| `1.26.51` | 2193 | `1.26.50.5`、`1.26.51.1`、`1.26.52.3` |
| `1.26.60` | 2225 | `1.26.60.6`、`1.26.61.1`、`1.26.62.1`、`1.26.63.1` |
| `1.26.70` | 2259 | `1.26.70.3`、`1.26.71.1` |

1.26.71.1 的写法示例是 `version: '1.26.71.1'`。新方块和物品由 1.26.70 的数据表提供。协议包定义由 bedrock-protocol 3.62.0 提供。当前适配没有声称所有未来 build 都兼容，具体 build 必须出现在版本表中。

## 传输和登录

- 默认使用 RakNet。
- 设置 `transport: 'nethernet'` 使用 NetherNet。
- 设置 `transport: 'bedd'` 连接 Be.D.D. 提供的真实客户端传输。
- `auth: 'offline'` 用于离线 BDS，`auth: 'microsoft'` 用于 Xbox Live 登录的服务器。

下面的示例连接本机离线服务器并使用 NetherNet。`version` 可以写协议族，也可以写 BDS build。

```js
const bedboo = require('bedboo')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')

const bot = bedboo.createBot({
  host: '127.0.0.1',
  port: 19132,
  username: '岁夏',
  auth: 'offline',
  version: '1.26.71.1',
  transport: 'nethernet',
  nethernet: { signalling: 'http' }
})

bot.loadPlugin(pathfinder)

bot.on('chat', async (username, message) => {
  if (username === bot.username || message !== 'come') return
  const target = bot.players[username]?.entity
  if (!target) return bot.chat('我看不到你')
  const { x, y, z } = target.position
  bot.pathfinder.setMovements(new Movements(bot))
  try {
    await bot.pathfinder.goto(new goals.GoalNear(x, y, z, 1))
    bot.chat('我到了')
  } catch (error) {
    bot.chat(`我走不过去：${error.message}`)
  }
})
```

可运行示例位于 [`packages/bedboo/examples/readme_quickstart.js`](packages/bedboo/examples/readme_quickstart.js)。服务器连接要求和 BDS 设置请参考[连接指南](https://levimc.org/bedboo/guide/connecting)。

## 安装

bedboo 当前没有发布到 npm。仓库内有需要通过 pnpm patch 应用的依赖修复，因此应从 monorepo 使用。Node.js 需要满足仓库要求，当前为 24 或更高版本。

```sh
git clone https://github.com/LiteLDev/bedboo
cd bedboo
corepack enable
pnpm install
```

然后把机器人作为 workspace package 加入项目。更多示例请看[第一个 bedboo 机器人](https://levimc.org/tutorials/automate/first-bedboo-bot/)教程。

## 仓库包

| 包 | 说明 |
|---|---|
| [`packages/bedboo`](packages/bedboo) | 基岩版机器人库 |
| [`packages/bedrock-data`](packages/bedrock-data) | 每个协议族一份的基岩版方块、物品、生物群系和实体数据 |
| [`packages/agent`](packages/agent) | 基于 bedboo 的脚本生存 Agent、AI 控制器、本机控制面板和 MCP 桥接 |

## AI 控制和网页面板

`@bedboo/agent` 将决策和执行分开。脚本技能负责寻路、采集、挖掘、建造、战斗、拾取、存箱、进食、夜间避险和死亡恢复。AIController 读取状态快照后选择白名单技能，参数经过校验后才会执行。

AI 记忆写在 `%USERPROFILE%\.bedboo\memory.md`，可用 `BEDBOO_MEMORY_FILE` 改位置。主人明确说“记住……”时，AI 可以保存事实或偏好，控制面板和 MCP 也能读取或编辑。记忆不会覆盖系统规则，写入会做大小限制、版本冲突检查和修改前备份。

AI 人格保存在 `%USERPROFILE%\.bedboo\persona.md`，可用 `BEDBOO_PERSONA_FILE` 改位置。人格文件用于设定说话方式、称呼和低风险偏好，不能改变安全规则或操作权限。控制面板和 MCP 都能查看、编辑，保存后下一轮决策生效。

高危操作会先在游戏聊天说明具体技能与参数，再按设置等待管理员、任意玩家或网页面板确认。默认使用管理员确认，管理员可在网页设置页配置多个名字。离线登录不能验证用户名真实性，服务器玩家可能冒用管理员名字；不信任其他玩家时请设置为“仅网页面板确认”。MCP 可以提出高危操作，但不能代为批准。

主人明确要求“新建技能”时，内置 AI 可生成受限的声明式组合技能并立即热加载。它只能组合现有内置技能，不能自行写入或执行任意代码。技能保存到运行目录的 `skills/` 文件夹后，AI 和 MCP 都可以调用。MCP 或网页端也能保存同样的技能定义。可信本机 `.cjs` 插件也能热加载，但拥有 Node.js 进程权限，不能把 AI 生成的任意代码当作安全插件。新写底层行为或改执行器仍需改代码、测试和重启。

AI 可以一次输出最多 32 步的一次性临时任务，例如先跟随玩家、移动到指定坐标、捡物后存箱。临时任务执行后不会自动保存成技能。MCP 客户端还可以提交自然语言任务、查询任务和事件，或自行持续读取状态并下发下一项操作。

默认脚本模式不调用模型。混合模式优先处理固定指令和关键词，无法匹配的主人指令再交给模型。AI 模式可以处理自然语言，也可以按 `pollMs` 进行定时决策。模式、轮询间隔、提示词、关键词、技能开关和玩家权限可以在机器人保持连接时从网页面板热更新。面板不会重载或执行任意源代码。

网页面板只绑定本机回环地址。普通用户请看[网页面板操作手册](packages/agent/panel/README.md)。MCP 的工具、任务状态和客户端限制请看[MCP 控制说明](packages/agent/MCP.md)。

Windows PowerShell 如果提示 `pnpm` 无法识别，可以改用 Corepack：

```powershell
corepack pnpm --filter @bedboo/agent start:control
```

兼容 `SKILL.md` 的 AI 可加载[岁夏 Minecraft 控制技能](packages/agent/skills/minecraft-bedrock-control/SKILL.md)。MCP 无人值守与自定义技能的现状和设计路线见[MCP 自主运行规划](packages/agent/MCP_AUTONOMY_PLAN.md)。

## 许可证和致谢

bedboo 使用 LGPL-3.0-only，完整条款见 [`COPYING`](COPYING) 和 [`COPYING.LESSER`](COPYING.LESSER)。改编或携带的数据继续保留原项目许可证和 NOTICE 文件。

项目使用了 mineflayer、bedrock-protocol、node-nethernet、minecraft-data、Prismarine 组件、CloudburstMC/Data、pmmp/BedrockData 和 Sandertv/gophertunnel。详细来源、版本和许可证见 [`packages/bedrock-data/NOTICE.md`](packages/bedrock-data/NOTICE.md)。

Minecraft 是 Mojang Synergies AB 的商标。bedboo 与 Mojang 或 Microsoft 没有关联。

## 贡献

问题和缺陷请提交到 [GitHub Issues](https://github.com/LiteLDev/bedboo/issues)。提交代码前请阅读 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
