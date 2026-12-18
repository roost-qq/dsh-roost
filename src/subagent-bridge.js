/**
 * F1 批 1：子智能体委派桥（纯逻辑，零 host/tools/全局状态/第三方依赖）。
 *
 * 这里的函数只做校验、归一化、超时计算、结果提取、截断、哈希与审计摘要；
 * 不调用 DSH 宿主、不注册工具、不读写文件、不创建定时器。批 2 的
 * `subagent-tools.ts` / `host.ts` 接线直接复用本模块的纯函数。
 *
 * 契约依据：`handoff/142-f1-subagent-delegation-precheck/子方案.md`
 * §3.1–3.11、§3.7 配置默认值、§3.11 失败映射表。
 */
import { createHash } from 'node:crypto';
/* ------------------------------------------------------------------ */
/* 错误码与常量                                                        */
/* ------------------------------------------------------------------ */
export const SUBAGENT_DISABLED = 'SUBAGENT_DISABLED';
export const SUBAGENT_UNAVAILABLE = 'SUBAGENT_UNAVAILABLE';
export const FORBIDDEN = 'FORBIDDEN';
export const HOST_UNAVAILABLE = 'HOST_UNAVAILABLE';
export const INVALID_TASK = 'INVALID_TASK';
export const BUSY = 'BUSY';
export const DUPLICATE = 'DUPLICATE';
export const LIMIT_REACHED = 'LIMIT_REACHED';
export const DEPTH_EXCEEDED = 'DEPTH_EXCEEDED';
export const TIMEOUT = 'TIMEOUT';
export const ABORTED = 'ABORTED';
export const EMPTY_OUTPUT = 'EMPTY_OUTPUT';
export const INCOMPLETE = 'INCOMPLETE';
export const START_FAILED = 'START_FAILED';
export const SUBAGENT_ERROR_CODES = Object.freeze({
    SUBAGENT_DISABLED,
    SUBAGENT_UNAVAILABLE,
    FORBIDDEN,
    HOST_UNAVAILABLE,
    INVALID_TASK,
    BUSY,
    DUPLICATE,
    LIMIT_REACHED,
    DEPTH_EXCEEDED,
    TIMEOUT,
    ABORTED,
    EMPTY_OUTPUT,
    INCOMPLETE,
    START_FAILED,
});
/**
 * 宿主默认工具面里必须从 QQ agent 显式 deny 的原始子代理工具名。
 * 批 2 用 `planDenyTools` 过滤后再并进 deny；名字不存在时被过滤掉。
 */
export const RAW_SUBAGENT_DENY = Object.freeze(['subagent', 'subagent_fork']);
/** `chat.subagent` 的默认块（与 `DEFAULTS.chat.subagent` 同源同值） */
export const DEFAULT_SUBAGENT_CFG = Object.freeze({
    enabled: false,
    agentPreset: 'roost-subagent',
    timeoutSec: 120,
    maxPerTurn: 2,
    resultMaxChars: 4000,
    maxTaskChars: 8000,
    allowInGroup: false,
});
/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */
/** 统一失败形状：`{ ok:false, code, message, ms }`（ms 恒有定义） */
export function fail(code, message, ms) {
    const n = Number(ms);
    return {
        ok: false,
        code: String(code),
        message: String(message ?? ''),
        ms: Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0,
    };
}
function boolOf(v, d) {
    if (typeof v === 'boolean')
        return v;
    if (typeof v !== 'string')
        return d;
    const s = v.trim().toLowerCase();
    if (s === 'true')
        return true;
    if (s === 'false')
        return false;
    return d;
}
function intOf(v, d, lo, hi) {
    if (typeof v === 'number' && !Number.isFinite(v))
        return d;
    if (typeof v !== 'number' && typeof v !== 'string')
        return d;
    if (typeof v === 'string' && v.trim() === '')
        return d;
    const n = Number(v);
    if (!Number.isFinite(n))
        return d;
    return Math.min(hi, Math.max(lo, Math.round(n)));
}
function finitePositive(v, d) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : d;
}
/* ------------------------------------------------------------------ */
/* 配置归一化                                                          */
/* ------------------------------------------------------------------ */
/** 安全 id 语义：首字符字母数字，后续可带 `.` `_` `-`，最长 64（同 config 的 botId 口径） */
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DEFAULT_PRESET = DEFAULT_SUBAGENT_CFG.agentPreset;
/**
 * `chat.subagent` 的读盘/存盘归一化。
 *
 * - 不修改入参，返回一份只含已知键的新对象；
 * - 布尔只认真布尔与 `'true'`/`'false'`（去空白、忽略大小写），其余回落默认；
 * - 数值越界夹紧，非数字/空串/NaN 回落默认并取整；
 * - `agentPreset` 只接受安全 id 语义，空/非法回落 `roost-subagent`；
 * - 全部默认值 fail-closed（`enabled:false`、`allowInGroup:false`）。
 */
