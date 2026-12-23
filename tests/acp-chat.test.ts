// acp-chat 插件测试：用 mock ACP server 验证会话复用、回放丢弃、超时映射保留、
// 推理等级确认、严格绑定、cwd 固化与并发串行。
import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "../plugins/acp-chat/index.ts"

const MOCK_AGENT = path.join(import.meta.dir, "fixtures", "mock-acp-agent.mjs")

function memoryStorage() {
    const data = new Map<string, any>()
    return {
        data,
        async get(key: string) {
            return data.get(key)
        },
        async set(key: string, value: any) {
            data.set(key, value)
        },
        async scan(options: { prefix: string; after?: string; limit?: number }) {
            const limit = options.limit ?? 100
            const all = [...data.entries()]
                .filter(([key]) => key.startsWith(options.prefix))
                .filter(([key]) => !options.after || key > options.after)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            const page = all.slice(0, limit)
            return {
                entries: page.map(([key, value]) => ({ key, value })),
                next: all.length > limit ? page[page.length - 1][0] : undefined,
            }
        },
    }
}

async function createHarness(env: Record<string, string> = {}, options: Record<string, any> = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-chat-test-"))
    const logPath = path.join(dir, "calls.log")
    const storage = memoryStorage()
    const tools: any[] = []
    const events: any[] = []
    const ctx = {
        location: { directory: dir },
        options: {
            agents: {
                mock: {
                    command: process.execPath,
                    args: [MOCK_AGENT],
                    env: {
                        MOCK_STATE: path.join(dir, "mock-state.json"),
                        MOCK_LOG: logPath,
                        ...env,
                    },
                },
            },
            ...options,
        },
        storage,
        permission: { assert: async () => {} },
        tool: {
            transform: async (callback: any) =>
                callback({
                    add: (definition: any) => tools.push(definition),
                    namespace: () => {},
                    update: () => {},
                    remove: () => {},
                }),
        },
    }
    await plugin.setup(ctx)
    const context = (sessionID = "ses_test_1", agent = "test-agent") => ({
        sessionID,
        agent,
        messageID: "msg_1",
        id: "call_1",
        signal: new AbortController().signal,
        progress: (payload: any) => events.push(payload),
    })
    const calls = () =>
        fs.existsSync(logPath)
            ? fs
                  .readFileSync(logPath, "utf8")
                  .trim()
                  .split("\n")
                  .filter(Boolean)
                  .map((line) => JSON.parse(line))
            : []
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true })
    return { dir, tool: tools[0], storage, context, calls, events, cleanup }
}

test("reuses the ACP session across calls", async () => {
    const harness = await createHarness()
    try {
        const context = harness.context()
        const first = await harness.tool.execute(
            { agent: "mock", prompt: "Remember the secret word: MANGO. Reply OK" },
            context,
        )
        expect(first.content).toBe("OK")
        const second = await harness.tool.execute(
            { agent: "mock", prompt: "What was the secret word?" },
            context,
        )
        expect(second.content).toBe("MANGO")
        const methods = harness.calls().map((call) => call.method)
        expect(methods.filter((method) => method === "session/new").length).toBe(1)
        expect(methods.filter((method) => method === "session/resume").length).toBe(1)
    } finally {
        harness.cleanup()
    }
})

test("discards history replayed by session/load", async () => {
    const harness = await createHarness({ MOCK_CAPABILITIES: "load" })
    try {
        const context = harness.context()
        const first = await harness.tool.execute(
            { agent: "mock", prompt: "Remember the secret word: KIWI. Reply OK" },
            context,
        )
        expect(first.content).toBe("OK")
        const second = await harness.tool.execute(
            { agent: "mock", prompt: "What was the secret word?" },
            context,
        )
        // load 会回放上一轮的 agent 回复 "OK"；没有丢弃逻辑时这里会是 "OKKIWI"
        expect(second.content).toBe("KIWI")
        expect(harness.calls().some((call) => call.method === "session/load")).toBe(true)
    } finally {
        harness.cleanup()
    }
})

test("keeps the session mapping when the prompt times out", async () => {
    const harness = await createHarness({ MOCK_PROMPT_DELAY_MS: "5000" })
    try {
        await expect(
            harness.tool.execute(
                { agent: "mock", prompt: "hello", timeout_ms: 100 },
                harness.context(),
            ),
        ).rejects.toThrow(/timed out/)
        const entries = [...harness.storage.data.values()]
        expect(entries.length).toBe(1)
        expect(entries[0].acpSessionId).toBeTruthy()
    } finally {
        harness.cleanup()
    }
})

