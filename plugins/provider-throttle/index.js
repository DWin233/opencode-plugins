/**
 * provider-throttle — 按 provider 做 RPM 滑动窗口限速（opencode v2 单文件插件）
 *
 * 挂点：ctx.session.hook("model.request")。实测（opencode v2.0.19）：
 *   - 官方文档所写的 ctx.session.hook("request") 注册成功但【从不触发】；
 *   - 实际每请求触发的是 "model.request"，入参含 model.providerID，
 *     语义即「模型请求发出前」，每轮 agentic 循环各触发一次 —— 正是 RPM 口径；
 *   - ctx.aisdk.hook("language") 仅内部 provider 适配使用，用户插件注册后不触发。
 * 在该钩子里 await 到窗口内可放行再返回，即可把实际请求速率压到配置 RPM 之下。
 *
 * 出入口：全部错误都在本插件内吞掉。官方文档明确 "A hook failure fails the
 * operation it intercepts"，因此这里绝不能抛错，否则会失败被拦截的那次请求。
 * （曾因 catch 块引用同作用域内尚未初始化的 const 而产生 TDZ 二次抛错，已修正。）
 *
 * 配置：本文件内 CONFIG 为默认值，可被 opencode.jsonc 中该插件的 options 覆盖
 * （对象形式：{ "package": "./plugins/provider-throttle.js", "options": {...} }）。
 * limits 为 RPM 限额表，键支持两种形式，匹配按特异性排序：
 *   "providerID/modelID"  精确到模型，额度独立
 *   "providerID/*"        该 provider 下所有未单独配置的模型，共享同一额度
 * 都未命中则该请求零开销直接放行。
 *
 * 版本标记：REV 由文件内容 hash + mtime 在模块加载时自动生成，无需手工维护。
 * 每次改动文件都会产生新标记，用于快速确认「当前进程里跑的是哪一版」。
 *
 * 零依赖：不 import 第三方包，仅用 node:fs / node:crypto 内置模块。
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

// ── 版本标记 ───────────────────────────────────────────────────
// 模块加载时读取自身文件，算内容短 hash + mtime，拼成 REV。
// 用途：任何日志/诊断里带上 REV，即可确认生效版本，避免"改了没生效"的误判。
function computeRev() {
    try {
        const selfPath = fileURLToPath(import.meta.url);
        const buf = fs.readFileSync(selfPath);
        const hash = createHash("sha1").update(buf).digest("hex").slice(0, 7);
        const mtime = fs.statSync(selfPath).mtime;
        const stamp = mtime.toISOString().replace(/[-:T]/g, "").slice(4, 14); // MMDDhhmmss
        return `${stamp}-${hash}`;
    } catch {
        return "unknown";
    }
}
const REV = computeRev();

// ── 诊断输出 ───────────────────────────────────────────────────
// 写入临时文件：server 进程的 stderr 不进 opencode.log，故不能依赖 console。
// 受 CONFIG.log 控制；写失败静默跳过，绝不影响主流程。
const DIAG_PATHS = [
    // "C:/Users/WJY/AppData/Local/Temp/opencode/opencode-chat/provider-throttle.log",
    "C:/Users/WJY/.local/share/opencode/provider-throttle.log",
];
function diag(options, payload) {
    if (!options || !options.log) return;
    const line = JSON.stringify({
        at: new Date().toISOString(),
        rev: REV,
        pid: typeof process !== "undefined" ? process.pid : -1,
        ...payload,
    }) + "\n";
    for (const target of DIAG_PATHS) {
        try {
            fs.appendFileSync(target, line);
            return;
        } catch {
            /* 尝试下一个目标 */
        }
    }
}
// ───────────────────────────────────────────────────────────────

const CONFIG = {
    enabled: true,
    // 滑动窗口长度；RPM 的口径即 60000ms
    windowMs: 60000,
    // 实际放行上限 = floor(RPM × safetyFactor)，留余量用
    safetyFactor: 0.9,
    // 单次调用最多等待多久后放行（安全阀，防长时间挂住）
    maxWaitMs: 90000,
    // true 时把诊断写入 DIAG_PATHS 指定的文件，便于观察
    log: true,
    // RPM 限额表。键为 "providerID/modelID" 或 "providerID/*"。
    // 匹配按特异性排序：精确键优先，未命中再试该 provider 的 "*" 通配，
    // 都未命中则该请求零开销放行。
    // 说明：命中 "*" 时以 "providerID/*" 为限速桶键，即该 provider 下
    // 所有未单独配置的模型【共享】这一额度（provider 总闸）；
    // 命中精确键时以 "providerID/modelID" 为桶键，各模型额度独立。
    limits: {
        "nvidia/moonshotai/kimi-k3": 40,
        "sensenova/kimi-k3": 5,
    },
};