export function normalizeChatSubagent(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const presetRaw = typeof src.agentPreset === 'string' ? src.agentPreset.trim() : '';
    return {
        enabled: boolOf(src.enabled, DEFAULT_SUBAGENT_CFG.enabled),
        agentPreset: SAFE_ID_RE.test(presetRaw) ? presetRaw : DEFAULT_PRESET,
        timeoutSec: intOf(src.timeoutSec, DEFAULT_SUBAGENT_CFG.timeoutSec, 10, 600),
        maxPerTurn: intOf(src.maxPerTurn, DEFAULT_SUBAGENT_CFG.maxPerTurn, 1, 4),
        resultMaxChars: intOf(src.resultMaxChars, DEFAULT_SUBAGENT_CFG.resultMaxChars, 200, 16000),
        maxTaskChars: intOf(src.maxTaskChars, DEFAULT_SUBAGENT_CFG.maxTaskChars, 500, 16000),
        allowInGroup: boolOf(src.allowInGroup, DEFAULT_SUBAGENT_CFG.allowInGroup),
    };
}
/* ------------------------------------------------------------------ */
/* 任务校验 / 超时 / 权限门                                            */
/* ------------------------------------------------------------------ */
/**
 * 校验 task：必须是非空字符串；trim 后长度 1..max（不静默截断，超长拒绝）。
 * 成功返回 `{ ok:true, task: trimmed }`。
 */
export function validateSubagentTask(task, maxTaskChars) {
    const max = Number.isFinite(Number(maxTaskChars)) && Number(maxTaskChars) > 0
        ? Math.floor(Number(maxTaskChars))
        : DEFAULT_SUBAGENT_CFG.maxTaskChars;
    if (typeof task !== 'string') {
        return fail(INVALID_TASK, '任务说明必须是文本');
    }
    const trimmed = task.trim();
    if (!trimmed) {
        return fail(INVALID_TASK, '任务说明不能为空');
    }
    if (trimmed.length > max) {
        return fail(INVALID_TASK, `任务说明过长（${trimmed.length} 字，上限 ${max} 字），请精简后重试`);
    }
    return { ok: true, task: trimmed };
}
/**
 * 计算单次委派等待上限（毫秒，纯计算）。
 *
 * 1. `timeoutSec` 先夹 10..600 秒（默认 120）；
 * 2. 再受父轮预算夹紧：`longTask` 开启用其 `idleSec`（默认 300），否则用
 *    `chat.turnTimeoutSec`（默认 150）；上限 = `Math.max(10, budgetSec - 10)` 秒，
 *    避免父轮定时器先截断、子级变孤儿。
 */
export function computeDelegateTimeoutMs(opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    const timeoutSec = intOf(o.timeoutSec, DEFAULT_SUBAGENT_CFG.timeoutSec, 10, 600);
    const chat = o.chat && typeof o.chat === 'object' ? o.chat : {};
    const explicitLong = o.longTask && typeof o.longTask === 'object' ? o.longTask : null;
    const lt = explicitLong || (chat.longTask && typeof chat.longTask === 'object' ? chat.longTask : {});
    const longEnabled = boolOf(lt.enabled, false);
    const budgetSec = longEnabled
        ? finitePositive(lt.idleSec, 300)
        : finitePositive(chat.turnTimeoutSec, 150);
    const capSec = Math.max(10, budgetSec - 10);
    return Math.round(Math.min(timeoutSec, capSec) * 1000);
}
/**
 * 权限/开关/会话类型门（fail-closed）。
 * - 未启用 → `SUBAGENT_DISABLED`；
 * - 非 owner、群聊且未允许、或既非 c2c 也非 group → `FORBIDDEN`。
 */