test("sets and confirms the thought level", async () => {
    const harness = await createHarness()
    try {
        await harness.tool.execute(
            { agent: "mock", prompt: "hello", thought_level: "xhigh" },
            harness.context(),
        )
        const set = harness
            .calls()
            .find(
                (call) =>
                    call.method === "session/set_config_option" &&
                    call.params.configId === "thought_level",
            )
        expect(set?.params.value).toBe("xhigh")
        expect(harness.events.some((event) => event.thoughtLevel === "xhigh")).toBe(true)
    } finally {
        harness.cleanup()
    }
})

test("rejects an unconfirmed thought level", async () => {
    const harness = await createHarness({ MOCK_BAD_THOUGHT_CONFIRM: "1" })
    try {
        await expect(
            harness.tool.execute(
                { agent: "mock", prompt: "hello", thought_level: "xhigh" },
                harness.context(),
            ),
        ).rejects.toThrow(/not confirmed/)
    } finally {
        harness.cleanup()
    }
})

test("rejects a session owned by another OpenCode session", async () => {
    const harness = await createHarness()
    try {
        await harness.storage.set(`sessions/mock/${"x".repeat(40)}`, {
            agent: "mock",
            cwd: harness.dir,
            sessionID: "ses_other",
            acpSessionId: "owned-session",
            updatedAt: new Date().toISOString(),
        })
        await expect(
            harness.tool.execute(
                { agent: "mock", prompt: "hi", session_id: "owned-session" },
                harness.context("ses_test_1"),
            ),
        ).rejects.toThrow(/already bound/)
    } finally {
        harness.cleanup()
    }
})

test("reuses the stored cwd and rejects a conflicting explicit cwd", async () => {
    const harness = await createHarness()
    try {
        const dirA = path.join(harness.dir, "a")
        const dirB = path.join(harness.dir, "b")
        fs.mkdirSync(dirA)
        fs.mkdirSync(dirB)
        const context = harness.context()
        await harness.tool.execute({ agent: "mock", prompt: "hello", cwd: dirA }, context)
        await harness.tool.execute({ agent: "mock", prompt: "again" }, context)
        const resume = harness.calls().filter((call) => call.method === "session/resume").pop()
        expect(resume?.params.cwd).toBe(dirA)
        await expect(
            harness.tool.execute({ agent: "mock", prompt: "third", cwd: dirB }, context),
        ).rejects.toThrow(/bound to/)
    } finally {
        harness.cleanup()
    }
})

test("requires the host session id", async () => {
    const harness = await createHarness()
    try {
        const context: any = {
            agent: "test-agent",
            messageID: "msg_1",
            id: "call_1",
            signal: new AbortController().signal,
        }
        await expect(harness.tool.execute({ agent: "mock", prompt: "hi" }, context)).rejects.toThrow(
            /sessionID/,
        )
    } finally {
        harness.cleanup()
    }
})

test("serializes concurrent calls in one OpenCode session", async () => {
    const harness = await createHarness()
    try {
        const context = harness.context()
        const [first, second] = await Promise.all([
            harness.tool.execute({ agent: "mock", prompt: "first" }, context),
            harness.tool.execute({ agent: "mock", prompt: "second" }, context),
        ])
        expect(first.content).toBeTruthy()
        expect(second.content).toBeTruthy()
        const methods = harness.calls().map((call) => call.method)
        expect(methods.filter((method) => method === "session/new").length).toBe(1)
        expect(methods.filter((method) => method === "session/resume").length).toBe(1)
    } finally {
        harness.cleanup()
    }
})

test("validates thought level against the model selected in the same call", async () => {
    const harness = await createHarness({ MOCK_MODEL_DEPENDENT_THOUGHTS: "1" })
    try {
        await expect(
            harness.tool.execute(
                { agent: "mock", prompt: "hello", model: "mock-other", thought_level: "xhigh" },
                harness.context(),
            ),
        ).rejects.toThrow(/thought level config option does not support/)
    } finally {
        harness.cleanup()
    }
})

test("fresh may switch cwd and is mutually exclusive with session_id", async () => {
    const harness = await createHarness()
    try {
        const dirA = path.join(harness.dir, "a")
        const dirB = path.join(harness.dir, "b")
        fs.mkdirSync(dirA)
        fs.mkdirSync(dirB)
        const context = harness.context()
        await harness.tool.execute({ agent: "mock", prompt: "hello", cwd: dirA }, context)
        await harness.tool.execute({ agent: "mock", prompt: "fresh", cwd: dirB, fresh: true }, context)
        const lastNew = harness.calls().filter((call) => call.method === "session/new").pop()
        expect(lastNew?.params.cwd).toBe(dirB)
        await expect(
            harness.tool.execute(
                { agent: "mock", prompt: "bad", fresh: true, session_id: "some-session" },
                context,
            ),
        ).rejects.toThrow(/mutually exclusive/)
    } finally {
        harness.cleanup()
    }
})

