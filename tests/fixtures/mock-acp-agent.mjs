// 最小 ACP stdio 服务器，用于 acp-chat 的自动化测试。
// 通过环境变量控制能力与故障注入：
//   MOCK_STATE               会话状态文件（跨进程持久化）
//   MOCK_LOG                 方法调用日志（JSONL）
//   MOCK_CAPABILITIES        resume | load | none
//   MOCK_PROMPT_DELAY_MS     prompt 回复前的延迟
//   MOCK_BAD_THOUGHT_CONFIRM 为 1 时 thought_level 设置后不回读新值
import fs from "node:fs"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"

const STATE = process.env.MOCK_STATE
const LOG = process.env.MOCK_LOG
const CAPS = process.env.MOCK_CAPABILITIES || "resume"
const PROMPT_DELAY = Number(process.env.MOCK_PROMPT_DELAY_MS || 0)
const BAD_THOUGHT = process.env.MOCK_BAD_THOUGHT_CONFIRM === "1"
const MODEL_DEPENDENT = process.env.MOCK_MODEL_DEPENDENT_THOUGHTS === "1"
const NO_THOUGHT = process.env.MOCK_NO_THOUGHT === "1"

function thoughtOptions(model) {
    const values =
        MODEL_DEPENDENT && model === "mock-other"
            ? ["low", "medium"]
            : ["low", "medium", "high", "xhigh"]
    return values.map((value) => ({ value }))
}

function loadState() {
    try {
        const parsed = JSON.parse(fs.readFileSync(STATE, "utf8"))
        if (parsed && typeof parsed.sessions === "object") return parsed
    } catch {}
    return { sessions: {} }
}

function saveState(state) {
    if (!STATE) return
    fs.mkdirSync(path.dirname(STATE), { recursive: true })
    fs.writeFileSync(STATE, JSON.stringify(state))
}

function log(entry) {
    if (!LOG) return
    fs.appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`)
}

function write(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`)
}

const reply = (id, result) => write({ jsonrpc: "2.0", id, result })
const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } })
const notify = (method, params) => write({ jsonrpc: "2.0", method, params })

function configOptions(model, thought) {
    const options = [
        {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: model,
            options: [
                { value: "mock-model", name: "Mock" },
                { value: "mock-other", name: "Other" },
            ],
        },
    ]
    if (!NO_THOUGHT) {
        options.push({
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            type: "select",
            currentValue: thought,
            options: thoughtOptions(model),
        })
    }
    return options
}

function sessionPayload(session) {
    return {
        sessionId: session.id,
        models: { currentModelId: `${session.model}-${session.thought}` },
        configOptions: configOptions(session.model, session.thought),
    }
}

createInterface({ input: process.stdin }).on("line", async (line) => {
    if (!line.trim()) return
    let message
    try {
        message = JSON.parse(line)
    } catch {
        return
    }
    // 通知（如 session/cancel）没有 id，直接忽略
    if (message.id === undefined || !message.method) return
    const { id, method, params } = message
    log({ method, params })
    const state = loadState()

    switch (method) {
        case "initialize": {
            const agentCapabilities = {}
            if (CAPS === "resume" || CAPS === "both") {
                agentCapabilities.loadSession = true
                agentCapabilities.sessionCapabilities = { resume: {} }
            } else if (CAPS === "load") {
                agentCapabilities.loadSession = true
            }
            reply(id, { protocolVersion: 1, agentCapabilities, authMethods: [] })
            break
        }
        case "session/new": {
            const session = {
                id: randomUUID(),
                cwd: params?.cwd,
                history: [],
                secret: null,
                model: "mock-model",
                thought: "high",
            }
            state.sessions[session.id] = session
            saveState(state)
            reply(id, sessionPayload(session))
            break
        }
        case "session/resume": {
            const session = state.sessions[params?.sessionId]
            if (!session) {
                fail(id, -32603, `Failed to read session ${params?.sessionId}; retry, or load it with session/load`)
                break
            }
            reply(id, sessionPayload(session))
            break
        }
        case "session/load": {
            const session = state.sessions[params?.sessionId]
            if (!session) {
                fail(id, -32002, `Session not found: ${params?.sessionId}`)
                break
            }
            for (const item of session.history) {
                notify("session/update", {
                    sessionId: session.id,
                    update: {
                        sessionUpdate:
                            item.role === "user" ? "user_message_chunk" : "agent_message_chunk",
                        content: { type: "text", text: item.text },
                    },
                })
            }
            reply(id, sessionPayload(session))
            break
        }
        case "session/set_config_option": {
            const session = state.sessions[params?.sessionId]
            if (!session) {
                fail(id, -32602, `Unknown session ${params?.sessionId}`)
                break
            }
            const { configId, value } = params
            if (configId === "model") {
                if (!["mock-model", "mock-other"].includes(value)) {
                    fail(id, -32602, `model ${value} is not offered`)
                    break
                }
                session.model = value
            } else if (configId === "thought_level") {
                if (!thoughtOptions(session.model).some((item) => item.value === value)) {
                    fail(id, -32602, `Thinking level "${value}" is not offered`)
                    break
                }
                if (!BAD_THOUGHT) session.thought = value
            } else {
                fail(id, -32602, `Unknown config option ${configId}`)
                break
            }
            saveState(state)
            reply(id, { configOptions: configOptions(session.model, session.thought) })
            break
        }
        case "session/prompt": {
            const session = state.sessions[params?.sessionId]
            if (!session) {
                fail(id, -32602, `Unknown session ${params?.sessionId}`)
                break
            }
            const text = (Array.isArray(params.prompt) ? params.prompt : [])
                .map((part) => (typeof part?.text === "string" ? part.text : ""))
                .join("\n")
            session.history.push({ role: "user", text })
            let answer
            const secret = text.match(/secret word:\s*(\w+)/i)
            if (secret) {
                session.secret = secret[1]
                answer = "OK"
            } else if (/what was the secret word/i.test(text)) {
                answer = session.secret ?? "unknown"
            } else {
                answer = `echo: ${text}`
            }
            if (PROMPT_DELAY > 0) await new Promise((resolve) => setTimeout(resolve, PROMPT_DELAY))
            session.history.push({ role: "agent", text: answer })
            saveState(state)
            notify("session/update", {
                sessionId: session.id,
                update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: answer },
                },
            })
            reply(id, { stopReason: "end_turn" })
            break
        }
        default:
            fail(id, -32601, `Method not supported: ${method}`)
    }
})
