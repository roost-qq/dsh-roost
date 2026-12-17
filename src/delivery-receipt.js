/**
 * 投递回执纯函数（U15 批 A）：发送结果分类、attemptId 生成、在途标记读写/恢复。
 *
 * 纯逻辑、零 I/O、无配置——四条主动链共用同一口径（at-most-once：宁可极少数
 * 崩溃窗口下漏一条，不接受重复发一条）。落盘由调用方紧接着做（WAL 语义）。
 */
/**
 * 明确未发出去的错误码白名单（来自 `channel.ts` 的来源码）。
 * 白名单外一律按 `unknown`（保守：宁可不重试，也不把可能已发的当失败重发）。
 */
export const DEFINITE_CODES = new Set(['disabled', 'quota', 'rate', 'no-authz', 'bad-request']);
/**
 * 把 `sendOut` / `channel.send` 的返回值分成五类：
 *   · `sent`     平台已受理（ok 且未进审核）
 *   · `review`   已提交待审核（ok && pending，不算送达也不算失败）
 *   · `dry`      试运行拦下（dryRun）
 *   · `definite` 明确未发（去重跳过、白名单错误码等）
 *   · `unknown`  其余失败/空值（网络、无码异常、超时）——默认落这里
 *
 * @param {any} r 发送返回值
 * @returns {'sent'|'review'|'dry'|'definite'|'unknown'}
 */
export function classifySendResult(r) {
    if (!r || typeof r !== 'object')
        return 'unknown';
    if (r.dryRun === true)
        return 'dry';
    if (r.ok && r.pending)
        return 'review';
    if (r.skipped)
        return 'definite';
    if (r.ok && !r.pending)
        return 'sent';
    if (!r.ok && (r.network || !DEFINITE_CODES.has(r.code)))
        return 'unknown';
    return 'definite';
}
/**
 * 生成幂等键：`<kind>:<target 截 16>:<at base36>:<rand 4 位>`。
 * 同轮多段取 `${id}:${seg}`。不用内容哈希：正文是发送前现生成的，重启后换一句。
 *
 * @param {string} kind 链类型（purpose/speakup/awake/wakeup/rem）
 * @param {string} target 目标会话/对象
 * @param {number} at 计划时刻（毫秒）
 * @param {string} [rand] 指定随机后缀（测试用）；省略则随机取 4 位
 * @returns {string}
 */
export function newAttemptId(kind, target, at = Date.now(), rand = '') {
    const k = String(kind ?? '').slice(0, 16) || 'msg';
    const t = String(target ?? '').slice(0, 16);
    const ts = Math.max(0, Math.floor(Number(at) || 0)).toString(36);
    let r = String(rand ?? '').replace(/[^0-9a-z]/gi, '').toLowerCase();
    if (r.length < 4) {
        r += Math.random().toString(36).slice(2).replace(/[^0-9a-z]/g, '');
    }
    r = r.slice(0, 4).padEnd(4, '0');
    return `${k}:${t}:${ts}:${r}`;
}
/** 原地写入在途标记；调用方紧接着落盘。 */
export function markInflight(state, attempt) {
    if (!state || typeof state !== 'object')
        return state;
    state.inflight = attempt;
    return state;
}
/** 删除在途标记；与成功/失败记账同一个 save。 */
export function clearInflight(state) {
    if (!state || typeof state !== 'object')
        return state;
    delete state.inflight;
    return state;
}
/**
 * 取出并清掉在途标记（不改别的字段），由调用链按各自规则顺延。
 * 无标记 → `{ recovered:false, at:0, id:'' }`。
 *
 * @param {any} state 状态对象（原地修改）
 * @param {{now?:number}} [opts]
 * @returns {{recovered:boolean, at:number, id:string}}
 */
export function recoverInflight(state, { now } = {}) {
    const cur = state && typeof state === 'object' ? state.inflight : null;
    if (!cur || typeof cur !== 'object')
        return { recovered: false, at: 0, id: '' };
    delete state.inflight;
    return {
        recovered: true,
        at: Number(cur.at) || 0,
        id: String(cur.id ?? ''),
    };
}
