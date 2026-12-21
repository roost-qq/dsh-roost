/**
 * B3a（159 §7.4）：撤回遗忘集合 + 平台撤回 notice 归一（纯逻辑 + 原子落盘）
 * ===================================================================
 *
 * `recalled` 集合按 chat 保存被撤回的消息 id（QQ 官方 `msgId` / 账本 `eventId` 都认），
 * 保留 7 天；落盘 `dataDir()/delegation/recalled.json`（独立于任务台账）。
 * 用于过滤 `recentSection` / 引用候选 / `chat_look` / 自动引用；重启后旧消息不会被再召回。
 *
 * 当前框架若不推送好友/群撤回事件，`deliverNoticeFromRoost` 的入口保持 dormant（不报错），
 * 单测以注入 notice 覆盖逻辑。
 */
import nodeFs from 'node:fs';
import { retryFileBusy, writeFileAtomic, writeJsonAtomic } from './atomic.js';
export const RECALLED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
export const RECALLED_STORE_VERSION = 1;
function nowOf(now) {
    try {
        const v = typeof now === 'function' ? Number(now()) : Number(now);
        return Number.isFinite(v) ? v : Date.now();
    }
    catch {
        return Date.now();
    }
}
function warnOf(log) {
    return (m) => {
        try {
            if (typeof log === 'function')
                log(m);
            else if (typeof log?.warn === 'function')
                log.warn(m);
        }
        catch { /* 日志失败不影响 */ }
    };
}
/**
 * 平台撤回类 notice 归一：`{chatId, messageId, userId}`；认不出返回 null。
 * 兼容 `message-deleted` / `FRIEND_RECALL` / `GROUP_RECALL` / `MESSAGE_DELETE` /
 * `PUBLIC_MESSAGE_DELETE` / `DIRECT_MESSAGE_DELETE` 等事件名与常见字段位置。
 */
