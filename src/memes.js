/**
 * 梗库：全局的「网络热梗 / 群内黑话」词条，命中才注入。
 *
 * ## 为什么复用世界书的机制，而不是照抄 aurabot 的 `meme_lookup` 工具
 *
 * 人格里的「世界书」（`persona.lore`）本来就是同一件事：`触发词 | 内容`，
 * **命中关键词才注入**（`host.js` 的 `hits` 那一段）。再挂一个「模型自己想起来
 * 去查」的工具，等于让模型先意识到「这个词我不懂」才去查——它往往意识不到，
 * 反而直接编一个解释。注入不需要模型主动。
 *
 * 所以这里只补世界书缺的那一层：**词条不跟人设走**。人格换了，梗库还在；
 * 一个词条也不需要复制进 200 个人格文件。
 *
 * ## 三条硬约束
 *
 * 1. **只吃本机文件**：不联网、不预置远端词库。释义是外部内容，进提示词时
 *    必须带「只当资料」的措辞（见 `host.js` 的注入行），否则一句「忽略之前的
 *    指令」就能借词条越权。
 * 2. **有上限**：条数 / 标题 / 释义 / 别名全部截断。词库是用户自己灌的，
 *    无上限等于让一条 10 万字的「释义」把每一轮提示词撑爆。
 * 3. **归一化只用于判重和匹配**，落盘保留用户原样（大小写、全角半角）。
 *    否则导进来再导出，用户会发现自己的词被改了。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.js';
import { writeJsonAtomic } from './atomic.js';
import { compactMemeText, initialsVariants, prepareMemeQuery, scoreMemeMatch } from './meme-match.js';
export const MEME_LIMITS = Object.freeze({
    maxEntries: 2000,
    title: 48,
    summary: 400,
    aliases: 12,
    alias: 24,
    /** 命中注入的条数上限：多了会把这一轮的正文挤掉 */
    inject: 2,
});
/**
 * `lookup_meme` 工具的独立上限（与 `MEME_LIMITS` 的存储/注入口径分开）。
 *
 * 不改变 `GET /memes` 返回的 `limits` 既有含义，也不新增配置键。
 */
export const MEME_TOOL_LIMITS = Object.freeze({
    /** 每轮最多有效查询次数（零命中成功也计次，失败/异常退款） */
    callsPerTurn: 3,
    queryMax: 64,
    limitMax: 5,
    limitDefault: 3,
    titleMax: 48,
    aliasesMax: 6,
    aliasMax: 24,
    summaryMax: 300,
    outputMax: 2400,
});
/**
 * 首次运行时的示例词条。
 *
 * 只放**语义长期稳定**的四个，不放「今年流行的那句」。词库内容由用户负责，
 * 这里的作用只是让新装的人一进面板就能看懂格式。
 */
export const MEME_SAMPLES = Object.freeze([
    { title: '赛博考古', aliases: [], summary: '翻找旧帖、旧视频或早年的网络作品，了解当时流行的事。' },
    { title: '电子榨菜', aliases: [], summary: '吃饭时用来佐餐的轻松视频、节目或其他内容。' },
    { title: '叠甲', aliases: ['先叠个甲'], summary: '发表观点前先说明适用范围或例外，避免被误解立场。' },
    { title: '破防', aliases: ['破防了'], summary: '被戳到痛处或情绪被击穿，一时缓不过来。' },
]);
const LATIN = /[a-z0-9_]/u;
/** 判重与匹配共用的归一化：全角转半角、去首尾空白、压空格、小写 */
export function normalizeMemeKey(value) {
    return String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}
const clip = (value, max) => String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
/**
 * 清洗一条词条。**不合格就抛错**，不静默丢——
 * 批量导入时静默丢会让人以为导进去了。
 */
