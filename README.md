# opencode-plugins

个人 OpenCode V2 单文件插件集合。每个插件保持单文件实现，放在 `plugins/<name>/index.*`，由全局 `opencode.jsonc` 的 `plugins` 数组显式加载，避免多份副本。

## 目录结构

```text
opencode-plugins/
├─ package.json        # 包元数据、exports、脚本
├─ tsconfig.json       # 仅类型检查（noEmit）
├─ plugins/            # 插件目录包（每个目录一个入口文件）
│  ├─ acp-chat/index.ts
│  ├─ inject-dotenv/index.ts
│  └─ provider-throttle/index.js
├─ docs/               # 各插件详细文档
└─ tests/              # 测试
```

## 插件清单

| 插件 | 版本 | 文件 | 状态 | 作用 | 文档 |
| --- | --- | --- | --- | --- | --- |
| `acp-chat` | 0.1.0 | `plugins/acp-chat/index.ts` | 开发中 | 注册 `acp_chat` 工具，按 OpenCode 会话复用 ACP 会话上下文 | [插件 README](plugins/acp-chat/README.md) · [详细文档](docs/acp-chat.md) |
| `inject-dotenv` | 1.0.0 | `plugins/inject-dotenv/index.ts` | 已全局启用，暂无更新计划 | 把 `.env` / `.env.<NODE_ENV>` 注入 `process.env` 与 shell 环境 | [插件 README](plugins/inject-dotenv/README.md) |
| `provider-throttle` | 0.1.0 | `plugins/provider-throttle/index.js` | 已弃用（源码保留备查） | 按 provider 的 RPM 滑动窗口限速模型请求 | [插件 README](plugins/provider-throttle/README.md) |

## 关联仓库

| 项目 | 版本 | 位置 | 说明 |
| --- | --- | --- | --- |
| `opencode-magpie-models` | 0.2.0 | `plugins/opencode-magpie-models`（git submodule） | 独立的插件项目，通过 submodule 关联为集合成员：`https://github.com/DWin233/opencode-magpie-models`。运行时仍由全局配置以 `github:...#v0.2.0` 加载；若要用本地改动，需先推送再更新 submodule。 |

克隆本仓库时用：

```powershell
git clone --recurse-submodules <repo>
# 或
git submodule update --init --recursive
```

## 加载方式

运行时加载的是**复制副本**，不是本仓库源码：`bun run deploy` 会把

- `plugins/acp-chat/index.ts` → `~/.config/opencode/plugins/acp-chat.ts`
- `plugins/inject-dotenv/index.ts` → `~/.config/opencode/plugins/inject-dotenv.ts`

复制到 OpenCode 全局插件目录（该目录自动加载）。这样开发环境的改动不会扰乱已部署版本，需要生效时重新执行 `bun run deploy`。

- `provider-throttle` 已弃用，不部署。
- 全局副本没有插件 `options`，`acp-chat` 的配置改用 `ACP_CHAT_*` 环境变量。

## 开发

```powershell
bun install
bun run typecheck
bun test
```

注意：修改插件代码后若宿主里的工具 schema 未刷新，`POST /api/location/reload` 不一定打破 ESM 模块缓存；可重命名入口文件或重启服务。

## 已知问题

- `acp-chat` 的会话映射使用 `ctx.storage`（每个 OpenCode 会话一个 key，严格 1:1）；主机不提供 `ctx.storage` 时退化为进程内 Map，重启即丢失。
- 严格绑定的归属校验依赖 `ctx.storage.scan`；旧主机没有 `scan` 时跳过。

## 迁移记录

2026-12-23 从 `F:\opencode-chat\.opencode\plugins\` 迁入（三个单文件插件），原加载目录改为指向本仓库 `src/` 的 junction。

2026-12-23 本地加载点调整：`.opencode/plugins` 由整目录 junction → `src` 改为真实目录 + 仅 `acp-chat-plugin.ts` 单文件符号链接；`provider-throttle` 弃用（源码保留）、`inject-dotenv` 改为仅全局加载。`F:\opencode-chat\.opencode\plugins` 仍为整目录 junction（同日收口，见下条）。

2026-12-23 `F:\opencode-chat` 加载方式收口：保留整目录 junction → `src/`，新建 `F:\opencode-chat\opencode.jsonc`，以 Control 条目 `-local.inject-dotenv`、`-local.provider-throttle` 禁用两者，仅保留 `local.acp-chat`（全局 wrapper agent 依赖）。已实证：注册 ID 取源码声明的 `id` 字段原样（`opencode plugin list` 为准，junction 加载不解析目标路径、不改写 ID）；禁用后全局副本 `user.inject-dotenv` 因 ID 不同不受影响，`plugin list` 确认两个禁用项不再出现。

2026-12-23 目录包重构：`src/<plugin>.ts` → `plugins/<name>/index.*`（显式 `plugins` 数组只接受目录条目）；加载统一到全局 `~/.config/opencode/opencode.jsonc`，项目内 junction/符号链接与 Control 条目不再需要。

2026-12-23 部署方式改为复制副本：`bun run deploy`（`scripts/deploy-global.ps1`）把 `acp-chat`、`inject-dotenv` 复制到 `~/.config/opencode/plugins/` 全局自动加载，不再从仓库路径直接加载，开发改动与已部署版本隔离。
