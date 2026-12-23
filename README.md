# opencode-plugins

个人 OpenCode V2 单文件插件集合。每个插件保持单文件实现，源码统一放在 `src/`，由各项目的加载目录通过 junction 引用，避免多份副本。

## 目录结构

```text
opencode-plugins/
├─ package.json        # 包元数据、exports、脚本
├─ tsconfig.json       # 仅类型检查（noEmit）
├─ src/                # 插件唯一源码副本
├─ docs/               # 各插件详细文档
├─ tests/              # 测试
└─ .opencode/plugins/  # → src 的 junction（本项目自托管加载）
```

## 插件清单

| 插件 | 文件 | 作用 | 文档 |
| --- | --- | --- | --- |
| `acp-chat` | `src/acp-chat.ts` | 注册 `acp_chat` 工具，按 OpenCode 会话复用 ACP 会话上下文 | [docs/acp-chat.md](docs/acp-chat.md) |
| `inject-dotenv` | `src/inject-dotenv.ts` | 把 `.env` / `.env.<NODE_ENV>` 注入 `process.env` 与 shell 环境 | 源码头部注释 |
| `provider-throttle` | `src/provider-throttle.js` | 按 provider 的 RPM 滑动窗口限速模型请求 | 源码头部注释 |

## 加载方式

OpenCode 只自动加载 `<project>/.opencode/plugins/` 下的插件：

- 本仓库的 `src/` 是唯一副本；
- `F:\opencode-chat\.opencode\plugins` 与本项目的 `.opencode\plugins` 都是指向 `src` 的 Windows junction；
- 其他项目需要时同样建 junction，或在 `opencode.json(c)` 的 `plugins` 数组中显式引用。

## 开发

```powershell
bun install
bun run typecheck
bun test
```

## 已知问题

- `acp-chat` 的状态文件是整文件读改写：多个 `acp_chat` 调用并发时可能互相覆盖会话映射（2026-12-23 的双工具隔离测试暴露）。修复方向：状态读改写加全局互斥，并在会话锁内重新查询映射。
- 会话映射只在单进程内串行；多个 OpenCode server 进程并发写同一状态文件时没有跨进程文件锁。

## 迁移记录

2026-12-23 从 `F:\opencode-chat\.opencode\plugins\` 迁入（三个单文件插件），原加载目录改为指向本仓库 `src/` 的 junction。
