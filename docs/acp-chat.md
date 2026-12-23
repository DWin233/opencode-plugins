# acp-chat

OpenCode V2 本地插件：让 ACP agent（默认 `agy acp`）在多轮调用之间复用同一个 ACP 会话。

- 插件文件：`F:\code\opencode-plugins\src\acp-chat.ts`（经各项目 `.opencode/plugins` junction 自动加载）
- 工具名：`acp_chat`
- 状态文件：`~/.local/share/opencode/acp-chat-sessions.json`
- 零依赖：只用 `node:` 内置模块，不修改 oh-my-opencode-slim 或 agy 的任何文件

## 工具参数

`acp_chat(prompt, agent?, session_id?, fresh?, model?, cwd?, timeout_ms?, permission_mode?)`

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 必填 | 发给 ACP agent 的任务或问题 |
| `agent` | string | `agy` | 插件内配置的 ACP agent 名 |
| `session_id` | string | - | 显式恢复指定 ACP 会话（与该会话创建时的 cwd 绑定） |
| `fresh` | boolean | `false` | 强制新建会话并覆盖当前 OpenCode 会话的自动映射 |
| `model` | string | - | ACP 侧模型选择器，用返回的 `configOptions` 校验后 `session/set_config_option` |
| `cwd` | string | agent 配置或 Location 目录 | 工作目录覆盖 |
| `timeout_ms` | number | agent 配置或 `0` | 单次调用超时；`0` 表示不限时 |
| `permission_mode` | `ask \| allow \| reject` | `ask` | 如何应答 ACP agent 内部的工具权限请求 |

## 会话复用语义

- 自动映射键：`(agent, cwd, OpenCode sessionID)`。同一 OpenCode 会话里的后续调用会自动续用上次的 ACP 会话。
- 传入 `session_id` 时直接恢复该会话；`fresh: true` 时不读取映射，成功后写回新会话 id。
- 恢复顺序：
  1. `session/resume`（ACP 新协议，不回放历史）；
  2. 否则 `session/load`（会回放历史，插件在回放期间丢弃 `session/update`，响应后清空已收集内容）；
  3. 两者都不支持则明确报错。
- 自动映射指向的会话已不存在时回退新建；显式传入的 `session_id` 不存在时直接报错，不静默换会话。
- 工具只返回本轮新回复，历史保留在 ACP 会话内部。
- 同一 ACP 会话的并发调用在进程内串行；不同 OpenCode 会话并发恢复同一 ACP 会话不跨进程加锁。
- 恢复时省略 `model` 会沿用该 ACP 会话上次持久化的模型，而不是强制回到默认模型。

## 状态文件

默认路径：`~/.local/share/opencode/acp-chat-sessions.json`（Windows 下即 `C:\Users\<user>\.local\share\opencode\...`）；环境变量 `ACP_CHAT_STATE` 可覆盖为任意路径。

格式：

```json
{
  "entries": [
    {
      "agent": "agy",
      "cwd": "F:\\opencode-chat",
      "sessionID": "ses_abc123",
      "acpSessionId": "0a24d2a6-8935-41a4-a924-90a7063b583d",
      "updatedAt": "2026-12-23T02:10:00.000Z"
    }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `agent` | ACP agent 名（对应插件配置的键，如 `agy`） |
| `cwd` | 创建/恢复该 ACP 会话时的工作目录 |
| `sessionID` | 调用方 OpenCode 会话 id |
| `acpSessionId` | 外部 ACP agent 返回的会话 id |
| `updatedAt` | 最近一次写入时间（ISO 8601） |

规则：

- 同一 `(agent, cwd, sessionID)` 只保留一条，后写覆盖先写。
- 最多 500 条，超出后从最旧的条目开始丢弃。
- 原子写入：先写同目录临时文件再 `rename`；写入失败只影响映射，不影响本次 ACP 调用。
- 不保存任何密钥或对话内容，只保存 id 与路径。
- 删除该文件只会丢失自动续用能力；显式传 `session_id` 仍可恢复。
- ACP 会话本体由外部 agent 自己持久化（agy 存在其应用数据目录），本文件只是映射。

## 配置

环境变量：

| 变量 | 作用 |
| --- | --- |
| `ACP_CHAT_TOOL_NAME` | 覆盖工具名（默认 `acp_chat`） |
| `ACP_CHAT_AGENTS` | JSON 对象，覆盖/扩展 agent 命令表，例如 `{"agy":{"command":"agy","args":["acp"]}}` |
| `ACP_CHAT_PERMISSION_MODE` | 默认 `ask \| allow \| reject` |
| `ACP_CHAT_STATE` | 状态文件路径 |

也可以通过 `opencode.json(c)` 的插件对象形式传 `options`：`{ "name", "agents", "permissionMode" }`。

## 权限

工具内部通过 `ctx.permission.assert` 申请两类资源：

- 启动外部进程：`<command> <args>`（如 `agy acp`）；
- ACP 内部工具请求（仅 `permission_mode: "ask"`）：`acp:<agent>:<title>`。

wrapper agent 的配置示例（`~/.config/opencode/opencode.jsonc`）：

```json
{
    "action": "acp_chat",
    "resource": "*",
    "effect": "allow"
}
```

## 验证记录

2026-12-23：

- 连续两次调用：第二次自动恢复同一 session（`0a24d2a6-…`），并答出第一轮暗号 `MANGO`。
- 显式传入不存在的 `session_id`：返回 `Failed to read session …`，未静默新建。
- `timeout_ms: 1`：正确中断，无残留 `agy` 进程。
- `bun build` 语法校验通过。
- 通过 `@agy-helium` wrapper 调用：工具可用；第一轮暗号 `KIWI`，第二轮未传 `session_id` 即正确答出 `KIWI`，wrapper 场景下自动 resume 生效。
- 默认工具选择：`@agy-helium` 未点名工具时，两轮都选了 `acp_chat`，暗号 `PLUM` 复现。
- 双工具隔离：`acp_run` 轮未答出 `MANGO`（符合预期，两个工具不共享会话）；`acp_chat` 轮也未答出，归因于状态文件并发覆盖（见已知问题），待修复后重测。

## 已知问题

- 状态文件为整文件读改写：多个 `acp_chat` 调用并发时可能互相覆盖会话映射。修复方向：状态读改写加全局互斥，并在会话锁内重新查询映射。
- 映射写入仅保证单进程内串行；多个 OpenCode server 进程并发写同一状态文件时没有跨进程文件锁。