function normalizeOptions(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const options = { ...CONFIG, ...source };
    options.limits = source.limits && typeof source.limits === "object"
        ? { ...source.limits }
        : { ...CONFIG.limits };
    options.windowMs = Math.max(1000, Number(options.windowMs) || CONFIG.windowMs);
    options.maxWaitMs = Math.max(0, Number(options.maxWaitMs) || 0);
    const factor = Number(options.safetyFactor);
    options.safetyFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
    return options;
}

/**
 * 解析某次请求应使用的限额。匹配按特异性排序：
 *   1. "providerID/modelID" 精确键     → 桶键同键，模型额度独立
 *   2. "providerID/*"                  → 桶键为通配键，该 provider 下
 *                                        所有未单独配置的模型共享这一额度
 * 都未命中返回 null（不限速）。
 */
function resolveLimit(options, providerID, modelID) {
    if (modelID) {
        const exactKey = `${providerID}/${modelID}`;
        const exactRpm = options.limits[exactKey];
        if (exactRpm !== undefined) {
            return { key: exactKey, rpm: exactRpm, scope: "model" };
        }
    }
    const wildcardKey = `${providerID}/*`;
    const wildcardRpm = options.limits[wildcardKey];
    if (wildcardRpm !== undefined) {
        return { key: wildcardKey, rpm: wildcardRpm, scope: "provider" };
    }
    return null;
}

function effectiveLimit(rpm, safetyFactor) {
    const limit = Math.floor(Number(rpm) * safetyFactor);
    return Number.isFinite(limit) && limit > 0 ? limit : 0;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// 桶键（providerID 或 providerID/modelID）-> { hits: number[], chain: Promise }
// 桶按限额来源的 key 隔离：模型级命中时同一 provider 的不同模型互不占用额度。
const state = new Map();

function bucketFor(key) {
    let entry = state.get(key);
    if (!entry) {
        entry = { hits: [], chain: Promise.resolve() };
        state.set(key, entry);
    }
    return entry;
}

function admit(options, providerID, modelID) {
    if (!options.enabled) {
        return Promise.resolve();
    }
    const resolved = resolveLimit(options, providerID, modelID);
    if (!resolved) {
        return Promise.resolve(); // 两级都未配置，零开销放行
    }
    const limit = effectiveLimit(resolved.rpm, options.safetyFactor);
    if (!limit) {
        return Promise.resolve();
    }

    const entry = bucketFor(resolved.key);
    const windowMs = options.windowMs;
    const maxWaitMs = options.maxWaitMs;

    // 串行化：同一桶的并发请求排队进入，避免同时放行
    const run = entry.chain.then(async () => {
        let waited = 0;
        for (; ;) {
            const now = Date.now();
            entry.hits = entry.hits.filter((at) => now - at < windowMs);
            if (entry.hits.length < limit) {
                break;
            }
            const wait = windowMs - (now - entry.hits[0]) + 5;
            if (maxWaitMs > 0 && waited + wait > maxWaitMs) {
                diag(options, {
                    kind: "maxWaitExceeded",
                    key: resolved.key,
                    scope: resolved.scope,
                    waitedMs: waited,
                });
                break;
            }
            diag(options, {
                kind: "throttleWait",
                key: resolved.key,
                scope: resolved.scope,
                limit,
                windowMs,
                waitMs: wait,
            });
            await sleep(wait);
            waited += wait;
        }
        entry.hits.push(Date.now());
    });

    entry.chain = run.then(
        () => undefined,
        () => undefined,
    );
    return run;
}

export default {
    id: "local.provider-throttle",
    setup: async (ctx) => {
        const options = normalizeOptions(ctx.options);

        // 启动记录：REV 用于确认本进程加载的是哪一版。
        diag(options, {
            kind: "setup",
            limits: options.limits,
            windowMs: options.windowMs,
            safetyFactor: options.safetyFactor,
            maxWaitMs: options.maxWaitMs,
            enabled: options.enabled,
        });

        // 每请求触发；入参含 model.{id,providerID,variant} / sessionID / kind / baseURL / headers。
        await ctx.session.hook("model.request", async (input) => {
            try {
                const providerID = input?.model?.providerID;
                const modelID = input?.model?.id;
                if (!providerID) {
                    return; // 读不到 provider 则放行，绝不干扰请求
                }
                const resolved = resolveLimit(options, providerID, modelID);
                diag(options, {
                    kind: "admit",
                    providerID,
                    modelID,
                    scope: resolved ? resolved.scope : "none",
                    key: resolved ? resolved.key : null,
                    sessionID: input?.sessionID,
                });
                await admit(options, providerID, modelID);
            } catch (error) {
                // 绝不能抛错：钩子抛错会失败它拦截的那次请求
                const message = error instanceof Error ? error.message : String(error);
                diag(options, { kind: "hookError", message });
            }
        });
    },
};
