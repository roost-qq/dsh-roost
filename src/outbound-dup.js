/**
 * 出站近似去重：同一目标短时间内发两条几乎一样的话，只留第一条。
 *
 * 为什么需要：模型在长回合里经常先发一段「我先看看」，跑完再发一段几乎同样的
 * 「我看了下」。用户侧看到的是同一条消息连发两遍，像卡住了。
 *
 * 为什么放在通道层：主动消息、主回复、`qq_send`、扩展 `/v1/message` 四条出站路
 * **最后都掉进 channel 的 `send()`**——只改其中一条等于没改。
 *
 * ## 保守设计（宁可漏拦，不可误拦）
 *
 * 1. **默认关**（`chat.outboundDedup.enabled = false`）。行为开关默认必须是不改变现状，
 *    否则升级当天所有人的第二句短回复都可能被吞掉。
 * 2. **短文本不拦**：归一化后少于 `minLen`（默认 8）字一律放行。「在的」「好」连发两次是正常的。
 * 3. **每目标保留最近 K 条（默认 3）+ 时间窗（默认 600 秒）**：拦的是"同一条被发两遍"，
 *    不是"这句话说过"；A-B-A 也能命中 A（旧实现只比上一条会漏）。
 * 4. **豁免句不参与也不覆盖基准；被拦句不覆盖基准**：避免复述链第三条拿第二条当基准稀释。
 * 5. **每目标 LRU 上限（默认 512）**：长跑进程不会因为目标越来越多而漏内存。
 *
 * 判据统一走 `similar-text.ts` 的 `similarText`（bigram 集合 Jaccard + 归一化）与
 * `shouldSuppressDuplicate`（豁免/短句/否定数字冲突护栏）；`diceOf` 保留为兼容包装。
 */
import { similarText, shouldSuppressDuplicate, dupExemptReason, clampSimilarThreshold, normalizeForSimilarity, } from './similar-text.js';
/** 短于这个字数一律不判重：应答类短句重复是自然的 */
export const DUP_MIN_LEN = 8;
/** 默认时间窗：只跟十分钟内的最近几条比 */
export const DUP_WINDOW_MS = 10 * 60 * 1000;
/** 兼容旧导出：0.9 是老实现的「严格档」常量；新配置默认阈值见 similar-text.ts 的 0.45 */
export const DUP_DEFAULT_SIMILARITY = 0.9;
/** 每目标默认保留的最近基准条数（K） */
export const DUP_MAX_COMPARE = 3;
/** 超长比较的默认截断长度（头尾各半） */
export const DUP_MAX_CHARS = 2000;
/** 每目标 LRU 上限 */
export const DUP_LRU_MAX = 512;
/**
 * @deprecated 名字叫 Dice、实际一直是 bigram Jaccard。保留导出只为老调用方兼容，
 * 新代码请直接用 `similarText`（同口径，且带标点/大小写归一化）。
 */
export function diceOf(a, b) {
    return similarText(a, b);
}
/**
 * @param {object} o
 * @param {() => number} [o.similarityOf] 旧阈值回调（热读，0 = 关；兼容保留）
 * @param {() => object} [o.dedupeConfigOf] 新配置热读（`chat.outboundDedup`，优先于旧回调）
 * @param {number} [o.windowMs] 旧时间窗入参（无新配置时生效）
 * @param {() => number} [o.now]
 * @param {number} [o.minLen]
 * @param {number} [o.maxCompare]
 * @param {number} [o.maxChars]
 * @param {number} [o.lruMax]
 */