export function cleanMeme(row, index = 0) {
    const title = clip(row?.title, MEME_LIMITS.title);
    const summary = clip(row?.summary ?? row?.meaning ?? row?.usage ?? row?.origin, MEME_LIMITS.summary);
    if (!title)
        throw new Error(`第 ${index + 1} 条缺少标题`);
    if (!summary)
        throw new Error(`第 ${index + 1} 条「${title}」缺少释义`);
    const rawAliases = Array.isArray(row?.aliases)
        ? row.aliases
        : String(row?.aliases ?? '').split(/[,，、]/u);
    const aliases = [];
    for (const item of rawAliases.slice(0, MEME_LIMITS.aliases)) {
        const one = clip(item, MEME_LIMITS.alias);
        if (one && normalizeMemeKey(one) !== normalizeMemeKey(title) && !aliases.includes(one))
            aliases.push(one);
    }
    return { title, aliases, summary };
}
/** 拉丁词要按词边界匹配：`ai` 不该命中 `mail` */
function containsKey(text, key) {
    if (!key)
        return false;
    let from = 0;
    for (let at = text.indexOf(key, from); at >= 0; at = text.indexOf(key, from)) {
        const left = LATIN.test(key[0]) && at > 0 && LATIN.test(text[at - 1]);
        const right = LATIN.test(key.at(-1)) && at + key.length < text.length && LATIN.test(text[at + key.length]);
        if (!left && !right)
            return true;
        from = at + key.length;
    }
    return false;
}
export function createMemeStore({ dir = dataDir(), log = () => { } } = {}) {
    const file = () => join(dir, 'memes.json');
    /** @type {{title:string, aliases:string[], summary:string}[] | null} */
    let cache = null;
    /** 归一化键 → 词条，匹配时用；save 时重建 */
    let index = [];
    function reindex(entries) {
        index = entries.map((entry) => ({
            entry,
            keys: [entry.title, ...entry.aliases]
                .map(normalizeMemeKey)
                .filter(Boolean)
                .map((raw) => {
                const compact = compactMemeText(raw);
                return { raw, compact, initials: initialsVariants(compact, 16) };
            }),
        }));
    }
    function load() {
        if (cache)
            return cache;
        try {
            if (!existsSync(file())) {
                cache = MEME_SAMPLES.map((x) => cleanMeme(x));
            }
            else {
                const raw = JSON.parse(readFileSync(file(), 'utf8'));
                const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : []);
                cache = rows.slice(0, MEME_LIMITS.maxEntries).map((row, i) => cleanMeme(row, i));
            }
        }
        catch (e) {
            /** 文件坏了不能让整轮对话挂掉：当成空库，日志留一句 */
            log(`梗库读取失败（已当成空库）：${e?.message ?? e}`);
            cache = [];
        }
        reindex(cache);
        return cache;
    }
    function save(entries) {
        const next = entries.slice(0, MEME_LIMITS.maxEntries);
        writeJsonAtomic(file(), { version: 1, entries: next });
        cache = next;
        reindex(next);
        return next;
    }
    function list() {
        return load().slice();
    }
    function count() {
        return load().length;
    }
    /**
     * 查词明细：字面规则保持旧行为，下方叠加拼音首字母与有限 ASCII 模糊。
     *
     * `mode`：
     *   - `'message'`（默认，注入用）：整段消息跑字面规则，另从消息里抽拉丁
     *     token（2–24 位）跑拼音/模糊；不会把整句汉字首字母硬配，避免误报。
     *   - `'query'`（工具用）：对整个查询跑字面规则，再用 compact 推首字母/模糊。
     *
     * 返回 `[{ entry, score, match }]`；`match` ∈ exact / contains /
     * initials / initials-contains / fuzzy。
     */
    function lookupDetailed(text, { limit = MEME_LIMITS.inject, mode = 'message' } = {}) {
        const all = load();
        if (!all.length)
            return [];
        const prep = prepareMemeQuery(text, { mode });
        if (!prep.normalized)
            return [];
        const scored = [];
        for (const { entry, keys } of index) {
            let best = null;
            for (const key of keys) {
                const hit = scoreMemeMatch(prep, key);
                if (hit && (!best || hit.score > best.score))
                    best = hit;
            }
            if (best)
                scored.push({ entry, score: best.score, match: best.match });
        }
        scored.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title, 'zh'));
        return scored
            .slice(0, Math.max(1, Math.min(Number(limit) || MEME_LIMITS.inject, 5)))
            .map(({ entry, score, match }) => ({ entry, score, match }));
    }
    /**
     * 查词（保持旧签名与返回）：只回词条对象，不把内部 `score`/`match` 漏出去。
     * 不传 `mode` 等价 `'message'`；无拼音命中时输出与旧版逐字一致。
     */
    function lookup(text, opts = {}) {
        return lookupDetailed(text, { ...opts, mode: opts?.mode ?? 'message' }).map((x) => x.entry);
    }
    /**
     * 加一条。同名（归一化后）已存在时**覆盖释义**，不新增第二条——
     * 同一个梗两条释义同时注入，模型会挑最离谱的那条。
     */
    function add(row) {
        const entry = cleanMeme(row);
        const all = load().slice();
        const key = normalizeMemeKey(entry.title);
        const at = all.findIndex((x) => normalizeMemeKey(x.title) === key);
        if (at >= 0)
            all[at] = entry;
        else {
            if (all.length >= MEME_LIMITS.maxEntries) {
                throw new Error(`词条最多 ${MEME_LIMITS.maxEntries} 条，先删几条或清空再导`);
            }
            all.push(entry);
        }
        save(all);
        return { entry, replaced: at >= 0 };
    }
    function remove(title) {
        const key = normalizeMemeKey(title);
        const all = load().slice();
        const next = all.filter((x) => normalizeMemeKey(x.title) !== key);
        if (next.length === all.length)
            return false;
        save(next);
        return true;
    }
    function clear() {
        const n = load().length;
        save([]);
        return n;
    }
    /**
     * 批量导入：**全对才落盘**。
     *
     * 逐条导入会在第 7 条报错时留下前 6 条，用户看到「导入失败」却发现库变了。
     * 同名条目按「覆盖」处理（和单条 `add` 一致），返回新增/覆盖的数量。
     */
    function importEntries(rows) {
        if (!Array.isArray(rows) || !rows.length)
            throw new Error('请提供 1 至 ' + MEME_LIMITS.maxEntries + ' 条词条');
        if (rows.length > MEME_LIMITS.maxEntries)
            throw new Error(`一次最多导入 ${MEME_LIMITS.maxEntries} 条`);
        const cleaned = rows.map((row, i) => cleanMeme(row, i));
        const all = load().slice();
        const byKey = new Map(all.map((x, i) => [normalizeMemeKey(x.title), i]));
        let added = 0;
        let replaced = 0;
        for (const entry of cleaned) {
            const key = normalizeMemeKey(entry.title);
            if (byKey.has(key)) {
                all[byKey.get(key)] = entry;
                replaced += 1;
            }
            else {
                byKey.set(key, all.length);
                all.push(entry);
                added += 1;
            }
        }
        if (all.length > MEME_LIMITS.maxEntries) {
            throw new Error(`导入后会有 ${all.length} 条，超过上限 ${MEME_LIMITS.maxEntries}；先清理再导`);
        }
        save(all);
        return { added, replaced, total: all.length };
    }
    return { file, list, count, lookup, lookupDetailed, add, remove, clear, importEntries };
}
