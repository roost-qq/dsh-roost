/**
 * 把主人最近说的话增量写进 autotelic 观察层（每分钟一次）。
 *
 * 为什么要独立成模块：去重窗口必须盖住「两天窗口 × 群密度」。以前在 host.js 里
 * 每次同步都用 `autotelicObserve.list({ limit: 60 })` 重建 Set——窗口一旦超过
 * 60 条，先写进去的 key 被挤出去，下一轮就把整窗再写一遍（对方实测 4656 条
 * 的窗口三轮写了 13968 条）。这里改成进程内持久的滑动 seen 集合，上限默认
 * 6 万，超过才从队头淘汰。
 *
 * 216：观察按房间隔离——每条 append 带 journal 行所属 chatId；去重 key 含 chatId
 * （跨群同文不互相去重）；无 chatId 的行跳过；只同步允许的房间（非主人私聊、
 * 口径未知/不允许的群保守跳过并只 warn 一次）。
 *
 * 不改消息主流程：只在自驱心跳里拉 journal，落盘由观察层自己的缓冲负责。
 */
import { normalizeObserveChatId } from './autotelic-observe.js';
/** 去重写 observe key：含 chatId，跨群同文不互相去重（text 截前 40 字） */
function keyOf(row) {
    const cid = normalizeObserveChatId(row?.chatId);
    return `${cid}|${Number(row?.ts ?? row?.at) || 0}|${String(row?.text || '').slice(0, 40)}`;
}
/**
 * @param {object} o
 * @param {{listChat:(id:string, n:number)=>Array}} o.journal
 * @param {{list:(o:object)=>Array, append:(o:object)=>*, observeCorrection?:(s:string,o:object)=>*, flush?:()=>void}} o.observe
 * @param {()=>string} o.ownerId
 * @param {(chatId:string)=>boolean|{allowed?:boolean, ok?:boolean, reason?:string, unknown?:boolean}} [o.isChatAllowed]
 *   房间允许判定（宿主注入：主人私聊允许；群按 group 配置口径；口径未知保守跳过）
 * @param {(s:string)=>void} [o.log]
 * @param {number} [o.limit]   seen 上限，默认 6 万
 * @param {number} [o.window]  每轮从 journal 拉多少条，默认 20
 */
export function createChatObserveSync({ journal, observe, ownerId, isChatAllowed = null, log = () => { }, limit = 60_000, window = 20, } = {}) {
    const cap = Math.max(1, Number(limit) || 60_000);
    const seen = [];
    const seenSet = new Set();
    const warned = new Set();
    let primed = false;
    function warnOnce(key, message) {
        if (warned.has(key))
            return;
        warned.add(key);
        log(message);
    }
    function markSeen(key) {
        if (seenSet.has(key))
            return false;
        seenSet.add(key);
        seen.push(key);
        if (seen.length > cap) {
            for (const old of seen.splice(0, seen.length - cap))
                seenSet.delete(old);
        }
        return true;
    }
    /** 房间允许判定：无 chatId 一律不允许；未注入判定时只放行主人私聊，其它保守跳过 */
    function roomAllowed(chatId) {
        const cid = normalizeObserveChatId(chatId);
        if (!cid)
            return { allowed: false, reason: '缺少 chatId' };
        if (typeof isChatAllowed === 'function') {
            try {
                const r = isChatAllowed(cid);
                if (r === true)
                    return { allowed: true, reason: '' };
                if (r && typeof r === 'object') {
                    const ok = r.allowed === true || r.ok === true;
                    return { allowed: ok, reason: String(r.reason ?? r.why ?? (ok ? '' : '房间不在允许范围')) };
                }
                return { allowed: false, reason: '房间允许判定未返回明确结果' };
            }
            catch (e) {
                return { allowed: false, reason: `房间允许判定出错：${e?.message || e}` };
            }
        }
        const owner = String(ownerId?.() || '').trim();
        if (owner && (cid === owner || cid === `private:${owner}`))
            return { allowed: true, reason: '' };
        if (cid.startsWith('private:'))
            return { allowed: false, reason: '非主人私聊' };
        return { allowed: false, reason: '无房间允许口径（未注入判定），保守跳过' };
    }
    return {
        /**
         * 跑一轮同步。返回本轮新写的条数。
         * 第一次调用先把观察层已有的 key 全量纳入 seen——进程重启后不该把
         * 之前写过的聊天再写一遍（相当于把磁盘状态当去重基线）。
         */
        collect() {
            try {
                if (!primed) {
                    primed = true;
                    for (const row of observe.list({ limit: cap }))
                        markSeen(keyOf(row));
                }
                const owner = String(ownerId?.() || '').trim();
                if (!owner)
                    return 0;
                const rows = journal.listChat(owner, window) || [];
                let written = 0;
                for (const row of rows) {
                    const role = String(row?.role || '');
                    if (role !== 'user' && role !== 'member' && role !== 'bot')
                        continue;
                    const text = String(row?.text || row?.digest || '').replace(/\s+/g, ' ').trim();
                    if (!text)
                        continue;
                    const chatId = normalizeObserveChatId(row?.chatId);
                    if (!chatId) {
                        warnOnce('no-chat', '观察同步跳过无 chatId 的聊天行（旧行不进任何房间窗口）');
                        continue;
                    }
                    const allow = roomAllowed(chatId);
                    if (!allow.allowed) {
                        warnOnce(`deny:${allow.reason}`, `观察同步跳过房间 ${chatId}：${allow.reason}`);
                        continue;
                    }
                    const at = Number(row?.at) || Date.now();
                    const key = keyOf({ chatId, ts: at, text });
                    if (!markSeen(key))
                        continue;
                    /** 主人纠偏单独走 observeCorrection（最高显著度 + 回调），其余按普通观察 */
                    if (role === 'user' && observe.observeCorrection?.(text, { tag: '牵挂' }))
                        continue;
                    observe.append({
                        source: 'chat',
                        tag: role === 'user' ? '牵挂' : role === 'bot' ? '余韵' : '好奇',
                        text,
                        ts: at,
                        chatId,
                    });
                    written += 1;
                }
                return written;
            }
            catch (e) {
                log(`观察同步失败：${e?.message || e}`);
                return 0;
            }
        },
        /** 面板/诊断用：当前去重窗口大小 */
        get seenSize() {
            return seenSet.size;
        },
    };
}