export function createOutboundDedupe({ similarityOf = null, dedupeConfigOf = null, windowMs = DUP_WINDOW_MS, now = () => Date.now(), minLen = DUP_MIN_LEN, maxCompare = DUP_MAX_COMPARE, maxChars = DUP_MAX_CHARS, lruMax = DUP_LRU_MAX, } = {}) {
    /** target → [{ text, at }]（最新在前）；Map 插入顺序兼作 LRU */
    const history = new Map();
    const lruCap = Number.isFinite(Number(lruMax)) ? Math.max(1, Math.floor(Number(lruMax))) : DUP_LRU_MAX;
    const clampInt = (v, d, lo, hi) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
    };
    /** 当前生效配置：新结构优先，其次旧 `similarityOf` 回调 */
    function effectiveConfig() {
        const raw = typeof dedupeConfigOf === 'function' ? dedupeConfigOf() : dedupeConfigOf;
        if (raw && typeof raw === 'object') {
            const threshold = clampSimilarThreshold(raw.threshold);
            const winSecRaw = Number(raw.windowSec);
            const winMs = Number.isFinite(winSecRaw) ? Math.max(0, winSecRaw) * 1000 : DUP_WINDOW_MS;
            return {
                enabled: raw.enabled === true && threshold > 0 && winMs > 0,
                threshold,
                windowMs: winMs,
                minLen: clampInt(raw.minLen, DUP_MIN_LEN, 1, 20),
                maxCompare: clampInt(raw.maxCompare, DUP_MAX_COMPARE, 1, 5),
                maxChars: clampInt(raw.maxChars, DUP_MAX_CHARS, 200, 4000),
            };
        }
        /** 旧回调：保留原口径（0 = 关，不额外夹阈值），只做基本兜底 */
        const th = typeof similarityOf === 'function' ? Number(similarityOf()) : Number(similarityOf);
        const win = Number(windowMs);
        return {
            enabled: Number.isFinite(th) && th > 0 && Number.isFinite(win) && win > 0,
            threshold: Number.isFinite(th) ? th : 0,
            windowMs: Number.isFinite(win) ? win : DUP_WINDOW_MS,
            minLen: clampInt(minLen, DUP_MIN_LEN, 1, 20),
            maxCompare: clampInt(maxCompare, DUP_MAX_COMPARE, 1, 5),
            maxChars: clampInt(maxChars, DUP_MAX_CHARS, 200, 4000),
        };
    }
    function put(key, list) {
        if (history.has(key))
            history.delete(key);
        history.set(key, list);
        while (history.size > lruCap) {
            const oldest = history.keys().next().value;
            if (oldest === undefined)
                break;
            history.delete(oldest);
        }
    }
    /**
     * 判这一条要不要发。
     *
     * 返回 `{ skip, score, reason, matchedAt }`：
     *   · `skip:true` 时 `score` 是与最近 K 条里的最高相似度，`matchedAt` 是命中基准的时间；
     *   · 未命中时 `reason` 给出 `ok`（无基准）/`below`/`conflict`/`short`/`empty`/豁免原因；
     *   · 豁免句不参与比较也不覆盖基准；`dedupeExempt` 等显式豁免会重置该目标基准；
     *   · 命中被拦的句子**不覆盖**历史基准；放行的句子才记入基准。
     *
     * 老调用只看 `skip`/`score`，扩展字段向后兼容。
     */
    function check(target, text, meta = {}) {
        const key = String(target || '');
        const t = String(text ?? '').trim();
        if (!key || !t)
            return { skip: false, score: 0, reason: 'empty', matchedAt: 0 };
        const cfg = effectiveConfig();
        if (!cfg.enabled)
            return { skip: false, score: 0, reason: 'ok', matchedAt: 0 };
        const rawText = meta?.rawText !== undefined ? String(meta.rawText ?? '') : t;
        const ex = dupExemptReason(rawText, {
            hasCard: meta?.hasCard === true,
            hasMedia: meta?.hasMedia === true,
            exempt: meta?.dedupeExempt === true || meta?.exempt === true,
            dedupeExempt: meta?.dedupeExempt === true,
            retriesSame: meta?.retriesSame === true,
            requestId: meta?.requestId,
        });
        if (ex) {
            /** 显式豁免（系统通知/模板回执/同请求重试）放行并重置基准；其余豁免只放行不覆盖 */
            if (ex === 'exempt')
                history.delete(key);
            return { skip: false, score: 0, reason: ex, matchedAt: 0 };
        }
        const at = Number(now());
        const prev = Array.isArray(history.get(key)) ? history.get(key) : [];
        /** 窗口外旧条淘汰 + 只留 K 条（最新在前） */
        const live = prev
            .filter((e) => e && Number.isFinite(Number(e.at)) && at - Number(e.at) <= cfg.windowMs)
            .slice(0, cfg.maxCompare);
        if (!live.length) {
            const norm = normalizeForSimilarity(t);
            if (!norm)
                return { skip: false, score: 0, reason: 'empty', matchedAt: 0 };
            if (Array.from(norm).length < cfg.minLen) {
                /** 短句不记基准：避免「在的」占掉 K 槽位挤掉真正要挡的长句 */
                if (history.has(key))
                    put(key, live);
                return { skip: false, score: 0, reason: 'short', matchedAt: 0 };
            }
            put(key, [{ text: t, at }]);
            return { skip: false, score: 0, reason: 'ok', matchedAt: 0 };
        }
        let hit = null;
        let best = { suppress: false, score: -1, reason: 'below', matchedAt: 0 };
        for (const e of live) {
            const r = shouldSuppressDuplicate(e.text, t, {
                threshold: cfg.threshold,
                minLen: cfg.minLen,
                maxChars: cfg.maxChars,
                conflict: true,
            });
            if (r.suppress) {
                if (!hit || r.score > hit.score) {
                    hit = { score: r.score, reason: r.reason, matchedAt: Number(e.at) || 0 };
                }
            }
            else if (!hit && r.score > best.score) {
                best = { suppress: false, score: r.score, reason: r.reason, matchedAt: 0 };
            }
        }
        if (hit) {
            /** 命中被拦：不覆盖基准，只刷新 LRU 位置 */
            put(key, live);
            return { skip: true, score: hit.score, reason: hit.reason, matchedAt: hit.matchedAt };
        }
        if (best.reason === 'short' || best.reason === 'empty') {
            put(key, live);
            return { skip: false, score: Math.max(0, best.score), reason: best.reason, matchedAt: 0 };
        }
        /** 放行的正常句（含 conflict / below）：记入基准，保留最近 K 条 */
        put(key, [{ text: t, at }, ...live].slice(0, cfg.maxCompare));
        return { skip: false, score: Math.max(0, best.score), reason: best.reason, matchedAt: 0 };
    }
    /** 换目标/换账号后清账，避免旧目标的基准误伤新目标 */
    function reset() {
        history.clear();
    }
    return { check, reset, _size: () => history.size };
}
