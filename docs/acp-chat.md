# acp-chat

OpenCode V2 本地插件：让 ACP agent（默认 `agy acp`）在多轮调用之间复用同一个 ACP 会话。

- 开发源码：`F:\code\opencode-plugins\plugins\acp-chat\index.ts`
- 运行版本：复制到 `~/.config/opencode/plugins/acp-chat.ts`（全局自动加载），或在 `opencode.json(c)` 的 `plugins` 数组引用插件目录（见 README「加载方式」）
- 工具名：`acp_chat`
- 会话映射：OpenCode 插件存储 `ctx.storage`（key 形如 `sessions/agy/<sha1>`）
- 零依赖：只用 `node:` 内置模块，不修改 oh-my-opencode-slim 或 agy 的任何文件

## 工具参数

`acp_chat(prompt, agent?, session_id?, fresh?, include_session_id?, model?, thought_level?, cwd?, timeout_ms?, permission_mode?)`

| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 必填 | 发给 ACP agent 的任务或问题 |
| `agent` | string | 调用方 agent 或 `agy` | ACP agent 名；省略时先取 `context.agent`（如 `agy-neon`，须在 agent 表中），否则 `agy` |
| `session_id` | string | - | 显式恢复指定 ACP 会话（与该会话创建时的 cwd 绑定） |
| `fresh` | boolean | `false` | 强制新建会话并覆盖当前 OpenCode 会话的自动映射 |
| `include_session_id` | boolean | `false` | 在回复末尾追加 `[acp_session: <id>]`，便于后续显式传回 |
| `model` | string | - | ACP 侧模型选择器，用返回的 `configOptions` 校验后 `session/set_config_option` |
| `thought_level` | string | - | ACP 推理等级选择器（config option `thought_level` / `reasoning_effort`），设置后回读确认 |
| `cwd` | string | agent 配置或 Location 目录 | 工作目录覆盖 |
| `timeout_ms` | number | agent 配置或 `0` | 单次调用超时；`0` 表示不限时 |
| `permission_mode` | `ask \| allow \| reject` | `ask` | 如何应答 ACP agent 内部的工具权限请求 |

## Agent 与默认档位

- `agent` 解析顺序：`input.agent` → `context.agent`（若存在于 agent 表）→ `agy`。
- agent 表来源（后者覆盖前者）：默认 `agy` → oh-my-opencode-slim 全局 `acpAgents` → 项目 `.opencode/oh-my-opencode-slim.json(c)` → 插件 `options.agents` / `ACP_CHAT_AGENTS`。`command`、`args`、`cwd`、`env`、`permissionMode`、`timeoutMs` 都从条目继承。
- 推理等级默认值：`bindings[agent].thoughtLevel` → `options.thoughtLevel` / `ACP_CHAT_THOUGHT_LEVEL`；只在新会话应用，续聊保留 ACP 持久值。
- 显式传入的 `thought_level` 永远优先于 binding 与全局默认。

## 会话复用语义

- 严格 1:1 绑定：映射键为 `(agent, OpenCode sessionID)`，一个 OpenCode 会话同一时刻只对应一个 ACP 会话。
- `cwd` 只在首次建会话时固化进映射；续聊一律复用已存的 `cwd`。显式传入不同 `cwd` 会报错，而不是静默分裂会话（会话目录被移动时也安全）。
- 传入 `session_id` 时显式恢复；`fresh: true` 时不读取映射（可用新的 `cwd` 重开），成功后写回新会话 id。两者互斥。
- 严格绑定（默认开启，`ACP_CHAT_STRICT_BINDING=0` 关闭）下，`session_id` 若已归属另一个 OpenCode 会话会直接报错。
- 恢复顺序：
  1. `session/resume`（ACP 新协议，不回放历史）；
  2. 否则 `session/load`（会回放历史，插件在回放期间丢弃 `session/update`，响应后清空已收集内容）；
  3. 两者都不支持则明确报错。
- 自动映射指向的会话已不存在时回退新建，并在正文追加提示行；显式传入的 `session_id` 不存在时直接报错，不静默换会话。
- 工具只返回本轮新回复，历史保留在 ACP 会话内部。
- 同一 OpenCode 会话的调用在进程内串行；不同 OpenCode 会话之间由严格绑定隔离。
- 恢复时省略 `model` / `thought_level` 会沿用该 ACP 会话上次持久化的值，而不是强制回到默认值。
- 推理等级默认值（`ACP_CHAT_THOUGHT_LEVEL` / options.thoughtLevel）只在新会话应用，并按 `xhigh → high → medium → low` 向下匹配；不命中或 agent 没有该选项时报错。续聊保留会话持久值（含手动 CLI 修改）。
- 已存在的会话不允许切换模型：传入的 `model` 与当前会话不一致时报错，需用 `fresh: true` 新建。
- 会话创建/恢复成功后立即写入映射，之后才发送 prompt：本轮超时或中断不会丢失会话 id。

## 会话映射存储

不再自建状态文件。映射写入 OpenCode 插件 API 提供的 `ctx.storage`（durable JSON KV，按插件作用域），每个 OpenCode 会话一个 key：