export function checkDelegateAllowed(opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    if (o.enabled !== true) {
        return fail(SUBAGENT_DISABLED, '子智能体委派未开启');
    }
    if (o.bucket !== 'owner') {
        return fail(FORBIDDEN, '子智能体委派仅主人私聊可用');
    }
    if (o.kind === 'group') {
        if (!o.allowInGroup) {
            return fail(FORBIDDEN, '子智能体委派默认仅主人私聊可用（群聊需在配置中开启 allowInGroup）');
        }
    }
    else if (o.kind !== 'c2c') {
        return fail(FORBIDDEN, '子智能体委派仅支持私聊或群聊会话');
    }
    return { ok: true };
}
/* ------------------------------------------------------------------ */
/* 结果提取 / 截断                                                     */
/* ------------------------------------------------------------------ */
function textBlocksOf(output) {
    if (typeof output === 'string')
        return [output];
    if (Array.isArray(output)) {
        return output
            .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text);
    }
    if (output && typeof output === 'object' && output.type === 'text' && typeof output.text === 'string') {
        return [output.text];
    }
    return [];
}
function joinTextBlocks(blocks) {
    return blocks
        .filter((t) => typeof t === 'string' && t.trim().length > 0)
        .join('\n');
}
/**
 * 从宿主结果里提取可回传的文本。
 *
 * - 只取 `output` 中 `type==='text'` 且 `text` 为字符串的块（`\n` 拼接，丢弃空白块），
 *   忽略 `reasoning`/`tool-call`/`image` 等；
 * - 兼容字符串、数组、`{ output }` 对象；
 * - 对象 `stopReason !== 'completed'` → `INCOMPLETE`（不返回部分正文）；
 * - 无 text 块 → `EMPTY_OUTPUT`；`error` 字段绝不当成功输出。
 */
export function extractSubagentResultText(result) {
    if (typeof result === 'string') {
        return result.trim()
            ? { ok: true, text: result }
            : fail(EMPTY_OUTPUT, '子任务没有返回文本');
    }
    if (Array.isArray(result)) {
        const text = joinTextBlocks(textBlocksOf(result));
        return text
            ? { ok: true, text }
            : fail(EMPTY_OUTPUT, '子任务没有返回文本');
    }
    if (!result || typeof result !== 'object') {
        return fail(EMPTY_OUTPUT, '子任务没有返回文本');
    }
    if (result.stopReason !== undefined && result.stopReason !== 'completed') {
        return fail(INCOMPLETE, `子任务未完成（${String(result.stopReason)}）`);
    }
    const hasOutput = result.output !== undefined && result.output !== null;
    const text = hasOutput
        ? joinTextBlocks(textBlocksOf(result.output))
        : (result.type === 'text' && typeof result.text === 'string' ? joinTextBlocks([result.text]) : '');
    if (text)
        return { ok: true, text };
    if (result.error !== undefined && result.error !== null) {
        return fail(INCOMPLETE, '子任务返回错误，未产出可用文本');
    }
    return fail(EMPTY_OUTPUT, '子任务没有返回文本');
}
/**
 * 结果截断：超长截到 `maxChars` 并附 `\n…（已截断，原 N 字）`。
 * 返回 `{ text, chars, truncated }`，其中 `chars === text.length`（截断后长度）。
 */