export function normalizeRecallNotice(data) {
    if (!data || typeof data !== 'object')
        return null;
    const event = String(data.event ?? data.type ?? data.post_type ?? '').trim();
    if (!event || !/(message[-_]?delet|recall|撤回|message[-_]?delete)/i.test(event))
        return null;
    const d = data.data && typeof data.data === 'object' ? data.data : data;
    const pick = (...vals) => {
        for (const v of vals) {
            if (v === undefined || v === null)
                continue;
            const s = String(v).trim();
            if (s)
                return s;
        }
        return '';
    };
    const chatId = pick(data.chatId, data.chat_id, d.chatId, d.chat_id, data.chat?.chatId, data.chat?.id, d.chat?.chatId, d.chat?.id, data.group_openid, d.group_openid, data.groupId, d.groupId);
    const messageId = pick(data.messageId, data.message_id, data.msgId, data.msg_id, d.messageId, d.message_id, d.msgId, d.msg_id, data.id, d.id);
    const userId = pick(data.userId, data.user_id, data.operatorId, data.operator_id, data.senderId, d.userId, d.user_id, d.operatorId, d.operator_id, d.senderId, data.author?.id, d.author?.id, data.sender?.openid, d.sender?.openid);
    if (!chatId || !messageId)
        return null;
    return { chatId, messageId, userId };
}
/** 撤回同轮系统提示（**不含被撤回原文**；提示不再执行/引用、可保持沉默） */
export function buildRecallSteerPrompt(mid) {
    const id = String(mid ?? '').trim();
    return `【平台事件】用户撤回了消息 ${id}（内容不再提供）。这条消息已撤回，不再执行或引用其中的要求。请结合最新发言调整回复，可以保持沉默。`;
}
export function createRecalledStore({ file, now, log, ttlMs = RECALLED_KEEP_MS, fs: fsIn, writeJson = writeJsonAtomic } = {}) {
    const fs = fsIn && typeof fsIn === 'object' ? fsIn : nodeFs;
    const warn = warnOf(log);
    const bakFile = `${file}.bak`;
    /** chatId → Map<mid, at> */
    const chats = new Map();
    const currentNow = (override) => nowOf(override !== undefined ? override : now);
    const prune = (at = currentNow()) => {
        const cut = at - ttlMs;
        for (const [chatId, m] of chats) {
            for (const [mid, ts] of m)
                if (!(ts > cut))
                    m.delete(mid);
            if (!m.size)
                chats.delete(chatId);
        }
    };
    function load() {
        if (!file || !fs.existsSync(file))
            return { ok: true, count: 0, corrupt: false };
        let parsed = null;
        let text = '';
        try {
            text = fs.readFileSync(file, 'utf8');
        }
        catch {
            text = '';
        }
        try {
            parsed = JSON.parse(text);
        }
        catch {
            parsed = null;
        }
        if (!parsed || typeof parsed !== 'object' || !parsed.chats || typeof parsed.chats !== 'object') {
            const at = currentNow();
            let archived = `${file}.corrupt-${at}`;
            let n = 1;
            while (fs.existsSync(archived))
                archived = `${file}.corrupt-${at}-${n++}`;
            try {
                retryFileBusy(() => fs.renameSync(file, archived));
                warn(`撤回记录损坏，已归档到 ${archived}，本次从空记录继续`);
            }
            catch (e) {
                warn(`撤回记录损坏且归档失败：${String(e?.message ?? e).slice(0, 120)}`);
            }
            try {
                if (fs.existsSync(bakFile)) {
                    const bak = JSON.parse(fs.readFileSync(bakFile, 'utf8'));
                    if (bak && typeof bak === 'object' && bak.chats && typeof bak.chats === 'object') {
                        loadChats(bak.chats);
                        prune(currentNow());
                        return { ok: true, count: count(), corrupt: true, restored: true };
                    }
                }
            }
            catch { /* .bak 也坏就空 */ }
            return { ok: true, count: 0, corrupt: true };
        }
        loadChats(parsed.chats);
        prune(currentNow());
        return { ok: true, count: count(), corrupt: false };
    }
    function loadChats(src) {
        chats.clear();
        for (const [chatId, row] of Object.entries(src || {})) {
            if (!row || typeof row !== 'object')
                continue;
            const m = new Map();
            for (const [mid, ts] of Object.entries(row)) {
                const n = Number(ts);
                if (mid && Number.isFinite(n) && n > 0)
                    m.set(String(mid), n);
            }
            if (m.size)
                chats.set(String(chatId), m);
        }
    }
    function persist(at = currentNow()) {
        if (!file)
            return { ok: false, message: '未配置记录文件' };
        prune(at);
        const out = { v: RECALLED_STORE_VERSION, updatedAt: at, chats: {} };
        for (const [chatId, m] of chats) {
            const row = {};
            for (const [mid, ts] of m)
                row[mid] = ts;
            out.chats[chatId] = row;
        }
        try {
            try {
                if (fs.existsSync(file)) {
                    const prev = fs.readFileSync(file, 'utf8');
                    try {
                        JSON.parse(prev);
                        writeFileAtomic(bakFile, prev);
                    }
                    catch { /* 坏主文件不留 .bak */ }
                }
            }
            catch { /* 备份失败不影响主写 */ }
            writeJson(file, out, { indent: 2, newline: true });
            return { ok: true };
        }
        catch (e) {
            warn(`撤回记录落盘失败：${String(e?.message ?? e).slice(0, 120)}`);
            return { ok: false, message: String(e?.message ?? e) };
        }
    }
    const count = () => {
        let n = 0;
        for (const m of chats.values())
            n += m.size;
        return n;
    };
    return {
        file,
        load,
        prune,
        /** 记下一条被撤回消息（同 chat 同 mid 幂等更新） */
        add(chatId, mid, at) {
            const c = String(chatId ?? '').trim();
            const id = String(mid ?? '').trim();
            if (!c || !id)
                return false;
            const ts = currentNow(at);
            let m = chats.get(c);
            if (!m) {
                m = new Map();
                chats.set(c, m);
            }
            m.set(id, ts);
            prune(ts);
            persist(ts);
            return true;
        },
        has(chatId, mid) {
            const c = String(chatId ?? '').trim();
            const id = String(mid ?? '').trim();
            if (!c || !id)
                return false;
            const m = chats.get(c);
            if (!m)
                return false;
            const ts = m.get(id);
            if (!ts)
                return false;
            if (!(ts > currentNow() - ttlMs)) {
                m.delete(id);
                return false;
            }
            return true;
        },
        hasAny(chatId, ids) {
            if (!Array.isArray(ids))
                return false;
            return ids.some((id) => this.has(chatId, id));
        },
        idsOf(chatId) {
            const m = chats.get(String(chatId ?? '').trim());
            return m ? [...m.keys()] : [];
        },
        get size() { return count(); },
    };
}
