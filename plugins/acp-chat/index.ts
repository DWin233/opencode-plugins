/**
 * acp-chat - 在 OpenCode 内复用 ACP 会话上下文（V2 本地插件，零依赖）。
 *
 * 工具：acp_chat（可用 ACP_CHAT_TOOL_NAME 或插件 options.name 改名）
 *  - 每次调用 spawn 一个 ACP agent 进程（默认 `agy acp`）；
 *  - 首次调用 session/new，之后按 (agent, OpenCode sessionID) 自动映射（cwd 首次固化）：
 *    优先 session/resume（不回放历史），其次 session/load（丢弃历史回放）；
 *  - 显式 session_id 可恢复指定 ACP 会话；fresh: true 强制新会话并覆盖映射；
 *  - 只返回本轮新回复，不返回历史。
 *
 * 会话映射写入 OpenCode 插件存储 ctx.storage（按插件作用域的持久 JSON KV），
 * 每个会话一个 key，不再自建状态文件；主机不提供 storage 时退化为进程内 Map。
 * 本插件不修改 oh-my-opencode-slim 的任何文件。
 */

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"

const PLUGIN_ID = "local.acp-chat"
const PLUGIN_VERSION = "0.1.0"
const DEFAULT_TOOL_NAME = "acp_chat"
const DEFAULT_AGENT = "agy"

const ACP_CANCEL_FLUSH_MS = 250
const ACP_GRACEFUL_EXIT_MS = 1000
const ACP_TERMINATE_EXIT_MS = 1000
const ACP_KILL_EXIT_MS = 500

type PermissionMode = "ask" | "allow" | "reject"

interface AcpAgentConfig {
    command: string
    args: string[]
    cwd?: string
    env?: Record<string, string>
    permissionMode?: PermissionMode
    timeoutMs?: number
}

interface SessionEntry {
    agent: string
    cwd: string
    sessionID: string
    acpSessionId: string
    updatedAt: string
}

interface SessionStore {
    get(key: string): Promise<SessionEntry | undefined>
    set(key: string, entry: SessionEntry): Promise<void>
    scan(options: {
        prefix: string
        after?: string
        limit?: number
    }): Promise<{ entries: Array<{ key: string; value: unknown }>; next?: string }>
}

interface Pending {
    resolve: (value: any) => void
    reject: (error: Error) => void
}

interface RunResult {
    text: string
    sessionId: string
    resumed: boolean
    fallback: boolean
    thoughtLevel?: string
}

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

// ── 配置读取 ──────────────────────────────────────────────────

function toAgentConfig(raw: unknown): AcpAgentConfig | undefined {
    if (!isRecord(raw) || typeof raw.command !== "string" || !raw.command) return undefined
    return {
        command: raw.command,
        args: Array.isArray(raw.args)
            ? raw.args.filter((arg: unknown): arg is string => typeof arg === "string")
            : [],
        cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
        env: isRecord(raw.env)
            ? (Object.fromEntries(
                  Object.entries(raw.env).filter(
                      (entry): entry is [string, string] => typeof entry[1] === "string",
                  ),
              ) as Record<string, string>)
            : undefined,
        permissionMode: readPermissionMode(raw),
        timeoutMs: typeof raw.timeoutMs === "number" && raw.timeoutMs >= 0 ? raw.timeoutMs : undefined,
    }
}

/**
 * agent 表来源（后者覆盖前者）：
 * 默认 agy → oh-my-opencode-slim 全局 acpAgents → 项目 acpAgents
 * → 插件 options.agents / ACP_CHAT_AGENTS。
 */
function readAgents(options: any, locationDirectory?: string): Record<string, AcpAgentConfig> {
    const sources: Array<Record<string, unknown>> = []
    for (const file of slimConfigPaths(locationDirectory)) {
        const parsed = readJsoncFile(file)
        if (isRecord(parsed) && isRecord(parsed.acpAgents)) sources.push(parsed.acpAgents)
    }

    let configured: any = options?.agents
    if (!configured && process.env.ACP_CHAT_AGENTS) {
        try {
            configured = JSON.parse(process.env.ACP_CHAT_AGENTS)
        } catch {
            // 非法 JSON 直接忽略
        }
    }
    if (isRecord(configured)) sources.push(configured)

    const merged: Record<string, unknown> = {
        [DEFAULT_AGENT]: { command: "agy", args: ["acp"] },
    }
    for (const source of sources) Object.assign(merged, source)

    const agents: Record<string, AcpAgentConfig> = {}
    for (const [name, raw] of Object.entries(merged)) {
        const config = toAgentConfig(raw)
        if (config) agents[name] = config
    }
    return agents
}

function slimConfigPaths(locationDirectory?: string): string[] {
    // 显式指定时只读该文件，便于测试与自定义部署
    if (process.env.ACP_CHAT_OMO_CONFIG) return [process.env.ACP_CHAT_OMO_CONFIG]
    const paths: string[] = []
    const globalDir = path.join(os.homedir(), ".config", "opencode")
    for (const name of ["oh-my-opencode-slim.json", "oh-my-opencode-slim.jsonc"]) {
        paths.push(path.join(globalDir, name))
    }
    if (locationDirectory) {
        for (const name of ["oh-my-opencode-slim.json", "oh-my-opencode-slim.jsonc"]) {
            paths.push(path.join(locationDirectory, ".opencode", name))
        }
    }
    return paths
}

function readJsoncFile(file: string): any {
    try {
        return parseJsonc(fs.readFileSync(file, "utf8"))
    } catch {
        return undefined
    }
}