export function truncateSubagentResult(text, maxChars) {
    const s = typeof text === 'string' ? text : String(text ?? '');
    const max = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 0
        ? Math.floor(Number(maxChars))
        : DEFAULT_SUBAGENT_CFG.resultMaxChars;
    if (s.length <= max) {
        return { text: s, chars: s.length, truncated: false };
    }
    const out = `${s.slice(0, max)}\n…（已截断，原 ${s.length} 字）`;
    return { text: out, chars: out.length, truncated: true };
}
/* ------------------------------------------------------------------ */
/* 哈希 / 审计 / 返回形状                                              */
/* ------------------------------------------------------------------ */
/** 同轮重复拦截用：`sha256(task.trim())` 的十六进制串 */
export function subagentTaskHash(task) {
    return createHash('sha256').update(String(task ?? '').trim(), 'utf8').digest('hex');
}
function sanitizeToken(v) {
    return String(v ?? '').replace(/\s+/g, '_').slice(0, 80);
}
function sanitizeLabel(v) {
    return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
}
/**
 * 审计 note：只含 `ok/stop/id8/label(≤40)/ms/code`，**不含 task/result 正文**。
 * 只从传入对象挑白名单字段，其余键（task/result/text/error…）一概不读。
 */
export function subagentAuditNote(attempt) {
    const a = attempt && typeof attempt === 'object' ? attempt : {};
    const ok = a.ok === true || a.ok === 1 || a.ok === '1' || a.ok === 'true';
    const parts = [`ok=${ok ? 1 : 0}`];
    const stop = a.stop ?? a.stopReason;
    if (stop !== undefined && stop !== null && String(stop).trim()) {
        parts.push(`stop=${sanitizeToken(stop)}`);
    }
    const rawId = a.id8 ?? a.childId ?? a.id;
    if (rawId !== undefined && rawId !== null && String(rawId).trim()) {
        parts.push(`id=${sanitizeToken(rawId).slice(0, 8)}`);
    }
    const label = sanitizeLabel(a.label);
    if (label)
        parts.push(`label=${label}`);
    const ms = Number(a.ms);
    if (Number.isFinite(ms))
        parts.push(`ms=${Math.max(0, Math.round(ms))}`);
    if (a.code !== undefined && a.code !== null && String(a.code).trim()) {
        parts.push(`code=${sanitizeToken(a.code)}`);
    }
    return parts.join(' ');
}
/**
 * 构造回传父轮模型的最终形状（§3.2）：
 * - 成功：`{ ok:true, text, childId, name, stopReason:'completed', ms }`
 * - 失败：`{ ok:false, code, message, ms, name?, childId? }`
 * 所有键都有定义，不含 `undefined`。
 */
export function resultToParent(input) {
    const v = input && typeof input === 'object' ? input : {};
    const msN = Number(v.ms);
    const ms = Number.isFinite(msN) ? Math.max(0, Math.round(msN)) : 0;
    if (v.ok === true) {
        return {
            ok: true,
            text: String(v.text ?? ''),
            childId: String(v.childId ?? ''),
            name: String(v.name ?? ''),
            stopReason: 'completed',
            ms,
        };
    }
    const out = {
        ok: false,
        code: String(v.code || START_FAILED),
        message: String(v.message ?? ''),
        ms,
    };
    if (typeof v.name === 'string' && v.name)
        out.name = v.name;
    if (typeof v.childId === 'string' && v.childId)
        out.childId = v.childId;
    return out;
}
/**
 * 宿主 `SubagentError` / 启动异常映射为统一失败形状（§3.11）。
 * 已知码按表归类；未知码统一 `START_FAILED`，原码与原因短摘保留在 message 便于排障。
 */
export function mapHostError(err) {
    const code = err && typeof err === 'object' ? String(err.code ?? '') : '';
    const rawMsg = err && typeof err === 'object' && err.message !== undefined
        ? String(err.message)
        : String(err ?? '');
    const shortMsg = rawMsg.replace(/\s+/g, ' ').trim().slice(0, 160);
    const suffix = shortMsg ? `：${shortMsg}` : '';
    if (code === 'DEPTH_EXCEEDED') {
        return fail(DEPTH_EXCEEDED, `子智能体嵌套深度超限${suffix}`);
    }
    if (code === 'ACTIVATION_LIMIT_REACHED') {
        return fail(LIMIT_REACHED, `子智能体并发容量已满${suffix}`);
    }
    const reason = code ? `${code}${suffix}` : (shortMsg || '未知错误');
    return fail(START_FAILED, `子任务启动失败（${reason}）`);
}
