/**
 * U45 批 B1 · 「关于此人的记忆」分页（纯读逻辑，不碰 IO / 模型 / 写盘）。
 *
 * 两个稳定来源合并、按 `at DESC` 排序、`id` 去重：
 *   1. 日记行：`sender` 命中这个人（key / openid / name / persons.aliases/names）；
 *   2. 事实：当前会话层的 facts + 全局层里 `meta.about` 规范化后等于 `key` 的条。
 *      只看结构位 `about`，不用 `src.speaker` 猜（沿用 memory.ts 的「宁漏不误」口径）。
 *
 * 分页块命名 `memories`（不是 `notes`）：029 的 `person.notes` 是主人手写备注，
 * 两者语义不同，不能混用。
 *
 * 本模块只做过滤/合并/切片；`journal` 的 `NOT_INVALIDATED_SQL` 与 `memory` 的
 * `visible` 过滤在各自读接口里已经做过，调用方传进来的就是活数据。
 */
export const MEMORIES_DEFAULT_LIMIT = 20;
export const MEMORIES_MAX_LIMIT = 100;
export const MEMORIES_JOURNAL_SCAN_CAP = 5000;
/** 归属/身份归一：trim、小写、去掉开头的 @、截 64 字符（与 memory.add 的 about 归一一致） */
export function normalizeAbout(value) {
    return String(value ?? '').trim().toLowerCase().replace(/^@+/, '').slice(0, 64);
}
/**
 * 分页参数归一：
 *   · memLimit 默认 20，数字越界 clamp 到 1..100；非数字/空回落默认；
 *   · memOffset 默认 0，负数 clamp 到 0；非数字/空回落默认。
 */
export function normalizeMemPaging(rawLimit, rawOffset) {
    const num = (raw, fallback) => {
        if (raw === null || raw === undefined)
            return fallback;
        const s = String(raw).trim();
        if (!s)
            return fallback;
        const n = Number(s);
        if (!Number.isFinite(n))
            return fallback;
        return Math.trunc(n);
    };
    const lim = num(rawLimit, MEMORIES_DEFAULT_LIMIT);
    const off = num(rawOffset, 0);
    return {
        limit: Math.min(MEMORIES_MAX_LIMIT, Math.max(1, lim)),
        offset: Math.max(0, off),
    };
}
/**
 * U45 B2 抽出：身份集合统一归一（复用 normalizeAbout，别另写一套匹配规则）。
 * key / openid / 显示名 / persons.aliases/names 全走这一份口径。
 */
export function identitySetOf(values = []) {
    const out = new Set();
    const list = Array.isArray(values) ? values : [values];
    for (const v of list) {
        const n = normalizeAbout(v);
        if (n)
            out.add(n);
    }
    return out;
}
/**
 * U45 B2 抽出：日记行是否命中这些人。
 * 与 B1 同口径：跳过作废行（invalidAt/invalid_at > 0），sender 归一后命中集合。
 */
export function journalSenderHit(row, ids) {
    if (!row || !(ids instanceof Set) || !ids.size)
        return false;
    if (Number(row?.invalidAt ?? row?.invalid_at ?? 0) > 0)
        return false;
    const sender = normalizeAbout(row?.sender);
    return Boolean(sender) && ids.has(sender);
}
function factItem(f, scope) {
    return {
        id: String(f?.id || ''),
        at: Number(f?.at) || 0,
        kind: 'fact',
        scope,
        text: String(f?.text ?? ''),
        about: String(f?.about || ''),
    };
}
function journalItem(r) {
    return {
        id: String(r?.id || ''),
        at: Number(r?.at) || 0,
        kind: 'journal',
        chatId: String(r?.chatId ?? r?.chat_id ?? ''),
        sender: String(r?.sender ?? ''),
        role: String(r?.role ?? ''),
        level: String(r?.level ?? ''),
        text: String(r?.text ?? r?.digest ?? ''),
    };
}
/**
 * 合并并分页「关于此人的记忆」。
 *
 * @param {object} opts
 * @param {string} opts.key 人物 key（openid / 归户名）
 * @param {string[]} [opts.identities] sender 可能命中的全部身份（key/openid/name/aliases）
 * @param {{global?: any[], chat?: any[]}} [opts.facts] `memory.listFull()` 的结果
 * @param {any[]} [opts.journalRows] `journal.listChat('', 0)` 的结果（已过滤作废行）
 * @param {number} [opts.limit] 每页条数（默认 20，clamp 1..100）
 * @param {number} [opts.offset] 偏移（默认 0，clamp ≥0）
 * @param {number} [opts.journalCap] 日记单次扫描上限（默认 5000）
 * @returns {{list:any[], total:number, hasMore:boolean, offset:number, limit:number, truncated?:boolean}}
 */
export function listPersonMemories({ key, identities = [], facts = null, journalRows = [], limit = MEMORIES_DEFAULT_LIMIT, offset = 0, journalCap = MEMORIES_JOURNAL_SCAN_CAP, } = {}) {
    const { limit: lim, offset: off } = normalizeMemPaging(limit, offset);
    const keyNorm = normalizeAbout(key);
    /** sender 命中集合：调用方给的身份 + key 本身，统一归一（与 B2 共用 identitySetOf） */
    const ids = identitySetOf([key, ...(Array.isArray(identities) ? identities : [])]);
    const rows = Array.isArray(journalRows) ? journalRows : [];
    const cap = Math.max(1, Math.trunc(Number(journalCap)) || MEMORIES_JOURNAL_SCAN_CAP);
    const truncated = rows.length > cap;
    const scanned = truncated ? rows.slice(0, cap) : rows;
    const merged = [];
    for (const r of scanned) {
        if (!journalSenderHit(r, ids))
            continue;
        merged.push(journalItem(r));
    }
    const fg = Array.isArray(facts?.global) ? facts.global : [];
    const fc = Array.isArray(facts?.chat) ? facts.chat : [];
    for (const f of fc) {
        /** 当前会话层的事实整体属于「本群记忆」，不再按 about 筛（about 可能为空） */
        merged.push(factItem(f, 'chat'));
    }
    for (const f of fg) {
        if (!keyNorm)
            break;
        if (normalizeAbout(f?.about) !== keyNorm)
            continue;
        merged.push(factItem(f, 'global'));
    }
    /** `at DESC`；同时间保持原插入顺序（V8 sort 稳定） */
    merged.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    /** 按 id 去重（保留排序后的第一条） */
    const seen = new Set();
    const deduped = [];
    for (const it of merged) {
        const id = String(it.id || `${it.kind}:${it.at}:${it.text}`);
        if (seen.has(id))
            continue;
        seen.add(id);
        deduped.push({ ...it, id });
    }
    const total = deduped.length;
    const list = deduped.slice(off, off + lim);
    const hasMore = off + list.length < total;
    return {
        list,
        total,
        hasMore,
        offset: off,
        limit: lim,
        ...(truncated ? { truncated: true } : {}),
    };
}