/** 零依赖 JSONC：去注释（字符串内不处理）与尾逗号。 */
function parseJsonc(text: string): any {
    let withoutComments = ""
    let inString = false
    for (let index = 0; index < text.length; index++) {
        const char = text[index]
        const next = text[index + 1]
        if (inString) {
            withoutComments += char
            if (char === "\\") {
                withoutComments += next ?? ""
                index++
            } else if (char === '"') {
                inString = false
            }
            continue
        }
        if (char === '"') {
            inString = true
            withoutComments += char
            continue
        }
        if (char === "/" && next === "/") {
            while (index < text.length && text[index] !== "\n") index++
            withoutComments += "\n"
            continue
        }
        if (char === "/" && next === "*") {
            index += 2
            while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) index++
            index++
            continue
        }
        withoutComments += char
    }

    let cleaned = ""
    inString = false
    for (let index = 0; index < withoutComments.length; index++) {
        const char = withoutComments[index]
        if (inString) {
            cleaned += char
            if (char === "\\") {
                cleaned += withoutComments[++index] ?? ""
            } else if (char === '"') {
                inString = false
            }
            continue
        }
        if (char === '"') {
            inString = true
            cleaned += char
            continue
        }
        if (char === ",") {
            let lookahead = index + 1
            while (lookahead < withoutComments.length && /\s/.test(withoutComments[lookahead])) {
                lookahead++
            }
            if (withoutComments[lookahead] === "}" || withoutComments[lookahead] === "]") continue
        }
        cleaned += char
    }
    return JSON.parse(cleaned)
}

function readToolName(options: any): string {
    const fromOptions = typeof options?.name === "string" ? options.name.trim() : ""
    const fromEnv =
        typeof process.env.ACP_CHAT_TOOL_NAME === "string" ? process.env.ACP_CHAT_TOOL_NAME.trim() : ""
    return fromOptions || fromEnv || DEFAULT_TOOL_NAME
}

function readPermissionMode(value: any): PermissionMode | undefined {
    const mode = value?.permission_mode ?? value?.permissionMode
    return mode === "ask" || mode === "allow" || mode === "reject" ? mode : undefined
}

function readStrictBinding(options: any): boolean {
    const configured = options?.strictBinding ?? options?.strict_binding
    if (typeof configured === "boolean") return configured
    return process.env.ACP_CHAT_STRICT_BINDING !== "0"
}

function readDefaultThoughtLevel(options: any): string | undefined {
    const configured =
        options?.thoughtLevel ?? options?.thought_level ?? process.env.ACP_CHAT_THOUGHT_LEVEL
    return typeof configured === "string" && configured ? configured : undefined
}

interface AgentBinding {
    thoughtLevel?: string
}

function readBindings(options: any): Record<string, AgentBinding> {
    let configured: any = options?.bindings
    if (!configured && process.env.ACP_CHAT_BINDINGS) {
        try {
            configured = JSON.parse(process.env.ACP_CHAT_BINDINGS)
        } catch {
            // 非法 JSON 直接忽略
        }
    }
    const bindings: Record<string, AgentBinding> = {}
    if (!isRecord(configured)) return bindings
    for (const [name, raw] of Object.entries(configured)) {
        if (!isRecord(raw)) continue
        const thoughtLevel =
            typeof raw.thoughtLevel === "string" && raw.thoughtLevel ? raw.thoughtLevel : undefined
        if (thoughtLevel) bindings[name] = { thoughtLevel }
    }
    return bindings
}

// ── 会话映射（OpenCode 插件存储） ────────────────────────────

function isSessionEntry(value: unknown): value is SessionEntry {
    return (
        isRecord(value) &&
        typeof value.agent === "string" &&
        typeof value.cwd === "string" &&
        typeof value.sessionID === "string" &&
        typeof value.acpSessionId === "string"
    )
}

function sessionKey(agent: string, sessionID: string): string {
    const digest = createHash("sha1").update(sessionID).digest("hex")
    return `sessions/${agent}/${digest}`
}

/** Windows 路径大小写/分隔符不敏感，比较前统一。 */
function normalizeCwd(cwd: string): string {
    const resolved = path.resolve(cwd)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

/**
 * 优先使用 OpenCode 提供的 ctx.storage（durable JSON KV，按插件作用域）：
 * 每次 set 只写一个 key，不会像整文件覆盖那样丢别人的条目。
 * 旧主机没有 storage 时退化为进程内 Map，只在本进程内有效。
 */
function createSessionStore(ctx: any): SessionStore {
    const storage = ctx?.storage
    if (storage && typeof storage.get === "function" && typeof storage.set === "function") {
        return {
            async get(key) {
                const value = await storage.get(key)
                return isSessionEntry(value) ? value : undefined
            },
            async set(key, entry) {
                await storage.set(key, entry)
            },
            async scan(options) {
                if (typeof storage.scan !== "function") return { entries: [] }
                const page = await storage.scan(options)
                const entries = Array.isArray(page?.entries)
                    ? page.entries.filter(
                          (item: unknown): item is { key: string; value: unknown } =>
                              isRecord(item) && typeof item.key === "string",
                      )
                    : []
                return {
                    entries,
                    next: typeof page?.next === "string" ? page.next : undefined,
                }
            },
        }
    }
    const memory = new Map<string, SessionEntry>()
    return {
        async get(key) {
            return memory.get(key)
        },
        async set(key, entry) {
            memory.set(key, entry)
        },
        async scan(options) {
            const limit = options.limit ?? 100
            const all = [...memory.entries()]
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

/** 找出某个 ACP 会话当前归属的 OpenCode 会话（用于严格 1:1 校验）。 */
async function findSessionOwner(
    store: SessionStore,
    agent: string,
    acpSessionId: string,
): Promise<SessionEntry | undefined> {
    let cursor: string | undefined
    do {
        const page = await store.scan({ prefix: `sessions/${agent}/`, after: cursor, limit: 100 })
        for (const item of page.entries) {
            if (isSessionEntry(item.value) && item.value.acpSessionId === acpSessionId) {
                return item.value
            }
        }
        cursor = page.next
    } while (cursor)
    return undefined
}

// ── 同一会话串行化 ───────────────────────────────────────────

const locks = new Map<string, Promise<void>>()

async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
        release = resolve
    })
    const tail = previous.then(() => gate)
    locks.set(key, tail)
    await previous.catch(() => {})
    try {
        return await work()
    } finally {
        release()
        if (locks.get(key) === tail) locks.delete(key)
    }
}

// ── ACP stdio 客户端 ─────────────────────────────────────────

function createInitializeParams() {
    return {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "acp-chat", version: PLUGIN_VERSION },
    }
}

