# bedboo MCP 控制说明

本页说明如何把 Minecraft Bedrock 机器人接到 Gemini CLI 或其他兼容 MCP 的 AI 客户端。

## 控制结构

机器人进服、状态采集、MCP 服务和脚本执行都在同一个 Node.js 进程中。MCP 客户端通过受限工具读取状态和事件、提交玩家指令、直接运行白名单技能、查询任务和取消任务。路径规划、挖掘、拾取、战斗、进食和避险由本地脚本完成。

当前运行实现仍全部使用 Node.js。MCP 的 JSON-RPC 工具、状态和任务结构是语言无关边界，后续可以让 Go 控制器实现同一接口并逐步替换决策层；本次没有加入 Go 执行器。

这种接口让支持 MCP 的客户端可以按各自的配置接入。客户端仍须支持 MCP 工具调用，并获准启动本机命令。连接到 MCP 本身不会要求 AI 持续思考，也不会在 MCP 客户端退出后继续调用模型。

## Gemini CLI 通过 stdio 启动

stdio 方式由 Gemini CLI 在本机启动示例程序。程序连接 BDS 后，以 MCP 服务形式通过标准输入和输出交换 JSON-RPC 消息。调试和机器人事件写到标准错误，避免污染 MCP 通道。

在 Windows 上，可将服务器配置加入 `%USERPROFILE%\.gemini\settings.json` 的 `mcpServers` 对象。下面的示例用仓库根目录的绝对路径，使用前把路径和服务器地址改成实际值。

```json
{
  "mcpServers": {
    "bedboo": {
      "command": "node",
      "args": [
        "C:/Users/HP/workspace/bedboo-adapt/packages/agent/examples/ai-control.js"
      ],
      "env": {
        "BEDROCK_HOST": "127.0.0.1",
        "BEDROCK_PORT": "19132",
        "BEDROCK_USERNAME": "岁夏",
        "BEDROCK_VERSION": "1.26.71.1",
        "BEDBOO_MCP_STDIO": "1",
        "BEDBOO_OWNER": "你的游戏名"
      }
    }
  }
}
```

Gemini CLI 的 MCP 配置文件位置和格式应以所用版本的官方文档为准。启动前需安装仓库依赖，并确认本机 `node` 命令可用。这里用的机器人版本号必须在当前 bedboo 数据包的支持范围内。MCP stdio 启动时，控制器默认处于脚本模式，所以不要求另设模型 API 凭据。

启动 Gemini CLI 后，在 MCP 工具列表中确认出现 `bedboo_*` 工具。可先读取状态，再提交一个低风险任务，例如前往可见坐标或收集周围掉落物。不要把 MCP 配置、API 密钥或连接凭据放进公开仓库。

## 可用的控制能力

服务器提供状态和事件读取、文本指令、受控设置更新、结构化技能调用及任务状态管理。

| 工具 | 用途 |
|---|---|
| `bedboo_get_state` | 读取位置、生命、饥饿、背包、附近玩家和当前任务摘要 |
| `bedboo_get_events` | 读取最近的控制器和脚本事件 |
| `bedboo_send_command` | 把简短文字交给控制器的命令解析器 |
| `bedboo_configure` | 运行中更新白名单内的模式、轮询周期、关键词、提示词、玩家权限或技能开关 |
| `bedboo_run_skill` | 结构化调用一个已注册技能，参数按技能规则校验 |
| `bedboo_get_task` | 按任务 ID 读取文字命令或结构化技能的接收、执行、确认等待或结束状态 |
| `bedboo_cancel_task` | 取消由 MCP 提交的运行任务或对应待确认请求 |

结构化技能调用会返回任务 ID。例如，指定坐标的存箱请求可以写成下面这样。坐标必须是已加载的箱子、陷阱箱或木桶位置。非机器人登记的箱子和贵重物品需要主人确认。

```json
{
  "skill": "deposit",
  "args": {
    "items": ["oak_log"],
    "position": { "x": 12, "y": 64, "z": -4 }
  }
}
```

游戏聊天和本机面板也能直接指定箱子，格式是 `deposit at x y z [item...]`。例如 `deposit at 12 64 -4 oak_log` 会将橡木原木存入该坐标的箱子。

任务可能在工具返回后继续运行。客户端应保留 `bedboo_run_skill` 或 `bedboo_send_command` 返回的 `taskId`，再调用 `bedboo_get_task` 查看结束结果。不可把 `accepted` 或 `pending_confirmation` 当成任务成功。文字命令会继续跟踪控制器执行结果，包括技能事件和主人确认流程。

