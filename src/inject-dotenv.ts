import { readFileSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/**
 * dotenv 注入插件（opencode v2）。
 *
 * 目标：让 .env / .env.<NODE_ENV> 里的局部变量自动进入 shell，
 * 避免 agent 为了拿变量去 cat .env。
 *
 * 两条注入路径都要覆盖（依据 opencode v2.0.23 二进制实现）：
 *   1. process.env        —— Pty.create 直接读它，且不经过任何 hook，终端只能靠这条
 *   2. shell create.before —— Shell.create 的唯一可写点，兜住每条 bash 命令
 *
 * ## 依赖策略
 * 明文解析零依赖（只用 node: 内置模块）。dotenvx 加密值是**可选能力**：
 * 仅当检测到密文（`encrypted:` 前缀）或存在 `.env.keys` 时才动态 import，
 * 装了就用、没装就回落明文解析。这样明文项目不承担 dotenvx 的 27 个依赖包 / 5.7 MB。
 *
 * ## 用法
 * 纯明文（默认）：什么都不用装。
 *
 * 加密 .env（本机 Windows 凭据管理器不可用，必须加 `--no-native`）：
 *   cd .opencode && bun add @dotenvx/dotenvx
 *   bunx dotenvx encrypt -f ../.env --no-native
 *   ⚠️ `--no-native` 会把私钥写到**当前工作目录**的 `.env.keys`，
 *      务必 cd 到 .env 所在目录再执行，否则私钥找不到 → DECRYPTION_FAILED。
 *   可用 `-ek <KEY>` 排除明文键（如路径变量），只加密敏感值。
 *
 * ## 环境变量开关
 *   OPENCODE_DOTENV_OVERRIDE=1           覆盖已存在的真实环境变量（默认不覆盖）
 *   OPENCODE_DOTENV_DISABLE_DOTENVX=1    强制只用内置明文解析
 *
 * ## 安全约定
 * 绝不下发 `encrypted:...` 密文：解密失败时跳过该键并报错，
 * 否则下游会拿到一段无意义字符串，比拿不到值更危险（静默用错值）。
 */

const PLUGIN_ID = "local.inject-dotenv"
const DOTENVX_PKG = "@dotenvx/dotenvx"

interface LoadOptions {
  nodeEnv?: string
}

function fileExists(p: string): boolean {
  try {
    return existsSync(p)
  } catch {
    return false
  }
}

/** dotenvx 密文前缀，形如 API_KEY="encrypted:BASE64..." */
const ENCRYPTED_RE = /=\s*["']?encrypted:/

function fileHasEncryptedValue(p: string): boolean {
  try {
    return ENCRYPTED_RE.test(readFileSync(p, "utf8"))
  } catch {
    return false
  }
}

/**
 * 内置明文解析。覆盖 dotenvx 的非加密部分，支持：
 * 注释、空行、export 前缀、单双引号、行内注释、多行双引号、\n \t \r 转义。
 * 遇到 dotenvx 密文（encrypted:...）不会解密，需 loadWithDotenvx。
 */
function parse(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  const text = content.replace(/\r\n/g, "\n")

  // 先把多行双引号值合并成单行，避免逐行解析时截断
  const lines: string[] = []
  let buf = ""
  let inQuote = false
  for (const raw of text.split("\n")) {
    if (inQuote) {
      buf += "\n" + raw
      if (/"\s*$/.test(raw)) {
        lines.push(buf)
        buf = ""
        inQuote = false
      }
      continue
    }
    if (/=\s*"\s*$/.test(raw) && !/"\s*\$/.test(raw)) {
      buf = raw
      inQuote = true
      continue
    }
    lines.push(raw)
  }
  if (buf) lines.push(buf)

  for (const raw of lines) {
    let line = raw.trim()
    if (!line || line.startsWith("#")) continue
    if (line.startsWith("export ")) line = line.slice(7).trim()

    const eq = line.indexOf("=")
    if (eq < 1) continue
    const key = line.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue

    let value = line.slice(eq + 1).trim()

    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\t/g, "\t")
        .replace(/\\r/g, "\r")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\")
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1)
    } else {
      // 行内注释：仅在 # 前有空白时才截断，避免砍掉 URL 里的 #fragment
      const h = value.search(/\s#/)
      if (h >= 0) value = value.slice(0, h).trim()
    }

    out[key] = value
  }
  return out
}