class AcpClient {
    private child: any
    private exitPromise: Promise<void>
    private closePromise?: Promise<void>
    private closing = new AbortController()
    private childTerminated = false
    private next = 1
    private pending = new Map<number, Pending>()
    private chunks: string[] = []
    private errors: string[] = []
    private progress = new Map<string, string>()
    private sessionId?: string
    private lastUpdate = Date.now()
    private authMethods: Array<Record<string, any>> = []
    private active = false
    private activeRequests = 0
    private settled = false
    /** session/load 会回放历史：回放期间忽略 session/update。 */
    private replaying = false

    constructor(
        private name: string,
        private config: AcpAgentConfig,
        private cwd: string,
        private ask: (title: string, metadata: Record<string, any>) => Promise<void>,
        private report?: (title: string, metadata: Record<string, any>) => void,
        private onSessionReady?: (sessionId: string, resumed: boolean) => Promise<void>,
    ) {
        this.child = spawn(config.command, config.args, {
            cwd,
            env: { ...process.env, ...config.env },
            stdio: "pipe",
            windowsHide: true,
        })
        this.exitPromise = new Promise((resolve) => {
            const settle = () => {
                this.child.off("exit", settle)
                this.child.off("close", settle)
                this.childTerminated = true
                resolve()
            }
            this.child.once("exit", settle)
            this.child.once("close", settle)
        })
        this.child.stderr.on("data", (chunk: any) => {
            this.errors.push(String(chunk))
        })
        this.child.stdin.on("error", (error: any) => {
            this.errors.push(String(error))
            this.rejectPending(error)
        })
        this.child.on("error", (error: any) => {
            this.rejectPending(error)
        })
        this.child.on("exit", (code: number | null, signal: string | null) => {
            if (this.pending.size === 0) return
            this.rejectPending(
                new Error(
                    `ACP agent '${this.name}' exited before replying (code ${code ?? "null"}, signal ${signal ?? "null"})`,
                ),
            )
        })
        createInterface({ input: this.child.stdout }).on("line", (line: string) => {
            this.receive(line).catch((error: unknown) => {
                this.errors.push(String(error))
            })
        })
    }

