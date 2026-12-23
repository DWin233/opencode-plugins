# acp-chat

- **版本**：0.1.0
- **状态**：开发中
- **入口**：`index.ts`
- **注册 id**：`local.acp-chat`
- **详细文档**：[../../docs/acp-chat.md](../../docs/acp-chat.md)

在 OpenCode 中注册 `acp_chat` 工具：每次调用启动一个 ACP agent（默认 `agy acp`），并按 OpenCode 会话复用 ACP 会话上下文。agent 表继承 oh-my-opencode-slim 的 `acpAgents`，可按 wrapper 配置默认推理档位。

## 加载

全局 `opencode.jsonc` 按 tag 安装：

```jsonc
{
    "package": "github:DWin233/opencode-plugins#acp-chat@0.1.0::path:plugins/acp-chat",
    "options": {}
}
```

也可把 `index.ts` 复制到 `.opencode/plugins/` / `~/.config/opencode/plugins/`；自动加载的副本不带插件 `options`，配置用 `ACP_CHAT_*` 环境变量。

## 版本记录

| 版本 | 说明 |
| --- | --- |
| 0.1.0 | 首个登记版本：`ctx.storage` 会话映射、严格 1:1 绑定、`thought_level` 确认、`acpAgents` 继承与 `bindings` 默认档位 |