/** 展开 ${VAR} / ${VAR:-default}，参照原型基于 processEnv 的变量引用能力 */
function expand(value: string, scope: Record<string, string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, fallback?: string) => {
    const v = scope[name]
    if (v !== undefined) return v
    if (fallback !== undefined) return fallback
    return process.env[name] ?? ""
  })
}

/** 某目录下的候选文件列表（dotenv-flow 优先级，越靠前越高） */
function candidateFiles(basePath: string, nodeEnv: string): string[] {
  return [
    join(basePath, `.env.${nodeEnv}.local`),
    join(basePath, `.env.${nodeEnv}`),
    join(basePath, ".env.local"),
    join(basePath, ".env"),
  ]
}

/** 该目录是否需要 dotenvx：任一候选文件含密文，或存在 .env.keys */
function needsDotenvx(basePath: string, nodeEnv: string): boolean {
  for (const f of candidateFiles(basePath, nodeEnv)) {
    if (fileHasEncryptedValue(f)) return true
  }
  return fileExists(join(basePath, ".env.keys"))
}

/**
 * 按需加载 dotenvx 并解析单个文件。
 * 动态 import：未安装时抛 ERR_MODULE_NOT_FOUND，静默回落明文解析。
 */
async function loadFileWithDotenvx(file: string): Promise<Record<string, string> | undefined> {
  let mod: any
  try {
    mod = await import(DOTENVX_PKG)
  } catch (e: any) {
    if (e?.code === "ERR_MODULE_NOT_FOUND") {
      console.warn(
        `[${PLUGIN_ID}] ${file} 含dotenvx 密文，但未安装 ${DOTENVX_PKG}。` +
          `\n  装它：cd .opencode && bun add ${DOTENVX_PKG}` +
          `\n  或把该值改为明文。当前按明文解析，encrypted: 开头的值将是密文。`,
      )
      return undefined
    }
    console.error(`[${PLUGIN_ID}] failed to load ${DOTENVX_PKG}:`, e)
    return undefined
  }

  const vars: Record<string, string> = {}
  try {
    // overload:false —— 同批文件里先到先得，与内置解析的优先级语义一致
    const result = mod.config({ path: file, processEnv: vars, quiet: true, overload: false })
    if (result?.error) {
      console.error(`[${PLUGIN_ID}] dotenvx failed on ${file}:`, result.error)
      return undefined
    }
    return vars
  } catch (e: any) {
    // DECRYPTION_FAILED 等：.env.keys 位置不对或私钥缺失
    console.error(`[${PLUGIN_ID}] dotenvx threw on ${file}:`, e?.message || e)
    return undefined
  }
}

/**
 * 兜底解析。dotenvx 不可用或解密失败时调用。
 * 遇到仍未解密的密文 → 跳过该键并报错，绝不把 `encrypted:...` 当值注入
 * （那会让下游拿到一段无意义的字符串，比拿不到值更危险）。
 */
function parseFallback(file: string, content: string, reason: string): Record<string, string> {
  const parsed = parse(content)
  const stillEncrypted = Object.entries(parsed).filter(([, v]) => v.startsWith("encrypted:"))
  for (const [k] of stillEncrypted) delete parsed[k]
  if (stillEncrypted.length > 0) {
    console.error(
      `[${PLUGIN_ID}] ${file}: ${stillEncrypted.length} 个加密值无法解密（${reason}），已跳过：` +
        stillEncrypted.map(([k]) => k).join(", "),
    )
  }
  return parsed
}

/** 变量引用展开到不动点（上限 10 轮防循环） */
function resolveRefs(collected: Record<string, string>): Record<string, string> {
  const merged: Record<string, string> = { ...collected }
  for (let i = 0; i < 10; i++) {
    let changed = false
    for (const [k, v] of Object.entries(merged)) {
      const next = expand(v, merged)
      if (next !== v) {
        merged[k] = next
        changed = true
      }
    }
    if (!changed) break
  }
  return merged
}

/**
 * 加载一个目录下的所有候选 .env，按 dotenv-flow 优先级合并。
 * 高优先级文件「先占位」，低优先级不覆盖已有键。
 *
 * 该目录若需要 dotenvx（有密文或 .env.keys）且未被禁用，则整目录走 dotenvx 解析——
 * 不能混用，否则密文键会以 `encrypted:...` 原样注入，比解析失败更危险（静默用错值）。
 */