    async run(
        prompt: string,
        options: {
            model?: string
            thoughtLevel?: string
            defaultThoughtLevel?: string
            sessionId?: string
            fallbackToNew?: boolean
        },
    ): Promise<RunResult> {
        const init = await this.request("initialize", createInitializeParams())
        this.authMethods = readAuthMethods(init)
        const capabilities = readSessionCapabilities(init)

        let created: any
        let resumed = false
        let fallback = false
        if (options.sessionId) {
            try {
                created = await this.resumeSession(options.sessionId, capabilities)
                resumed = true
            } catch (error) {
                if (!options.fallbackToNew || !isMissingSessionError(error)) throw error
                fallback = true
                created = await this.newSession()
            }
        } else {
            created = await this.newSession()
        }

        const sessionId = readSessionId(created)
        if (resumed && sessionId !== options.sessionId) {
            throw new Error(`ACP agent resumed '${sessionId}' instead of '${options.sessionId}'`)
        }
        this.sessionId = sessionId
        // 先落盘映射再发 prompt：本轮超时/中断时，下一轮仍能续上已创建的会话
        await this.onSessionReady?.(sessionId, resumed)

        let sessionState = created
        if (options.model !== undefined) {
            const option = readConfigOption(sessionState, MODEL_OPTION_IDS)
            if (resumed && option.currentValue !== options.model) {
                throw new Error(
                    `ACP session is using model '${option.currentValue}'; start a new session (fresh: true) to switch to '${options.model}'`,
                )
            }
            if (option.currentValue !== options.model) {
                if (!supportsModelValue(option.options, options.model)) {
                    throw new Error(`ACP model config option does not support '${options.model}'`)
                }
                const updated = await this.request("session/set_config_option", {
                    sessionId,
                    configId: option.id,
                    value: options.model,
                })
                const confirmed = readConfigOption(updated, MODEL_OPTION_IDS)
                if (confirmed.id !== option.id || confirmed.currentValue !== options.model) {
                    throw new Error(`ACP model selection was not confirmed as '${options.model}'`)
                }
                sessionState = updated
            }
        }

        let thoughtLevel: string | undefined
        // 默认值只作用于新会话；续聊保留 ACP 持久值（含手动 CLI 修改）
        const targetThought =
            options.thoughtLevel ?? (!resumed ? options.defaultThoughtLevel : undefined)
        if (targetThought !== undefined) {
            const option = readConfigOption(sessionState, THOUGHT_OPTION_IDS)
            const resolved =
                options.thoughtLevel !== undefined
                    ? assertSupportedValue(option.options, targetThought, "thought level")
                    : fallbackThoughtLevel(option.options, targetThought)
            if (option.currentValue !== resolved) {
                const updated = await this.request("session/set_config_option", {
                    sessionId,
                    configId: option.id,
                    value: resolved,
                })
                const confirmed = readConfigOption(updated, THOUGHT_OPTION_IDS)
                if (confirmed.id !== option.id || confirmed.currentValue !== resolved) {
                    throw new Error(`ACP thought level was not confirmed as '${resolved}'`)
                }
                sessionState = updated
            }
            thoughtLevel = resolved
        } else {
            const current = findConfigOption(sessionState, THOUGHT_OPTION_IDS)
            thoughtLevel =
                typeof current?.currentValue === "string" ? current.currentValue : undefined
        }

        this.active = true
        await this.request("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: prompt }],
        })
        await this.drain()
        this.active = false
        this.settled = true
        return { text: this.output(), sessionId, resumed, fallback, thoughtLevel }
    }

    private async newSession(): Promise<any> {
        try {
            return await this.request("session/new", { cwd: this.cwd, mcpServers: [] })
        } catch (error) {
            if (!isAuthError(error) || this.authMethods.length === 0) throw error
            const method = this.authMethods[0]
            if (typeof method.id !== "string") throw error
            await this.request("authenticate", { methodId: method.id })
            return await this.request("session/new", { cwd: this.cwd, mcpServers: [] })
        }
    }

    private async resumeSession(
        sessionId: string,
        capabilities: { resume: boolean; load: boolean },
    ): Promise<any> {
        const attempt = async (method: "session/resume" | "session/load") => {
            this.replaying = true
            try {
                return await this.request(method, { sessionId, cwd: this.cwd, mcpServers: [] })
            } finally {
                this.replaying = false
                // load 的历史回放可能已进入 chunks/progress：恢复成功后统一丢弃
                this.chunks = []
                this.progress.clear()
            }
        }
        try {
            if (capabilities.resume) return await attempt("session/resume")
            if (capabilities.load) return await attempt("session/load")
            throw new Error(
                `ACP agent '${this.name}' does not advertise session resume or load support`,
            )
        } catch (error) {
            if (!isAuthError(error) || this.authMethods.length === 0) throw error
            const method = this.authMethods[0]
            if (typeof method.id !== "string") throw error
            await this.request("authenticate", { methodId: method.id })
            if (capabilities.resume) return await attempt("session/resume")
            if (capabilities.load) return await attempt("session/load")
            throw error
        }
    }

    close(): Promise<void> {
        this.settled = true
        this.closing.abort()
        this.closePromise ??= this.shutdown()
        return this.closePromise
    }

    private async shutdown(): Promise<void> {
        if (this.hasExited()) return
        if (this.active && this.sessionId) {
            await this.withTimeout(
                this.notify("session/cancel", { sessionId: this.sessionId }),
                ACP_CANCEL_FLUSH_MS,
            )
        }
        if (!this.hasExited()) this.child.stdin.end()
        if (await this.waitForExit(ACP_GRACEFUL_EXIT_MS)) return
        this.child.kill("SIGTERM")
        if (await this.waitForExit(ACP_TERMINATE_EXIT_MS)) return
        this.child.kill("SIGKILL")
        await this.waitForExit(ACP_KILL_EXIT_MS)
    }

    private hasExited(): boolean {
        return (
            this.childTerminated ||
            this.child.exitCode !== null ||
            this.child.signalCode !== null
        )
    }

    private async waitForExit(timeoutMs: number): Promise<boolean> {
        if (this.hasExited()) return true
        return await this.withTimeout(this.exitPromise, timeoutMs)
    }

    private async withTimeout(promise: Promise<any>, timeoutMs: number): Promise<boolean> {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([
                promise.then(() => true),
                new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(false), timeoutMs)
                }),
            ])
        } catch {
            return false
        } finally {
            if (timer) clearTimeout(timer)
        }
    }

    private request(method: string, params: Record<string, any>): Promise<any> {
        if (this.closing.signal.aborted) {
            return Promise.reject(new Error(`ACP agent '${this.name}' closed`))
        }
        const id = this.next++
        const payload = { jsonrpc: "2.0", id, method, params }
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject })
            this.child.stdin.write(`${JSON.stringify(payload)}\n`, (error: any) => {
                if (!error) return
                this.pending.delete(id)
                reject(error)
            })
        })
    }

    private notify(method: string, params: Record<string, any>): Promise<void> {
        return new Promise((resolve, reject) => {
            this.child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
                (error: any) => (error ? reject(error) : resolve()),
            )
        })
    }

    private async drain(): Promise<void> {
        this.lastUpdate = Date.now()
        while (this.activeRequests > 0 || Date.now() - this.lastUpdate < 100) {
            await new Promise((resolve) => setTimeout(resolve, 25))
        }
    }

    private async receive(line: string): Promise<void> {
        if (!line.trim()) return
        let message: any
        try {
            message = JSON.parse(line)
        } catch {
            const error = new Error(
                `ACP agent '${this.name}' wrote non-JSON stdout: ${line.slice(0, 200)}`,
            )
            this.errors.push(error.message)
            this.rejectPending(error)
            void this.close()
            return
        }
        if ("id" in message && ("result" in message || "error" in message)) {
            const pending = this.pending.get(message.id)
            if (!pending) return
            this.pending.delete(message.id)
            if (message.error) {
                pending.reject(rpcError(message.error))
                return
            }
            pending.resolve(message.result)
            return
        }
        if ("id" in message && "method" in message) {
            this.activeRequests++
            try {
                await this.handleRequest(message)
            } finally {
                this.activeRequests--
                this.lastUpdate = Date.now()
            }
            return
        }
        if ("method" in message) this.handleNotification(message)
    }

    private rejectPending(error: Error): void {
        for (const item of this.pending.values()) item.reject(error)
        this.pending.clear()
    }

    private async handleRequest(message: any): Promise<void> {
        if (message.method === "session/request_permission") {
            const title = readPermissionTitle(message.params)
            try {
                if (this.config.permissionMode === "ask") {
                    const answered = await this.askBeforeClose(title, message.params ?? {})
                    if (!answered) return
                }
                const optionId = selectPermissionOption(message.params, this.config.permissionMode)
                if (!optionId) throw new Error("ACP permission request had no usable option")
                this.reply(message.id, { outcome: { outcome: "selected", optionId } })
            } catch {
                const optionId = selectPermissionOption(message.params, "reject")
                if (optionId) {
                    this.reply(message.id, { outcome: { outcome: "selected", optionId } })
                    return
                }
                this.reply(message.id, { outcome: { outcome: "cancelled" } })
            }
            return
        }
        this.replyError(message.id, `Unsupported ACP client method: ${message.method}`)
    }

    private async askBeforeClose(title: string, metadata: Record<string, any>): Promise<boolean> {
        if (this.closing.signal.aborted) return false
        return await new Promise<boolean>((resolve, reject) => {
            const onAbort = () => {
                this.closing.signal.removeEventListener("abort", onAbort)
                resolve(false)
            }
            this.closing.signal.addEventListener("abort", onAbort, { once: true })
            this.ask(title, metadata).then(
                () => {
                    this.closing.signal.removeEventListener("abort", onAbort)
                    resolve(true)
                },
                (error) => {
                    this.closing.signal.removeEventListener("abort", onAbort)
                    reject(error)
                },
            )
        })
    }

    private handleNotification(message: any): void {
        if (message.method !== "session/update" || this.settled || this.replaying) return
        this.lastUpdate = Date.now()
        const update = message.params?.update
        if (!isRecord(update)) return
        collectText(update, this.chunks)
        const rendered = trackProgress(update, this.progress)
        if (!rendered) return
        try {
            this.report?.(rendered.title, { progress: rendered.progress })
        } catch {
            // 宿主侧 metadata 失败不能影响 ACP 循环
        }
    }

    private reply(id: number, result: any): void {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`)
    }

    private replyError(id: number, message: string): void {
        this.child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message } })}\n`,
        )
    }

    private output(): string {
        const text = this.chunks.join("").trim()
        if (text) return text
        const err = this.errors.join("").trim()
        return err
            ? `ACP agent '${this.name}' completed without text output. stderr:\n${err}`
            : `ACP agent '${this.name}' completed without text output.`
    }
}

