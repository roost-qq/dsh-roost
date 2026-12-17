/**
 * facts 向量候选（U44）：纯逻辑 + 进程内 LRU 缓存，零落盘、绝不抛错。
 *
 * 只服务 `/memory/browse` 的「翻一翻」：facts 存储（`memory.json` /
 * `listFull` 返回形状）一字节不动，向量只用来**扩充候选集合**
 * （关键词命中 ∪ 余弦 ≥ 阈值的前 topK），排序/分页仍由路由层按 `at` 处理。
 *
 * 为什么独立成文件：余弦、阈值、topK、缓存、超时与批量校验都能纯单测；
 * 不 import `journal.ts`（避免把 sqlite/存储依赖拖进纯逻辑）。
 * 为什么不落盘：按人彻底遗忘后向量仍留在盘上会变成语义残留；进程内
 * Map 随重启消失，回滚零残留。
 */
/** 向量命中的固定条数上限：与 limit/offset 无关，保证翻页候选集合一致 */
export const FACT_VEC_TOPK = 50;
/** `/memory/browse` 整体 deadline：交互式浏览可接受的上限，超时即回落关键词 */
export const BROWSE_VEC_TIMEOUT_MS = 1500;
/** 进程内向量缓存上限（条）：默认 80 条 facts 的头部空间约 6 倍 */
const DEFAULT_CACHE_SIZE = 512;
/** 数组或定型数组；空/非数组/DataView 都不算 */
function isVec(x) {
    if (x == null)
        return false;
    if (!Array.isArray(x) && !ArrayBuffer.isView(x))
        return false;
    return typeof x.length === 'number';
}
/** 所有元素都是有限数（挡住 NaN/Infinity 污染缓存） */
function allFinite(v) {
    for (let i = 0; i < v.length; i += 1) {
        if (!Number.isFinite(Number(v[i])))
            return false;
    }
    return true;
}
/** 非零向量：全零向量没有方向，余弦无意义，一律跳过 */
function nonZero(v) {
    for (let i = 0; i < v.length; i += 1) {
        if (Number(v[i]) !== 0)
            return true;
    }
    return false;
}
function normalizeTopK(topK) {
    const n = Number(topK);
    if (!Number.isFinite(n))
        return FACT_VEC_TOPK;
    return Math.max(0, Math.floor(n));
}
/**
 * 余弦。同 `journal.ts:1933` 公式：
 * 维度不等 / 空 / 零向量 → 0（NaN 会原样带出，由 `rankFacts` 过滤）。
 */
export function cosine(a, b) {
    if (!isVec(a) || !isVec(b) || a.length !== b.length)
        return 0;
    const n = a.length;
    if (!n)
        return 0;
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < n; i += 1) {
        const x = Number(a[i]);
        const y = Number(b[i]);
        dot += x * y;
        na += x * x;
        nb += y * y;
    }
    if (!na || !nb)
        return 0;
    return dot / Math.sqrt(na * nb);
}
/**
 * 过滤 + 排序 + 截断。
 * 过滤：`cos` 有限且 `cos >= minScore`（阈值相等算命中）；空向量、维度不符、
 * 含 NaN 的向量跳过。排序：cos 降序，同分按 key 升序（确定性 tie-break）。
 */
