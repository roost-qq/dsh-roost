/**
 * 各服务的「最近一次调用结果」。
 *
 * 为什么需要：面板上「语音已启用」只说明**配置填了**，不说明服务在不在。
 * 用户配好 TTS 或向量后每次调用都失败，只能翻日志猜原因——这一层就是把
 * 「最近一次成功没有、错在哪、什么时候」攒成一个形状稳定的对象给面板。
 *
 * 边界（刻意不做的事）：
 *   · **不落盘**：进程重启清零是正确语义，别再造一份要跨版本迁移的持久状态；
 *   · 不做趋势、不做告警、不做重试——那是服务治理，不是这里的活；
 *   · key 是有限枚举（tts / image / embed），Map 不会涨。
 *
 * 已有先例不要重复埋：`tts.js` 自己有 `lastFail`（60 秒冷却），
 * `memory.vector.status` 已返回 `lastError/lastErrorAt`——这里只把它们
 * 对齐成同一形状，不新建第二套判断。
 */
/** key → { at, ok, code, message } */
const rows = new Map();
/** 错误摘要的上限：面板只显示一行，长堆栈没有意义，还会把状态接口撑大 */
const MAX_MESSAGE = 200;
const MAX_KEYS = 32;
/**
 * 记一次调用结果。
 *
 * @param {string} key 服务标识（`tts` / `image` / `embed`）
 * @param {{ok:boolean, code?:string, message?:string, at?:number}} r
 */
export function recordCall(key, r = {}) {
    const k = String(key || '').trim();
    if (!k)
        return;
    /** 超过上限就先丢最旧的一条，避免有 bug 的调用方把 key 撑爆 */
    if (!rows.has(k) && rows.size >= MAX_KEYS) {
        let oldestKey = null;
        let oldestAt = Infinity;
        for (const [kk, v] of rows)
            if (v.at < oldestAt) {
                oldestAt = v.at;
                oldestKey = kk;
            }
        if (oldestKey)
            rows.delete(oldestKey);
    }
    rows.set(k, {
        at: Number(r.at) || Date.now(),
        ok: r.ok === true,
        code: String(r.code || ''),
        message: String(r.message || '').slice(0, MAX_MESSAGE),
    });
}
/** 某个服务最近一次结果；没有调用过返回 null */
export function callStatus(key) {
    return rows.get(String(key || '').trim()) || null;
}
/** 全量快照（面板一次拿全，少一次往返） */
export function healthSnapshot() {
    return Object.fromEntries(rows);
}
/** 测试与「换机器人」用：清空 */
export function resetHealth() {
    rows.clear();
}