// ── 协议字段读取 ────────────────────────────────────────────

const MODEL_OPTION_IDS = ["model"]
const THOUGHT_OPTION_IDS = ["thought_level", "reasoning_effort", "reasoning"]

function matchesConfigOption(option: Record<string, any>, ids: string[]): boolean {
    return ids.includes(String(option.id)) || ids.includes(String(option.category))
}

function findConfigOption(value: unknown, ids: string[]): Record<string, any> | undefined {
    const options = isRecord(value) ? value.configOptions : undefined
    if (!Array.isArray(options)) return undefined
    return options.filter(isRecord).find((option) => matchesConfigOption(option, ids))
}

function readConfigOption(value: unknown, ids: string[]): Record<string, any> {
    const matches = (() => {
        const option = findConfigOption(value, ids)
        if (!option) return []
        const options = isRecord(value) ? value.configOptions : []
        return Array.isArray(options) ? options.filter(isRecord).filter((item) => matchesConfigOption(item, ids)) : []
    })()
    const option = matches[0]
    if (matches.length !== 1 || typeof option?.id !== "string" || !option.id || option.type !== "select") {
        throw new Error(`ACP response must contain exactly one ${ids[0]} config option`)
    }
    return option
}

function supportsModelValue(options: unknown, value: string): boolean {
    if (!Array.isArray(options)) return false
    return options.filter(isRecord).some((option) => {
        // ACP select options may be flat values or groups of values.
        if (Array.isArray(option.options)) {
            return option.options.filter(isRecord).some((item) => item.value === value)
        }
        return option.value === value
    })
}

function readOptionValues(options: unknown): string[] {
    if (!Array.isArray(options)) return []
    const values: string[] = []
    for (const option of options.filter(isRecord)) {
        if (Array.isArray(option.options)) {
            for (const item of option.options.filter(isRecord)) {
                if (typeof item.value === "string") values.push(item.value)
            }
        } else if (typeof option.value === "string") {
            values.push(option.value)
        }
    }
    return values
}

function assertSupportedValue(options: unknown, value: string, label: string): string {
    if (!supportsModelValue(options, value)) {
        const offered = readOptionValues(options)
        throw new Error(
            `ACP ${label} config option does not support '${value}' (offered: ${offered.join(", ") || "none"})`,
        )
    }
    return value
}

