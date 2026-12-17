/**
 * ToolDebug（U53 批 B4 · 104 子方案 §Q4 / §4.4）
 * =============================================
 *
 * 被动观测宿主工具（`wrapExecute`）与外部 MCP 工具（`guard` pre 记录），
 * 只放进程内环形缓冲 200 条：**不落盘、不进备份、不写审计**。
 * 入参与结果都经过 `redactValue` 脱敏，超过 2048 字符截断并标 `truncated:true`。
 *
 * 默认关：宿主用 `devMode && toolDebug` 作为 `isEnabled()`，关闭时
 * `record()` 一次布尔判断直接短路。主动试跑只允许 `READONLY_RUN_WHITELIST`
 * 里的只读工具，且必须 `confirm === true`、另受 `toolDebugAllowRun` 门控。
 */
import { redactValue as redactCore, redactText } from './redact.js';
/** 环形缓冲上限（条） */
export const TOOLDEBUG_MAX = 200;
/** 单个参数 / 结果预览的最大字符数 */
export const TOOLDEBUG_MAX_CHARS = 2048;
/**
 * 允许主动试跑的只读工具白名单。
 *
 * 只收明确只读、不依赖当轮会话上下文的宿主工具：`roost_tools` / `roost_tool`
 * （`roost-capabilities.ts` 的 `READONLY_METHODS` 把关）、`roost_status`、
 * `roost_delivery`。`memory_search` 依赖空会话语义、待验证后再放行；
 * `qq_send` / `memory_note` 等写工具一律不在名单里。
 */
export const READONLY_RUN_WHITELIST = Object.freeze([
    'roost_tools',
    'roost_tool',
    'roost_status',
    'roost_delivery',
]);
/** 沿用仓内既有脱敏口径（`redact.ts`：SENSITIVE_KEY + 文本正则 + 已知密钥） */
export function redactValue(value) {
    return redactCore(value);
}
function serialize(value) {
    if (typeof value === 'string')
        return value;
    try {
        const s = JSON.stringify(value);
        return s === undefined ? String(value) : s;
    }
    catch {
        return String(value);
    }
}
function clipText(text) {
    const s = String(text ?? '');
    const bytes = Buffer.byteLength(s, 'utf8');
    if (s.length <= TOOLDEBUG_MAX_CHARS) {
        return { text: s, truncated: false, bytes };
    }
    return { text: s.slice(0, TOOLDEBUG_MAX_CHARS), truncated: true, bytes };
}
/**
 * 归一化一条记录（脱敏 + 截断 + 形状收敛）。
 *
 * §4.4 形状：`{at, name, source, phase, callId, sessionId, chatId, bucket, args,
 * ms, ok, resultPreview, resultBytes, truncated, error, resultKnown}`。
 * `source:'mcp'` 或 `phase:'pre'` 时 `ms/ok/resultPreview` 缺省、`resultKnown:false`。
 */
