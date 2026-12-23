# provider-throttle

- **版本**：0.1.0
- **状态**：已弃用（源码保留备查）
- **入口**：`index.js`
- **注册 id**：`local.provider-throttle`

按 provider 做 RPM 滑动窗口限速：挂在 `ctx.session.hook("model.request")` 上，在请求发出前等待到窗口内可放行。未命中限额表的请求零开销直接放行；插件内所有错误都被吞掉，避免 hook 失败连带失败被拦截的请求。

## 配置

文件内 `CONFIG` 为默认值，可被 `opencode.jsonc` 中插件 `options` 覆盖：

```jsonc
{
    "package": "F:\\code\\opencode-plugins\\plugins\\provider-throttle",
    "options": {
        "limits": {
            "magpie/*": 30,
            "magpie/some-model": 5
        }
    }
}
```

`limits` 键支持 `providerID/modelID`（独立额度）与 `providerID/*`（该 provider 下未单独配置的模型共享额度），按特异性匹配。

诊断信息由 `REV`（文件 hash + mtime）标识，日志写入 `~/.local/share/opencode/provider-throttle.log`（受 `CONFIG.log` 控制）。

## 版本记录

| 版本 | 说明 |
| --- | --- |
| 0.1.0 | 当前版本；已弃用，不再加载 |