const THOUGHT_LEVEL_ORDER = ["low", "medium", "high", "xhigh", "max"]

/** 默认值降级：取不高于目标档位的最高可用值，找不到则报错。 */
function fallbackThoughtLevel(options: unknown, target: string): string {
    const values = readOptionValues(options)
    const targetIndex = THOUGHT_LEVEL_ORDER.indexOf(target)
    if (targetIndex === -1) {
        throw new Error(`Unknown thought level '${target}'; cannot choose a fallback`)
    }
    for (let index = targetIndex; index >= 0; index--) {
        if (values.includes(THOUGHT_LEVEL_ORDER[index])) return THOUGHT_LEVEL_ORDER[index]
    }
    throw new Error(
        `No offered thought level at or below '${target}' (offered: ${values.join(", ") || "none"})`,
    )
}

function readSessionId(value: unknown): string {
    if (!isRecord(value) || typeof value.sessionId !== "string") {
        throw new Error("ACP agent did not return a sessionId")
    }
    return value.sessionId
}

function readAuthMethods(value: unknown): Array<Record<string, any>> {
    if (!isRecord(value) || !Array.isArray(value.authMethods)) return []
    return value.authMethods.filter(isRecord)
}

function readSessionCapabilities(value: unknown): { resume: boolean; load: boolean } {
    const agent = isRecord(value) && isRecord(value.agentCapabilities) ? value.agentCapabilities : undefined
    const session = agent && isRecord(agent.sessionCapabilities) ? agent.sessionCapabilities : undefined
    return {
        resume: Boolean(session && Object.prototype.hasOwnProperty.call(session, "resume")),
        load: Boolean(
            agent?.loadSession === true ||
                (session && Object.prototype.hasOwnProperty.call(session, "load")),
        ),
    }
}

function rpcError(error: any): Error {
    const err = new Error(error?.message ?? "ACP request failed") as Error & { code?: number; data?: any }
    err.code = error?.code
    err.data = error?.data
    return err
}

function isAuthError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    const meta = error as Error & { code?: number }
    return (
        meta.code === -32001 ||
        error.message.toLowerCase().includes("auth_required") ||
        error.message.toLowerCase().includes("auth required")
    )
}

function isMissingSessionError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    const code = (error as Error & { code?: number }).code
    if (code === -32002) return true
    const message = error.message.toLowerCase()
    return message.includes("session not found") || message.includes("failed to read session")
}

function readPermissionTitle(params: Record<string, any> | undefined): string {
    const tool = isRecord(params?.toolCall) ? params.toolCall : undefined
    if (typeof tool?.title === "string") return tool.title
    if (typeof params?.permission === "string") return params.permission
    return "ACP permission request"
}

function selectPermissionOption(
    params: Record<string, any> | undefined,
    mode: PermissionMode | undefined,
): string | undefined {
    const options = Array.isArray(params?.options) ? params.options : []
    const choices = options.filter(isRecord).filter((item) => typeof item.optionId === "string")
    const reject = choices.find((item) => typeof item.kind === "string" && item.kind.startsWith("reject"))
    if (mode === "reject") return reject?.optionId
    const allow = choices.find((item) => typeof item.kind === "string" && item.kind.startsWith("allow"))
    return allow?.optionId ?? reject?.optionId
}

function collectText(update: Record<string, any>, chunks: string[]): void {
    if (update.sessionUpdate !== "agent_message_chunk") return
    const text = readText(update.delta) ?? readText(update.content)
    if (text) chunks.push(text)
}

const PROGRESS_GLYPHS: Record<string, string> = {
    pending: "○",
    in_progress: "▸",
    completed: "✓",
    failed: "✗",
}
const PROGRESS_CAP = 40
const PROGRESS_TAIL = 20

function trackProgress(
    update: Record<string, any>,
    progress: Map<string, string>,
): { title: string; progress: string } | undefined {
    const kind = update.sessionUpdate
    let key: string | undefined
    let line: string | undefined
    if (kind === "tool_call" || kind === "tool_call_update") {
        if (typeof update.toolCallId !== "string") return undefined
        key = update.toolCallId
        const status = typeof update.status === "string" ? update.status : ""
        const glyph = PROGRESS_GLYPHS[status] ?? "·"
        const previousLine = progress.get(key)
        const previousTitle = previousLine?.slice(previousLine.indexOf(" ") + 1)
        const title = typeof update.title === "string" ? update.title : (previousTitle ?? key)
        line = `${glyph} ${title}`
    } else if (kind === "plan") {
        const entries = Array.isArray(update.entries) ? update.entries : []
        const lines = entries
            .filter(
                (entry: unknown): entry is Record<string, any> & { content: string } =>
                    isRecord(entry) && typeof entry.content === "string" && entry.content.length > 0,
            )
            .map((entry) => {
                const status = typeof entry.status === "string" ? entry.status : ""
                const glyph = PROGRESS_GLYPHS[status] ?? "·"
                return `${glyph} ${entry.content}`.trimEnd()
            })
        if (lines.length === 0) return undefined
        key = "plan"
        line = lines.join("\n")
    }
    if (!key || !line) return undefined
    if (!progress.has(key) && progress.size >= PROGRESS_CAP) {
        const oldest = progress.keys().next().value
        if (oldest !== undefined) progress.delete(oldest)
    }
    progress.delete(key)
    progress.set(key, line)
    const tail = [...progress.values()].join("\n").split("\n").slice(-PROGRESS_TAIL).join("\n")
    const lastBreak = tail.lastIndexOf("\n")
    return { title: lastBreak === -1 ? tail : tail.slice(lastBreak + 1), progress: tail }
}