export function normalizeEntry(raw = {}) {
    const source = raw?.source === 'mcp' || raw?.source === 'panel' ? raw.source : 'host';
    const phase = raw?.phase === 'pre' ? 'pre' : 'done';
    const pre = source === 'mcp' || phase === 'pre';
    let truncated = raw?.truncated === true;
    /** 入参：先脱敏再序列化，超 2048 字符截成字符串并标 truncated */
    let args = redactValue(raw?.args === undefined ? null : raw.args);
    const argsText = serialize(args);
    if (argsText.length > TOOLDEBUG_MAX_CHARS) {
        args = argsText.slice(0, TOOLDEBUG_MAX_CHARS);
        truncated = true;
    }
    let resultPreview = '';
    let resultBytes = 0;
    if (!pre) {
        if (Object.prototype.hasOwnProperty.call(raw || {}, 'result') && raw.result !== undefined) {
            const safe = redactValue(raw.result);
            const full = serialize(safe);
            const clipped = clipText(full);
            resultPreview = clipped.text;
            resultBytes = clipped.bytes;
            if (clipped.truncated)
                truncated = true;
        }
        else if (raw?.resultPreview !== undefined) {
            const full = redactText(String(raw.resultPreview));
            resultBytes = Number.isFinite(Number(raw.resultBytes)) && Number(raw.resultBytes) > 0
                ? Number(raw.resultBytes)
                : Buffer.byteLength(full, 'utf8');
            if (full.length > TOOLDEBUG_MAX_CHARS) {
                resultPreview = full.slice(0, TOOLDEBUG_MAX_CHARS);
                truncated = true;
            }
            else {
                resultPreview = full;
            }
        }
    }
    const base = {
        at: Number.isFinite(Number(raw?.at)) && Number(raw.at) > 0 ? Number(raw.at) : Date.now(),
        name: String(raw?.name ?? ''),
        source,
        phase,
        callId: String(raw?.callId ?? ''),
        sessionId: String(raw?.sessionId ?? ''),
        chatId: String(raw?.chatId ?? ''),
        bucket: String(raw?.bucket ?? ''),
        args,
        truncated,
        error: pre ? '' : String(raw?.error ?? ''),
        resultKnown: pre ? false : raw?.resultKnown !== false,
    };
    if (!pre) {
        const ms = Number(raw?.ms);
        base.ms = Number.isFinite(ms) && ms >= 0 ? Math.round(ms) : 0;
        base.ok = raw?.ok !== false;
        base.resultPreview = resultPreview;
        base.resultBytes = resultBytes;
    }
    return base;
}
/** 一条记录的简短文本形式（面板 / 日志用） */
export function formatEntry(entry) {
    if (!entry || typeof entry !== 'object')
        return '';
    const bits = [];
    try {
        bits.push(new Date(Number(entry.at) || 0).toISOString());
    }
    catch {
        bits.push(String(entry.at ?? ''));
    }
    bits.push(String(entry.name || ''));
    bits.push(`${entry.source || 'host'}/${entry.phase || 'done'}`);
    if (entry.ms !== undefined)
        bits.push(`${Number(entry.ms) || 0}ms`);
    if (entry.ok !== undefined)
        bits.push(entry.ok ? 'ok' : 'fail');
    if (entry.error)
        bits.push(`error=${entry.error}`);
    if (entry.truncated)
        bits.push('[truncated]');
    if (entry.resultKnown === false)
        bits.push('pre');
    return bits.join(' ');
}
/** 校验参数是否符合扁平参数表（`tools.ts` 的 `toJsonSchema` 口径） */
export function validateArgsAgainstParams(params, args) {
    if (!params || typeof params !== 'object')
        return '';
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    for (const k of Object.keys(a)) {
        if (!Object.prototype.hasOwnProperty.call(params, k))
            return `不认识的参数：${k}`;
    }
    for (const [k, spec] of Object.entries(params)) {
        const v = a[k];
        const missing = v === undefined || v === null;
        if (spec?.required && missing)
            return `缺必填参数：${k}`;
        if (missing)
            continue;
        const type = String(spec?.type || '');
        if (type === 'string' && typeof v !== 'string')
            return `参数 ${k} 应为 string`;
        if (type === 'number' && (typeof v !== 'number' || !Number.isFinite(v)))
            return `参数 ${k} 应为 number`;
        if (type === 'boolean' && typeof v !== 'boolean')
            return `参数 ${k} 应为 boolean`;
        if (type === 'object' && (typeof v !== 'object' || Array.isArray(v)))
            return `参数 ${k} 应为 object`;
        if (type === 'array' && !Array.isArray(v))
            return `参数 ${k} 应为 array`;
        if (Array.isArray(spec?.enum) && !spec.enum.includes(v))
            return `参数 ${k} 不在可选值里`;
    }
    return '';
}
export function isReadonlyTool(name) {
    return READONLY_RUN_WHITELIST.includes(String(name ?? '').trim());
}
/**
 * 主动试跑请求校验：顺序为
 *   name 缺失/非法 → `bad_args`；不在白名单 → `not_readonly`；
 *   `confirm !== true` → `needs_confirm`；参数不合参数表 → `bad_args`。
 */