设置工具只能更改允许字段。它不会修改主人身份、模型凭据、服务器连接或运行中的源代码。技能名单也是控制器定义的白名单。新增长期能力需修改代码并重启进程，不能让模型任意写入或加载 JavaScript。

## 危险动作和主人确认

危险动作由 AIController 和技能层判断。AI 客户端不能靠 `bedboo_send_command` 发送“好”“可以”“yes”或类似内容自行确认。确认必须来自游戏聊天中配置的主人，或本机控制面板。待确认动作在 60 秒内没有主人回复会取消。

受保护的操作包括拆除玩家建筑、未经授权从箱子取物、丢弃或赠送贵重物品、进入下界或末地、攻击玩家、执行斜杠命令，以及一次建造消耗超过一组材料。技能接到任务后仍会经过脚本层的校验和保护。

MCP 进程应只交给可信客户端使用。任何能调用 MCP 工具的本机进程都可能发起移动、采集、建造或其他已开放技能。

## Gemini 控制与持续决策

Gemini CLI 作为 MCP 客户端时，可以在会话里读取状态并按需调用工具。它的实际连续运行能力由 Gemini CLI 版本和会话设置决定。关闭客户端后，它不会继续向 MCP 发送决策。

若需要控制器自行持续决策，可在启动环境中配置受支持的 OpenAI 兼容聊天接口，然后把运行模式设为 `ai`，再把 `pollMs` 设为正整数。控制器会在新指令、任务完成或失败、受攻击等事件到来时触发决策，并按设置进行定时轮询。`pollMs` 为 `0` 时不进行定时轮询。模型接口和模型名可通过 `BEDBOO_AI_BASE_URL`、`BEDBOO_AI_MODEL` 设置，密钥可通过 `BEDBOO_AI_API_KEY` 设置。启动后也能在本机控制面板输入或替换 API 密钥，密钥只保存在该进程内存中，不会回显到状态或写入设置文件。没有模型凭据时，脚本模式仍可运行。

MCP 客户端和 AIController 自己的模型调用是两条决策路径。只配置 Gemini CLI MCP 不会自动把它变成 AIController 的定时模型后端。需要由客户端持续调用工具，或另行配置控制器支持的模型接口。

## 事件日志

示例入口会把事件以 JSON Lines 格式追加到 `./logs/events.ndjson`。相对路径以 Node 进程的工作目录为准。可用 `BEDBOO_EVENT_LOG` 指定其他路径，日志目录会自动创建。单个日志文件接近 8 MiB 后会轮转为带时间戳的归档。写入错误会记录到标准错误，不会停止 Agent。日志记录事件数据，不写入模型 API key。

## 其他兼容 MCP 的客户端

stdio 是最简单的接入方式。客户端需要能启动一个本机子进程，并将其标准输入和标准输出连接到 MCP 会话。配置项通常对应可执行命令、参数和环境变量。可执行命令使用 `node`，参数指向 `packages/agent/examples/ai-control.js`，环境变量至少包含 `BEDROCK_HOST` 和 `BEDBOO_MCP_STDIO=1`。客户端会话终止时，示例会关闭控制器并断开机器人。

也可使用 loopback HTTP。可以在启动环境中设置 `BEDBOO_MCP_HTTP=1`、`BEDBOO_MCP_TOKEN` 和 `BEDBOO_MCP_PORT`，也可以在本机控制面板点击“启动 MCP HTTP”。面板会显示本机地址和 Bearer token，供本机 MCP 客户端配置使用。服务只监听 `127.0.0.1`，请求必须带相同的 Bearer token，并使用 MCP 支持的 JSON-RPC 请求头。面板可以停止该 HTTP 传输。不要把端口映射到公网。此方式只适用于能访问该机器本机服务且支持 MCP HTTP 传输的客户端。

控制面板里的“MCP 工具”开关用于启用或暂停 MCP 控制调用，和启动或停止 HTTP 传输是两个独立设置。暂停后，已有的 stdio 或 HTTP 连接仍能读取状态和事件，但不能提交技能、文字命令或设置。MCP 客户端不能自行重新启用控制，需由主人在本机面板恢复。停止 HTTP 传输不会自动关闭 MCP 工具开关；stdio 是否可用取决于客户端是否仍维持该进程连接。

## 验证边界

stdio MCP 传输和控制工具可通过项目测试验证。真实进服和物品操作仍需连接隔离 BDS 测试服检查。Gemini CLI 是否能启动本示例取决于本机 Gemini CLI 安装和 MCP 配置。没有在该环境完成 Gemini CLI 登录和实际会话前，不应把真实 Gemini 模型调用描述为已验证。