- key：`sessions/<agent>/<sha1(OpenCode sessionID)>`
- value：

```json
{
  "agent": "agy",
  "cwd": "F:\\code\\opencode-plugins",
  "sessionID": "ses_abc123",
  "acpSessionId": "0a24d2a6-8935-41a4-a924-90a7063b583d",
  "updatedAt": "2026-12-23T02:10:00.000Z"
}
```

| 字段 | 说明 |
| --- | --- |
| `agent` | ACP agent 名（对应插件配置的键，如 `agy`） |
| `cwd` | 首次创建该 ACP 会话时的工作目录；后续续聊复用它 |
| `sessionID` | 调用方 OpenCode 会话 id |
| `acpSessionId` | 外部 ACP agent 返回的会话 id |
| `updatedAt` | 最近一次写入时间（ISO 8601） |

规则：

- 每次只 `set` 自己的 key，不会像整文件覆盖那样丢失并发写入的其它会话。
- 同一 OpenCode 会话的 `acp_chat` 调用在进程内串行，并在锁内查询映射。
- 主机不提供 `ctx.storage` 时退化为进程内 `Map`（仅本进程有效，重启丢失）。
- 不保存任何密钥或对话内容，只保存 id 与路径。
- 删除映射只会丢失自动续用能力；显式传 `session_id` 仍可恢复。
- ACP 会话本体由外部 agent 自己持久化（agy 存在其应用数据目录），映射只记录 id。

## 配置

环境变量：

| 变量 | 作用 |
| --- | --- |
| `ACP_CHAT_TOOL_NAME` | 覆盖工具名（默认 `acp_chat`） |
| `ACP_CHAT_AGENTS` | JSON 对象，覆盖/扩展 agent 命令表，例如 `{"agy":{"command":"agy","args":["acp"]}}` |
| `ACP_CHAT_PERMISSION_MODE` | 默认 `ask \| allow \| reject` |
| `ACP_CHAT_STRICT_BINDING` | 设为 `0` 关闭严格 1:1 归属校验（默认开启） |
| `ACP_CHAT_THOUGHT_LEVEL` | 新会话的默认推理等级（续聊不覆盖） |
| `ACP_CHAT_BINDINGS` | JSON：按 agent 的默认档位，例如 `{"agy-neon":{"thoughtLevel":"high"}}` |
| `ACP_CHAT_OMO_CONFIG` | 覆盖 oh-my-opencode-slim 配置文件路径（设置后只读该文件） |

也可以通过 `opencode.json(c)` 的插件对象形式传 `options`：`{ "name", "agents", "permissionMode", "strictBinding", "thoughtLevel", "bindings" }`。注意：复制到全局插件目录的部署副本是自动加载，没有 options 通道，只能用环境变量。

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
- 改为 `ctx.storage` 映射后：假 storage 冒烟测试通过（首次 miss → 新建并写入；第二次 hit → 恢复同一 session 并答出 `LYCHEE`）；`include_session_id` 后缀格式正确。
- 通过 `@agy-helium` wrapper 调用：工具可用；第一轮暗号 `KIWI`，第二轮未传 `session_id` 即正确答出 `KIWI`，wrapper 场景下自动 resume 生效。
- 默认工具选择：`@agy-helium` 未点名工具时，两轮都选了 `acp_chat`，暗号 `PLUM` 复现。
- 撤掉 wrapper 的 `acp_run` allow 后：`@agy-helium` 两轮仍均调用 `acp_chat`，暗号 `FIG` 复现，无权限拒绝。
- 双工具隔离：`acp_run` 轮未答出 `MANGO`（符合预期，两个工具不共享会话）；`acp_chat` 轮当时因状态文件并发覆盖未答出，现已改用 `ctx.storage` 按会话 key 写入，并由自动化测试覆盖。
- `bun test`：17 个用例全部通过（mock ACP server 覆盖 resume、load 回放丢弃、超时后映射保留、thought_level 显式/默认/降级/失败、模型切换后推理等级校验、续聊保留等级、resume 时拒绝换模型、严格绑定、cwd 固化、`fresh` 换 cwd 与互斥、缺失 sessionID、并发串行、oh-my-opencode-slim JSONC 继承、caller agent 解析与 binding 默认档位）。
- 并发压测：5 个 `agy acp` 进程同时执行 `session/new` + `session/resume`，全部成功。
- 真机 `thought_level`：非法值被拒（`ACP thought level config option does not support 'bogus-level'`），`xhigh` 成功返回 `XH`。
- 热重载注意：修改插件后若工具 schema 未刷新，`POST /api/location/reload` 不一定打破 ESM 模块缓存；本次通过重命名入口文件（`acp-chat.ts` → `acp-chat-plugin.ts`）强制新模块 URL 后生效。

## 已知问题

- 回退到进程内 `Map` 时（主机无 `ctx.storage`），重启后自动映射丢失。
- 严格绑定的归属校验依赖 `ctx.storage.scan`；旧主机没有 `scan` 时跳过该校验。