async function loadFiles(basePath: string, options: LoadOptions = {}): Promise<Record<string, string>> {
  const nodeEnv = options.nodeEnv || process.env.NODE_ENV || "development"
  const files = candidateFiles(basePath, nodeEnv)
  const dotenvxDisabled = process.env.OPENCODE_DOTENV_DISABLE_DOTENVX === "1"
  const useDotenvx = !dotenvxDisabled && needsDotenvx(basePath, nodeEnv)

  const collected: Record<string, string> = {}
  for (const file of files) {
    if (!fileExists(file)) continue

    let content: string
    try {
      content = readFileSync(file, "utf8")
    } catch (e) {
      console.error(`[${PLUGIN_ID}] failed to read ${file}:`, e)
      continue
    }

    let parsed: Record<string, string>
    if (useDotenvx) {
      const viaDotenvx = await loadFileWithDotenvx(file)
      parsed = viaDotenvx ?? parseFallback(file, content, "dotenvx 不可用")
    } else {
      // 禁用 dotenvx 但文件确有密文 → 明确报错，不静默注入密文
      parsed = fileHasEncryptedValue(file)
        ? parseFallback(file, content, `已设置 ${"OPENCODE_DOTENV_DISABLE_DOTENVX"}=1`)
        : parse(content)
    }

    for (const [k, v] of Object.entries(parsed)) {
      if (!(k in collected)) collected[k] = v
    }
  }

  return resolveRefs(collected)
}

function configDir(): string {
  const base = process.env.OPENCODE_CONFIG_DIR
  if (base) return base
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "opencode")
  return join(homedir(), ".config", "opencode")
}

export const __test = {
  parse,
  loadFiles,
  resolveRefs,
  expand,
  needsDotenvx,
  fileHasEncryptedValue,
  parseFallback,
  PLUGIN_ID,
}

export const InjectDotEnv = {
  id: PLUGIN_ID,
  async setup(ctx: { location: { directory: string; project: { directory: string } }; shell: { hook: (name: "create.before", cb: (e: { env: Record<string, string | undefined> }) => Promise<void> | void) => Promise<unknown> } }) {
    const override = process.env.OPENCODE_DOTENV_OVERRIDE === "1"
    const dotenvxOff = process.env.OPENCODE_DOTENV_DISABLE_DOTENVX === "1"
    // 三层作用域，同一目录只扫一次（project 与 cwd 常相等，否则日志与解析都翻倍）
    const scopes: [string, string][] = [["global", configDir()]]
    const projectDir = ctx.location.project.directory
    const cwdDir = ctx.location.directory
    if (projectDir !== cwdDir) scopes.push(["project", projectDir])
    scopes.push(["cwd", cwdDir])

    const vars: Record<string, string> = {}
    const loadedScopes: string[] = []
    let usedDotenvx = false
    for (const [name, dir] of scopes) {
      if (!dotenvxOff && !usedDotenvx && needsDotenvx(dir, process.env.NODE_ENV || "development")) {
        usedDotenvx = true
      }
      const got = await loadFiles(dir)
      if (Object.keys(got).length === 0) continue
      loadedScopes.push(name)
      // 后扫的层不覆盖先扫的 → 实际优先级 global < project < cwd
      for (const [k, v] of Object.entries(got)) {
        if (!(k in vars)) vars[k] = v
      }
    }

    // 与原型一致：NODE_ENV 未设时兜底为 development，让 .env.<NODE_ENV> 的约定可预测
    const nodeEnv = vars.NODE_ENV ?? process.env.NODE_ENV ?? "development"
    vars.NODE_ENV = nodeEnv
    const injected = Object.keys(vars)

    // ① 进程级：Pty.create 直接读 process.env 且不经过任何 hook，终端只能靠这条
    let procCount = 0
    for (const [k, v] of Object.entries(vars)) {
      if (override || process.env[k] === undefined) {
        process.env[k] = v
        procCount++
      }
    }

    // ② shell 级：兜住每一条 bash 命令（Shell.create 的唯一可写点）
    await ctx.shell.hook("create.before", (event) => {
      for (const [k, v] of Object.entries(vars)) {
        if (override || event.env[k] === undefined) event.env[k] = v
      }
    })

    console.log(
      `[${PLUGIN_ID}] ${injected.length} var(s) → process.env(${procCount} written) + shell.create.before` +
        `\n  scope: ${loadedScopes.join(" + ") || "(none)"}` +
        `\n  NODE_ENV=${nodeEnv}  override=${override}  dotenvx=${usedDotenvx ? "on" : "off"}` +
        `\n  keys: ${injected.join(", ")}`,
    )
  },
}

export default InjectDotEnv