function readText(value: unknown): string | undefined {
    if (typeof value === "string") return value
    if (isRecord(value) && typeof value.text === "string") return value.text
    return undefined
}

// ── 权限与进度桥接 ──────────────────────────────────────────

function permissionSource(context: any): any {
    if (typeof context?.messageID !== "string" || context?.id === undefined) return undefined
    return { type: "tool", messageID: context.messageID, id: context.id }
}

async function assertLaunchPermission(
    ctx: any,
    context: any,
    agentName: string,
    config: AcpAgentConfig,
    cwd: string,
    sessionId: string | undefined,
): Promise<void> {
    if (typeof ctx?.permission?.assert !== "function") return
    await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: permissionSource(context),
        action: "acp_chat",
        resources: [`${config.command} ${config.args.join(" ")}`.trim()],
        save: [],
        metadata: { agent: agentName, cwd, sessionId: sessionId ?? null },
    })
}

async function assertInnerPermission(
    ctx: any,
    context: any,
    resource: string,
    metadata: Record<string, any>,
): Promise<void> {
    if (typeof ctx?.permission?.assert !== "function") {
        throw new Error("ACP permission request cannot be answered: host permission API unavailable")
    }
    await ctx.permission.assert({
        sessionID: context.sessionID,
        agent: context.agent,
        source: permissionSource(context),
        action: "acp_chat",
        resources: [resource],
        save: [],
        metadata,
    })
}

function reportProgress(context: any, payload: Record<string, any>): void {
    try {
        const result = context?.progress?.(payload)
        if (result && typeof result.catch === "function") result.catch(() => {})
    } catch {
        // 进度上报是尽力而为
    }
}

// ── 工具实现 ────────────────────────────────────────────────

async function runAcpChat(
    ctx: any,
    context: any,
    agents: Record<string, AcpAgentConfig>,
    store: SessionStore,
    defaults: {
        permissionMode: PermissionMode
        strictBinding: boolean
        defaultThoughtLevel?: string
        bindings: Record<string, AgentBinding>
    },
    input: any,
): Promise<{ content: string }> {
    const requestedAgent = typeof input.agent === "string" && input.agent ? input.agent : undefined
    const callerAgent =
        typeof context?.agent === "string" && context.agent ? context.agent : undefined
    const agentName =
        requestedAgent ?? (callerAgent && agents[callerAgent] ? callerAgent : DEFAULT_AGENT)
    const config = agents[agentName]
    if (!config) {
        throw new Error(
            `Unknown ACP agent '${agentName}'. Configured agents: ${Object.keys(agents).join(", ") || "(none)"}`,
        )
    }
    const opencodeSessionID = typeof context?.sessionID === "string" ? context.sessionID : ""
    if (!opencodeSessionID) {
        throw new Error("acp_chat requires the host OpenCode sessionID for session binding")
    }
    const permissionMode =
        readPermissionMode(input) ?? config.permissionMode ?? defaults.permissionMode
    const timeoutMs =
        typeof input.timeout_ms === "number" ? input.timeout_ms : (config.timeoutMs ?? 0)
    const fresh = input.fresh === true
    const explicitSessionId =
        typeof input.session_id === "string" && input.session_id ? input.session_id : undefined
    if (fresh && explicitSessionId) {
        throw new Error("acp_chat fresh and session_id are mutually exclusive")
    }
    const explicitCwd = typeof input.cwd === "string" && input.cwd ? input.cwd : undefined
    const key = sessionKey(agentName, opencodeSessionID)

    // 同一 OpenCode 会话的调用串行；锁内读取映射，避免并发时互相覆盖
    return withLock([agentName, opencodeSessionID].join("\u0000"), async () => {
        const entry = await store.get(key)
        // fresh 视为全新会话：不再受旧映射的 cwd 约束
        const bound = fresh ? undefined : entry
        // cwd 只在首次建会话时固化；续聊复用 entry.cwd，避免 cwd 变化导致“假性遗忘”
        const cwd = bound?.cwd ?? explicitCwd ?? config.cwd ?? ctx?.location?.directory
        if (!cwd) throw new Error("acp_chat requires a working directory")
        if (bound && explicitCwd && normalizeCwd(explicitCwd) !== normalizeCwd(bound.cwd)) {
            throw new Error(
                `acp_chat session is bound to '${bound.cwd}', but cwd '${explicitCwd}' was requested`,
            )
        }
        const resumeId = explicitSessionId ?? (fresh ? undefined : entry?.acpSessionId)

        if (defaults.strictBinding && explicitSessionId && explicitSessionId !== entry?.acpSessionId) {
            const owner = await findSessionOwner(store, agentName, explicitSessionId)
            if (owner && owner.sessionID !== opencodeSessionID) {
                throw new Error(
                    `ACP session '${explicitSessionId}' is already bound to OpenCode session '${owner.sessionID}'`,
                )
            }
        }

        await assertLaunchPermission(ctx, context, agentName, config, cwd, resumeId)

        const client = new AcpClient(
            agentName,
            { ...config, permissionMode },
            cwd,
            async (title, metadata) => {
                if (permissionMode === "reject") return
                if (permissionMode === "allow") return
                await assertInnerPermission(ctx, context, `acp:${agentName}:${title}`, metadata)
            },
            (title, metadata) => reportProgress(context, { title, ...metadata }),
            async (sessionId) => {
                // 会话一旦创建/恢复成功就先落盘：后续 prompt 超时也不会丢失映射
                try {
                    await store.set(key, {
                        agent: agentName,
                        cwd,
                        sessionID: opencodeSessionID,
                        acpSessionId: sessionId,
                        updatedAt: new Date().toISOString(),
                    })
                } catch {
                    // 映射写入失败不影响本次 ACP 调用
                }
            },
        )

        let timer: ReturnType<typeof setTimeout> | undefined
        let stop!: (error: Error) => void
        const interruption = new Promise<never>((_, reject) => {
            stop = reject
        })
        const signal = context?.signal
        const aborted = () => new Error(`ACP agent '${agentName}' aborted`)
        const abort = () => {
            stop(aborted())
            void client.close()
        }

        try {
            reportProgress(context, {
                status: resumeId ? "resuming" : "starting",
                agent: agentName,
                sessionId: resumeId ?? null,
            })
            if (timeoutMs > 0) {
                timer = setTimeout(
                    () => stop(new Error(`ACP agent '${agentName}' timed out after ${timeoutMs}ms`)),
                    timeoutMs,
                )
            }
            if (signal?.aborted) throw aborted()
            signal?.addEventListener?.("abort", abort, { once: true })

            const work = client.run(input.prompt, {
                model: typeof input.model === "string" && input.model ? input.model : undefined,
                thoughtLevel:
                    typeof input.thought_level === "string" && input.thought_level
                        ? input.thought_level
                        : undefined,
                defaultThoughtLevel:
                    defaults.bindings[agentName]?.thoughtLevel ?? defaults.defaultThoughtLevel,
                sessionId: resumeId,
                fallbackToNew: !explicitSessionId,
            })
            // 超时/中断先返回时，避免后台 run 的 rejection 变成未处理异常
            work.catch(() => {})
            const result = await Promise.race([work, interruption])

            reportProgress(context, {
                status: result.resumed ? "resumed" : "new-session",
                agent: agentName,
                sessionId: result.sessionId,
                thoughtLevel: result.thoughtLevel,
            })
            const notes: string[] = []
            if (result.fallback) {
                notes.push("[acp_chat: previous session unavailable, started a new session]")
            }
            if (input.include_session_id === true) {
                notes.push(`[acp_session: ${result.sessionId}]`)
            }
            return { content: notes.length ? `${result.text}\n\n${notes.join("\n")}` : result.text }
        } finally {
            if (timer !== undefined) clearTimeout(timer)
            signal?.removeEventListener?.("abort", abort)
            await client.close()
        }
    })
}

