# inject-dotenv

- **版本**：1.0.0
- **状态**：已全局启用，暂无更新计划
- **入口**：`index.ts`
- **注册 id**：`local.inject-dotenv`

把 `.env` / `.env.<NODE_ENV>` 中的变量注入 `process.env` 与 shell 环境，避免 agent 为了取值去读 `.env` 文件。两条注入路径：

1. `process.env` —— Pty 直接读取，且不经过 hook；
2. `ctx.shell.hook("create.before")` —— 兜住每条 shell 命令。

明文解析零依赖；`.env` 含 `encrypted:` 密文或存在 `.env.keys` 时，才动态使用可选的 `@dotenvx/dotenvx`。绝不下发未解密的密文。

## 配置

| 环境变量 | 作用 |
| --- | --- |
| `OPENCODE_DOTENV_OVERRIDE` | 设为 `1` 时覆盖已存在的真实环境变量（默认不覆盖） |
| `OPENCODE_DOTENV_DISABLE_DOTENVX` | 设为 `1` 时强制只用内置明文解析 |

## 加载

全局 `opencode.jsonc`：

```jsonc
"github:DWin233/opencode-plugins#inject-dotenv@1.0.0::path:plugins/inject-dotenv"
```

也可把 `index.ts` 复制到 `~/.config/opencode/plugins/` 或项目 `.opencode/plugins/`。

## 版本记录

| 版本 | 说明 |
| --- | --- |
| 1.0.0 | 当前版本：双路径注入、dotenvx 可选、密文失败即跳过 |