test("applies the default thought level to a new session with downward fallback", async () => {
    const harness = await createHarness(
        { MOCK_MODEL_DEPENDENT_THOUGHTS: "1" },
        { thoughtLevel: "xhigh" },
    )
    try {
        await harness.tool.execute(
            { agent: "mock", prompt: "hello", model: "mock-other" },
            harness.context(),
        )
        const set = harness
            .calls()
            .find(
                (call) =>
                    call.method === "session/set_config_option" &&
                    call.params.configId === "thought_level",
            )
        expect(set?.params.value).toBe("medium")
    } finally {
        harness.cleanup()
    }
})

test("keeps the persisted thought level on resume", async () => {
    const harness = await createHarness()
    try {
        const context = harness.context()
        await harness.tool.execute(
            { agent: "mock", prompt: "one", thought_level: "xhigh" },
            context,
        )
        await harness.tool.execute({ agent: "mock", prompt: "two" }, context)
        const sets = harness
            .calls()
            .filter(
                (call) =>
                    call.method === "session/set_config_option" &&
                    call.params.configId === "thought_level",
            )
        expect(sets.length).toBe(1)
    } finally {
        harness.cleanup()
    }
})

test("rejects a model switch on a resumed session", async () => {
    const harness = await createHarness()
    try {
        const context = harness.context()
        await harness.tool.execute({ agent: "mock", prompt: "one" }, context)
        await expect(
            harness.tool.execute({ agent: "mock", prompt: "two", model: "mock-other" }, context),
        ).rejects.toThrow(/fresh/)
    } finally {
        harness.cleanup()
    }
})

test("errors when the default thought level has no config option", async () => {
    const harness = await createHarness({ MOCK_NO_THOUGHT: "1" }, { thoughtLevel: "high" })
    try {
        await expect(
            harness.tool.execute({ agent: "mock", prompt: "hello" }, harness.context()),
        ).rejects.toThrow(/thought_level config option/)
    } finally {
        harness.cleanup()
    }
})

test("reads acpAgents from the oh-my-opencode-slim JSONC config", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-chat-omo-"))
    const omo = path.join(dir, "oh-my-opencode-slim.jsonc")
    fs.writeFileSync(
        omo,
        `{
  // acpAgents 底座
  "acpAgents": {
    "mock-wrapper": {
      "command": ${JSON.stringify(process.execPath)},
      "args": [${JSON.stringify(MOCK_AGENT)}],
      "env": {
        "MOCK_STATE": ${JSON.stringify(path.join(dir, "state.json"))},
        "MOCK_LOG": ${JSON.stringify(path.join(dir, "calls.log"))}
      },
      "timeoutMs": 30000
    }
  }
}`,
    )
    process.env.ACP_CHAT_OMO_CONFIG = omo
    const harness = await createHarness({}, { agents: undefined })
    try {
        const result = await harness.tool.execute(
            { prompt: "hello" },
            harness.context("ses_omo", "mock-wrapper"),
        )
        expect(result.content).toBe("echo: hello")
    } finally {
        harness.cleanup()
        delete process.env.ACP_CHAT_OMO_CONFIG
        fs.rmSync(dir, { recursive: true, force: true })
    }
})

test("uses the caller agent binding as the default thought level", async () => {
    const harness = await createHarness({}, { bindings: { mock: { thoughtLevel: "xhigh" } } })
    try {
        await harness.tool.execute({ prompt: "hello" }, harness.context("ses_bind", "mock"))
        const first = harness
            .calls()
            .find(
                (call) =>
                    call.method === "session/set_config_option" &&
                    call.params.configId === "thought_level",
            )
        expect(first?.params.value).toBe("xhigh")

        await harness.tool.execute(
            { prompt: "hello", thought_level: "medium" },
            harness.context("ses_bind", "mock"),
        )
        const sets = harness
            .calls()
            .filter(
                (call) =>
                    call.method === "session/set_config_option" &&
                    call.params.configId === "thought_level",
            )
        expect(sets.at(-1)?.params.value).toBe("medium")
    } finally {
        harness.cleanup()
    }
})