export function validateRunRequest(input = {}) {
    const name = String(input?.name ?? '').trim();
    if (!name)
        return { ok: false, reason: 'bad_args', message: '缺少工具名 name' };
    if (!isReadonlyTool(name)) {
        return { ok: false, reason: 'not_readonly', message: `${name} 不在只读试跑白名单里` };
    }
    if (input?.confirm !== true) {
        return { ok: false, reason: 'needs_confirm', message: '试跑需要显式 confirm: true' };
    }
    const rawArgs = input?.args;
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return { ok: false, reason: 'bad_args', message: 'args 必须是对象' };
    }
    const args = rawArgs || {};
    const bad = validateArgsAgainstParams(input?.params, args);
    if (bad)
        return { ok: false, reason: 'bad_args', message: bad };
    return { ok: true, name, args };
}
/**
 * 创建一个 ToolDebug 实例（独立环形缓冲 + 已观测工具定义表）。
 *
 * @param {object} [opts]
 * @param {() => boolean} [opts.isEnabled] 关闭时 `record` 直接短路
 */
export function createToolDebug(opts = {}) {
    const ring = [];
    const defs = new Map();
    const enabled = () => (typeof opts?.isEnabled === 'function' ? opts.isEnabled() === true : true);
    const matches = (e, filter = {}) => {
        if (filter.name !== undefined && filter.name !== null && String(filter.name) !== '') {
            if (!String(e?.name ?? '').includes(String(filter.name)))
                return false;
        }
        if (filter.sessionId !== undefined && filter.sessionId !== null && String(filter.sessionId) !== '') {
            if (!String(e?.sessionId ?? '').includes(String(filter.sessionId)))
                return false;
        }
        if (typeof filter.ok === 'boolean') {
            if (e?.ok !== filter.ok)
                return false;
        }
        return true;
    };
    const db = {
        enabled,
        /** 记录一条（关闭时短路返回 null） */
        record(raw = {}) {
            if (!enabled())
                return null;
            const entry = normalizeEntry(raw);
            ring.push(entry);
            while (ring.length > TOOLDEBUG_MAX)
                ring.shift();
            return entry;
        },
        /** 记录一条宿主工具完成记录（`wrapExecute` recorder 入口） */
        recordHost(raw = {}) {
            return db.record({ ...raw, source: 'host', phase: 'done' });
        },
        /** `wrapExecute` 外挂的 recorder 对象：同时登记工具定义供 `run` 试跑 */
        registerDef(def) {
            try {
                if (def && typeof def === 'object' && typeof def.name === 'string' && typeof def.execute === 'function') {
                    defs.set(def.name, def);
                }
            }
            catch { /* 登记失败不影响工具本身 */ }
        },
        getDef(name) {
            return defs.get(String(name ?? '')) || null;
        },
        query(filter = {}) {
            const f = filter && typeof filter === 'object' ? filter : {};
            const limRaw = Number(f.limit);
            const lim = Number.isFinite(limRaw) && limRaw > 0
                ? Math.min(Math.floor(limRaw), TOOLDEBUG_MAX)
                : 50;
            const out = [];
            for (let i = ring.length - 1; i >= 0; i -= 1) {
                if (!matches(ring[i], f))
                    continue;
                out.push(ring[i]);
                if (out.length >= lim)
                    break;
            }
            return out;
        },
        count(filter = {}) {
            const f = filter && typeof filter === 'object' ? filter : {};
            let n = 0;
            for (const e of ring)
                if (matches(e, f))
                    n += 1;
            return n;
        },
        clear() {
            const n = ring.length;
            ring.length = 0;
            return n;
        },
        formatEntry,
    };
    return db;
}
/** 默认实例：模块级导出直接操作它（单测 / 纯逻辑调用） */
const defaultDb = createToolDebug({ isEnabled: () => true });
export function record(entry) {
    return defaultDb.record(entry);
}
export function query(filter = {}) {
    return defaultDb.query(filter);
}
export function clear() {
    return defaultDb.clear();
}