// ── 插件入口（OpenCode V2） ──────────────────────────────────

export default {
    id: PLUGIN_ID,
    async setup(ctx: any): Promise<void> {
        if (!ctx?.tool?.transform) {
            console.error(`[${PLUGIN_ID}] host does not expose ctx.tool.transform; tool not registered`)
            return
        }
        const agents = readAgents(
            ctx.options,
            ctx.location?.directory ?? ctx.location?.project?.directory,
        )
        const toolName = readToolName(ctx.options)
        const store = createSessionStore(ctx)
        const defaults = {
            permissionMode:
                readPermissionMode(ctx.options) ??
                readPermissionMode({ permission_mode: process.env.ACP_CHAT_PERMISSION_MODE }) ??
                "ask",
            strictBinding: readStrictBinding(ctx.options),
            defaultThoughtLevel: readDefaultThoughtLevel(ctx.options),
            bindings: readBindings(ctx.options),
        }

        await ctx.tool.transform((editor: any) => {
            editor.add({
                name: toolName,
                description:
                    "Run a configured ACP-compatible agent and return its reply. Reuses the ACP session mapped to this OpenCode session across calls, so multi-turn context is preserved. Pass session_id to resume a specific ACP session, or fresh:true to start a new one. Only the new reply is returned.",
                input: {
                    type: "object",
                    properties: {
                        prompt: {
                            type: "string",
                            description: "Task or question to send to the ACP agent",
                        },
                        agent: {
                            type: "string",
                            description: "Configured ACP agent name (default: agy)",
                        },
                        session_id: {
                            type: "string",
                            description:
                                "Resume this exact ACP session id (bound to its original cwd). Omit to continue the session mapped to this OpenCode session.",
                        },
                        fresh: {
                            type: "boolean",
                            description:
                                "Start a new ACP session and replace this OpenCode session's mapping",
                        },
                        include_session_id: {
                            type: "boolean",
                            description:
                                "Append the ACP session id to the reply as [acp_session: <id>], so a later call can pass it back explicitly",
                        },
                        model: {
                            type: "string",
                            description:
                                "Optional exact ACP-advertised model selector for this invocation, validated against the agent's config options.",
                        },
                        thought_level: {
                            type: "string",
                            description:
                                "Optional ACP reasoning/thinking level selector (config option thought_level), validated and confirmed like model.",
                        },
                        cwd: {
                            type: "string",
                            description: "Optional absolute working directory override",
                        },
                        timeout_ms: {
                            type: "number",
                            description:
                                "Optional timeout in milliseconds for this invocation. 0 disables the timeout.",
                        },
                        permission_mode: {
                            type: "string",
                            enum: ["ask", "allow", "reject"],
                            description:
                                "How to answer the ACP agent's own permission requests (default: ask)",
                        },
                    },
                    required: ["prompt"],
                    additionalProperties: false,
                },
                options: { codemode: false },
                execute: async (input: any, context: any) =>
                    await runAcpChat(ctx, context, agents, store, defaults, input),
            })
        })
    },
}