export function rankFacts(qv, entries, opts = { minScore: 0.4 }) {
    const topK = normalizeTopK(opts?.topK);
    if (topK <= 0)
        return [];
    if (!isVec(qv) || qv.length === 0)
        return [];
    const rawMin = Number(opts?.minScore);
    const minScore = Number.isFinite(rawMin) ? rawMin : 0.4;
    const out = [];
    for (const e of Array.isArray(entries) ? entries : []) {
        if (!e)
            continue;
        const key = String(e.key ?? '');
        if (!key)
            continue;
        const v = e.vec;
        if (!isVec(v) || v.length === 0 || v.length !== qv.length)
            continue;
        if (!allFinite(v) || !nonZero(v))
            continue;
        const cos = cosine(qv, v);
        if (!Number.isFinite(cos) || cos < minScore)
            continue;
        out.push({ key, cos });
    }
    out.sort((a, b) => {
        if (b.cos !== a.cos)
            return b.cos - a.cos;
        return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return out.slice(0, topK);
}
/**
 * 关键词集合 ∪ 向量结果 → 保留判定与标记（不改变传入顺序）。
 * - 关键词命中永远保留（即使余弦低于阈值）；
 * - 两者都命中 → `via:'kw+vec'`，只出一条；
 * - 仅向量 → `via:'vec'` + `score`（4 位小数）；
 * - 仅关键词 → `via:'kw'`（不带 score）。
 */
export function mergeFactRows(rows, kw, ranked) {
    const q = String(kw ?? '').toLowerCase();
    const map = ranked instanceof Map ? ranked : null;
    const out = [];
    for (const r of Array.isArray(rows) ? rows : []) {
        if (!r)
            continue;
        const key = String(r.key ?? '');
        const kwHit = q.length > 0 && String(r.text ?? '').toLowerCase().includes(q);
        const rawCos = map?.has(key) ? Number(map.get(key)) : NaN;
        const vecHit = Number.isFinite(rawCos);
        if (!kwHit && !vecHit) {
            out.push({ key, keep: false });
            continue;
        }
        const via = kwHit && vecHit ? 'kw+vec' : vecHit ? 'vec' : 'kw';
        if (vecHit) {
            out.push({ key, keep: true, via, score: Math.round(rawCos * 10000) / 10000 });
        }
        else {
            out.push({ key, keep: true, via });
        }
    }
    return out;
}
/**
 * 带 LRU 缓存与整体超时的服务；`search()` 永不 throw。
 * embedder 可注入（单测用假实例），形状对齐 `embed.ts` 的 `createEmbedder()`。
 */
export function createFactVectorService(opts = {}) {
    const embedder = opts?.embedder ?? null;
    const rawTimeout = Number(opts?.timeoutMs);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : BROWSE_VEC_TIMEOUT_MS;
    const topK = normalizeTopK(opts?.topK);
    const rawCache = Number(opts?.cacheSize);
    const cacheSize = Number.isFinite(rawCache) && rawCache >= 1 ? Math.floor(rawCache) : DEFAULT_CACHE_SIZE;
    const log = typeof opts?.log === 'function' ? opts.log : () => { };
    /** 进程内 LRU：Map 插入序即访问序；值只存 Float32Array 向量，不存正文 */
    const cache = new Map();
    const note = (m) => {
        try {
            log(m);
        }
        catch { /* 日志坏了也不能影响检索 */ }
    };
    const fail = (reason) => ({ ok: false, hits: new Map(), reason });
    function cacheGet(ck) {
        if (!cache.has(ck))
            return null;
        const v = cache.get(ck);
        // 命中后挪到队尾（最近使用）
        cache.delete(ck);
        cache.set(ck, v);
        return v;
    }
    function cacheSet(ck, vec) {
        if (cache.has(ck))
            cache.delete(ck);
        cache.set(ck, vec);
        while (cache.size > cacheSize) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined)
                break;
            cache.delete(oldest);
        }
    }
    /** `${scope}:${factId}` → `factId`；同文在 global/chat 各一条时共用一份向量 */
    const idOfKey = (key) => {
        const i = key.indexOf(':');
        return i >= 0 ? key.slice(i + 1) : key;
    };
    async function runSearch(input) {
        const rawQ = input?.q;
        const q = String(rawQ ?? '').trim();
        if (!q)
            return fail('empty-query');
        const facts = [];
        if (Array.isArray(input?.facts)) {
            for (const f of input.facts) {
                if (!f)
                    continue;
                const key = String(f.key ?? '');
                if (!key)
                    continue;
                facts.push({ key, text: String(f.text ?? '') });
            }
        }
        const emb = embedder;
        if (!emb)
            return fail('no-embedder');
        if (typeof emb.enabled !== 'function')
            return fail('no-enabled');
        if (!emb.enabled())
            return fail('disabled');
        if (typeof emb.one !== 'function' || typeof emb.many !== 'function')
            return fail('no-method');
        if (!facts.length)
            return { ok: true, hits: new Map() };
        let modelId = '';
        try {
            modelId = String(typeof emb.modelId === 'function' ? emb.modelId() ?? '' : '');
        }
        catch {
            modelId = '';
        }
        let minScore = 0.4;
        try {
            const ms = Number(typeof emb.minScore === 'function' ? emb.minScore() : NaN);
            if (Number.isFinite(ms))
                minScore = ms;
        }
        catch {
            minScore = 0.4;
        }
        const ckeyOf = (key) => `${modelId}\0${idOfKey(key)}`;
        /** 先查缓存；只对缺失的（新的/正文变了换了 id 的/换模型的）算向量 */
        const missing = [];
        const seen = new Set();
        for (const row of facts) {
            const ck = ckeyOf(row.key);
            if (seen.has(ck))
                continue;
            seen.add(ck);
            if (cacheGet(ck))
                continue;
            missing.push({ ckey: ck, text: row.text });
        }
        let signal;
        try {
            if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
                signal = AbortSignal.timeout(timeoutMs);
            }
        }
        catch {
            signal = undefined;
        }
        const timeoutToken = { timeout: true };
        let timer = null;
        const timeoutP = new Promise((_, reject) => {
            // 不 unref：否则在无其它句柄（纯微任务测试）时事件循环会提前退出、超时永远不触发
            timer = setTimeout(() => reject(timeoutToken), timeoutMs);
        });
        /**
         * 两路并行：查询向量 `one(q)` 与缺失 facts 的 `many(texts)`。
         * 本地 ONNX 的 run 不响应 abort（`local-embed.ts:177` 只在 run 前查），
         * 所以外面还要 `Promise.race` 兜底；超时后这个 task 的结果整体丢弃、不写缓存。
         */
        const task = (async () => {
            const oneCall = Promise.resolve().then(() => emb.one(q, { signal }));
            const manyCall = missing.length
                ? Promise.resolve().then(() => emb.many(missing.map((m) => m.text), { signal }))
                : Promise.resolve([]);
            const [qvRaw, vecsRaw] = await Promise.all([oneCall, manyCall]);
            return { qvRaw, vecsRaw };
        })();
        // 超时先到后，在途 promise 迟到的拒绝不能变成 unhandledRejection
        task.catch(() => { });
        let qvRaw;
        let vecsRaw;
        try {
            const r = await Promise.race([task, timeoutP]);
            qvRaw = r.qvRaw;
            vecsRaw = r.vecsRaw;
        }
        catch (e) {
            if (e === timeoutToken) {
                note(`facts 向量检索超时（${timeoutMs}ms），回落关键词`);
                return fail('timeout');
            }
            note(`facts 向量检索失败，回落关键词：${e?.message ?? e}`);
            return fail('embed-error');
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
        // 查询向量：非数组 / 空 / 含非有限数 → 降级
        if (!isVec(qvRaw) || qvRaw.length === 0 || !allFinite(qvRaw))
            return fail('bad-query-vector');
        // 批量结果校验：只有全部形状合法才收；空向量/长度不符整批丢弃（仿 vector-ops）
        if (missing.length) {
            if (!Array.isArray(vecsRaw))
                return fail('bad-many-result');
            if (vecsRaw.length !== missing.length)
                return fail('many-length-mismatch');
            for (let i = 0; i < missing.length; i += 1) {
                const v = vecsRaw[i];
                if (!isVec(v) || v.length === 0)
                    return fail('many-empty-vector');
            }
            const fresh = [];
            for (let i = 0; i < missing.length; i += 1) {
                const v = vecsRaw[i];
                // 单条维度不符 / 含 NaN：只跳过该条，不拖垮整批
                if (v.length !== qvRaw.length || !allFinite(v))
                    continue;
                const copy = v instanceof Float32Array ? v : Float32Array.from(v);
                fresh.push([missing[i].ckey, copy]);
            }
            for (const [ck, vec] of fresh)
                cacheSet(ck, vec);
        }
        const qv = qvRaw;
        const entries = [];
        for (const row of facts) {
            const v = cacheGet(ckeyOf(row.key));
            if (!v)
                continue;
            if (v.length !== qv.length)
                continue;
            entries.push({ key: row.key, vec: v });
        }
        const rankedList = rankFacts(qv, entries, { minScore, topK });
        const ranked = new Map();
        for (const r of rankedList)
            ranked.set(r.key, r.cos);
        const merged = mergeFactRows(facts, q, ranked);
        const hits = new Map();
        for (const m of merged) {
            if (!m.keep || !m.via)
                continue;
            if (m.score !== undefined)
                hits.set(m.key, { via: m.via, score: m.score });
            else
                hits.set(m.key, { via: m.via });
        }
        return { ok: true, hits };
    }
    async function search(input) {
        try {
            return await runSearch(input);
        }
        catch (e) {
            note(`facts 向量检索异常，回落关键词：${e?.message ?? e}`);
            return fail('exception');
        }
    }
    return { search };
}
