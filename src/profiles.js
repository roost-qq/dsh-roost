/**
 * D7 人物小档案：**对一个人的印象 + 怎么跟他相处**，跨群、独立成文件。
 *
 * 和 facts / journal 的区别（这是它必须独立的原因）：
 *   - facts 记「什么事」（按会话 + 全局分层），journal 记「谁说过什么」；
 *   - 这里记「**这个人是什么样的、跟他聊要注意什么**」，按人聚合，跨群共用。
 *   混进 facts 会被 `addInto()` 按字面相似度误合并，混进 journal 会被巩固写成
 *   摘要再注入回来，变成自己跟自己的回音。
 *
 * 两条硬约束（报告 §15.1-D / 交接 §3④）：
 *
 * 1. **进稳定段，但天级才重写**。system prompt 每个请求都重发，一变就整段
 *    prompt cache 失效。所以 `text()` 按「日期」缓存渲染结果：同一天里不管写
 *    多少次档案，注入文本都不动；跨天才重算。`clear()` 是例外——用户主动清了
 *    就不能再注入旧内容，缓存当场作废（隐私优先于缓存命中率）。
 * 2. **群成员键走 openid + aliasesOf**。openid 每个 AppID 一套，换机器人全变；
 *    `aliasesOf(chatId)` 给出的别名表里第一个是稳定主 openid。命中任一别名就
 *    归到主 openid，否则才退回显示名。这样换号之后档案不会裂成两个人。
 *
 * 隐私：内容来自模型提炼，可能带主观判断。注入块第一行明令「只是印象、别原样
 * 念出来、别把别处的事当这个群发生过」；面板能只读查看 + 独立 `profiles.clear`，
 * 按契约**不挂** `memory.clear`（跨群档案，清某一个会话不该抹掉所有人的档案）。
 */
import { readFileSync } from 'node:fs';
import { writeJsonAtomic } from './atomic.js';
/** 注入前压成单行——理由见 `memory-line.js` 的 `oneLine()`：正文里一个换行
 *  就能在注入块里伪造出一个段落标题。档案是模型写的，一样会带换行。 */
import { oneLine } from './memory-line.js';
export const PROFILE_MAX = 50;
export const IMPRESSION_MAX = 80;
export const TIPS_MAX = 120;
/** G7：说话方式/性格（对齐 aurabot profileFieldChars=40；handle 沿用我方 tips=怎么相处） */
export const STYLE_MAX = 40;
export const PERSONA_MAX = 40;
/** E4：讨厌/雷区。比印象更敏感——只在模型明确提炼到才写，渲染时单独标"别踩" */
export const DISLIKES_MAX = 80;
/**
 * 主人手写的自由备注（"这人是我同事，别聊工作"）。
 *
 * 和上面几个字段的区别：那些是**模型提炼**的、按句累积；备注是**人写给人看**的
 * 一段话，只覆盖不累积（`edit()` 里直接赋值），而且**不进提示词**（`render()` 不读）
 * ——面板里自己看得见就行，免得白占 token、还让稳定段跟着变。
 */
export const NOTES_MAX = 200;
export const PROFILE_LINES_MAX = 3;
/**
 * 人物墙人工标签（对齐 aurabot /persona/person/save）：最多 8 个、每个 8 字。
 * '喜欢'/'讨厌' 是一对互斥的特殊标签（面板可一键打），其余自由填。
 * 主人不能被打'讨厌'——和对方同一条护栏。
 */
export const PERSON_TAGS_MAX = 8;
export const PERSON_TAG_LEN = 8;
export const SPECIAL_TAGS = Object.freeze(['喜欢', '讨厌']);
/**
 * 称呼映射（对齐 rabbit 的 addresses / nicknames 分离）
 * ==================================================
 *
 * 两件事必须分开，这是最容易做错的一层：
 *
 * · `addresses`  = **我该怎么叫他**（主人指定，最高优先级）
 * · `nicknames`  = **别人怎么叫他**（群名片 / 别人 @ 时平台给的名字）
 *
 * 混成一张表，模型就会把「别人叫他老王」当成「我该叫他老王」——rabbit 那边
 * 专门写了一句「这不一定是你对他的称呼」，就是踩过这个坑。
 *
 * **按场景存**：同一人在 A 群是「老王」、在 B 群是「小明」很常见。
 * rabbit 是「按群存人」所以需要 `addressLocalOnly` 锁 + 两个跨群补丁；
 * 我方在**人这一行上挂 scope 键**，读时 `addresses[当前会话] ?? addresses['*']`，
 * 于是「仅本群生效」= 只写 scope、不写 `*`，一个字段就够了。
 *
 * 老字段 `alias` 保留为**全局称呼的兜底**——它以前在面板上能填但 `render()`
 * 完全没读（假功能），从这里起它会真的生效，不需要用户重填。
 */
export const ADDRESS_MAX = 24;
export const NICKNAME_MAX = 24;
/** 一个人在一个场景里最多记几个别名（群名片会改，留几个常见的就够） */
export const NICKNAME_PER_SCOPE = 6;
/** 称呼注入段最多几行——它挤的是 facts 的预算，宁少勿多 */
export const ADDRESS_LINES_MAX = 6;
/** scope 归一：空 = 全局。用 chatId 本身当键，不另造 id */
export function scopeOf(chatId) {
    return String(chatId ?? '').trim() || '*';
}
/** 按码点截，别把 emoji 的 surrogate pair 切一半（budget.js 的 clipForBudget 同款顾虑） */
export function clipChars(s, max) {
    const a = Array.from(String(s ?? ''));
    return a.length <= max ? a.join('') : a.slice(0, max).join('');
}
/**
 * 人物键归一：档案 key 的比对口径。
 * 大小写、首尾空白、开头的 `@` 都不算差异——面板传「@小明」和库里存的
 * 「小明」必须是同一个人，否则设称呼会报"还没有这个人的档案"。
 */
const keyOf = (x) => String(x ?? '').trim().toLowerCase().replace(/^@+/, '');
/** 本地日历日。凌晨 4 点巩固时，UTC 日期还停在昨天，不能用 toISOString() */ export function dayKey(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/**
 * 人的稳定键。
 * @param {string} who  openid 优先；调用方拿到显示名时也可以传显示名兜底
 * @param {string[]} aliases  会话别名表（aliasesOf(chatId)），第 0 个是主 openid
 */
export function canonicalKey(who, aliases = [], current = '') {
    const norm = (x) => String(x ?? '').trim().toLowerCase().replace(/^@+/, '');
    const w = norm(who);
    if (!w)
        return '';
    const list = (Array.isArray(aliases) ? aliases : []).map(norm).filter(Boolean);
    /**
     * `current` 是**当前会话的 chatId**。私聊里说话人的 openid 就是 chatId，
     * 而 aliasesOf(chatId) 按设计不含当前 chatId（否则记忆会重复读同一键），
     * 于是换机器人后新 openid 归不到号码，人物档案裂成两条。
     * 只对「who === 当前会话」放行；群里成员 openid ≠ chatId，保持原样，
     * 不会把一整个群合并成一个人。
     */
    const isCurrent = Boolean(current) && norm(current) === w;
    if (list.length && (list.includes(w) || list[0] === w || isCurrent))
        return clipChars(list[0], 64);
    return clipChars(w, 64);
}
/** 人物档案按句切分（与 `persona-stability.splitProfileSentences` 同口径：`[;；|｜]`、trim、去空） */
export function splitProfileSentences(s) {
    return String(s ?? '').split(/[;；|｜]/).map((x) => x.trim()).filter(Boolean);
}
/** 「攒」一小段：按句去重、只留最近 3 句、总长有上限，丢最旧的 */
export function accumulate(prev, add, max) {
    const seen = new Set();
    const out = [];
    for (const p of [...splitProfileSentences(prev), ...splitProfileSentences(add)]) {
        /** 先按码点截断单句，否则一句超长会被下面的循环整句丢掉 */
        const q = clipChars(p, max);
        if (!q || seen.has(q))
            continue;
        seen.add(q);
        out.push(q);
    }
    while (out.length > PROFILE_LINES_MAX || out.join('；').length > max) {
        if (!out.length)
            break;
        out.shift();
    }
    return clipChars(out.join('；'), max);
}
/** 来源引用（只作面板/审计，不注入提示词）：最多 6 条 `{day, journalId, at, fields, quote}` */
export const PROFILE_SOURCES_MAX = 6;
/** 归一化来源引用：丢坏项、同签名去重、只留最近 6 条 */
export function normalizeProfileSources(raw) {
    const list = Array.isArray(raw) ? raw : [];
    const seen = new Set();
    const out = [];
    for (const it of list) {
        if (!it || typeof it !== 'object' || Array.isArray(it))
            continue;
        const day = clipChars(String(it.day ?? '').trim(), 16);
        const journalId = clipChars(String(it.journalId ?? '').trim(), 120);
        const at = Number(it.at);
        const atOk = Number.isFinite(at) && at > 0 ? at : 0;
        const fields = [...new Set((Array.isArray(it.fields) ? it.fields : [])
                .map((f) => clipChars(String(f ?? '').trim(), 24)).filter(Boolean))];
        const quote = clipChars(String(it.quote ?? '').replace(/\s+/g, ' ').trim(), 120);
        if (!day && !journalId && !atOk && !fields.length && !quote)
            continue;
        const sig = `${day}|${journalId}|${atOk}|${fields.join(',')}|${quote}`;
        if (seen.has(sig))
            continue;
        seen.add(sig);
        out.push({ day, journalId, at: atOk, fields, quote });
    }
    return out.slice(-PROFILE_SOURCES_MAX);
}
/** 默认关时一个字都不给（等价基线由接线测试锁死） */
export function shouldInjectProfiles({ enabled } = {}) {
    return enabled === true;
}
/**
 * 人工标签规范化 + 校验（对齐 aurabot 的护栏，含互斥与"不能讨厌主人"）。
 * @returns {{ok:true, tags:string[]} | {ok:false, message:string}}
 */
export function normalizePersonTags(raw, { isOwner = false } = {}) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，]/);
    const tags = list.map((t) => String(t ?? '').trim()).filter(Boolean);
    if (tags.length > PERSON_TAGS_MAX)
        return { ok: false, message: `标签最多 ${PERSON_TAGS_MAX} 个` };
    if (tags.some((t) => Array.from(t).length > PERSON_TAG_LEN))
        return { ok: false, message: `每个标签最多 ${PERSON_TAG_LEN} 个字` };
    if (new Set(tags).size !== tags.length)
        return { ok: false, message: '标签不能重复' };
    if (tags.includes('喜欢') && tags.includes('讨厌'))
        return { ok: false, message: '喜欢和讨厌不能同时选' };
    if (isOwner && tags.includes('讨厌'))
        return { ok: false, message: '不能讨厌主人' };
    return { ok: true, tags };
}
const HEADER = '【熟人小档案】（只是印象，别原样念出来；别把别处的事当这个群发生过）';
export function createProfiles({ file, max = PROFILE_MAX, now = () => Date.now(), 
/** 按人遗忘的权威在 `persons`（`noMemory` 只是镜像），注入/写入都要问它 */
isForgotten = null, log = () => { }, } = {}) {
    let rows = null;
    /**
     * { day, limit, value }：同一个日历日的渲染结果缓存（保 prompt cache）。
     * 写入即失效：`save()` 会清掉**当前日历日**的缓存，写入后下一次 `text()` 立即重算；
     * 同日无写入的重复读仍命中。key 含 `limit`（不同条数不串结果）。
     */
    let renderCache = null;
    /** 判一个人是不是已「不再记住」。没注入回调 = 只认本地标记（老行为） */
    function forgotten(key) {
        if (!key || typeof isForgotten !== 'function')
            return false;
        try {
            return isForgotten(key) === true;
        }
        catch {
            return false;
        }
    }
    function save() {
        /**
         * 写入即失效（158 §7）：只清「当前日历日」的缓存——生产调用方传的正是
         * `dayKey(now())`，所以任何写入后下一次注入都会刷新；显式传历史 day 的回放
         * 仍保持按日冻结。缓存 key 含 limit，同一天不同 limit 不互相串。
         */
        try {
            if (renderCache && renderCache.day === dayKey(now()))
                renderCache = null;
        }
        catch {
            renderCache = null;
        }
        try {
            writeJsonAtomic(file, load(), { indent: 0 });
        }
        catch (e) {
            log(`写人物档案失败（不影响聊天）：${e.message}`);
        }
    }
    function load() {
        if (rows)
            return rows;
        let all = [];
        try {
            const raw = JSON.parse(readFileSync(file, 'utf8'));
            const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.people) ? raw.people : []);
            all = list.filter((r) => r && typeof r === 'object' && String(r.key ?? '').trim());
        }
        catch {
            all = [];
        }
        rows = all.slice(-max);
        return rows;
    }
    /* ---------------- 称呼映射（addresses / nicknames） ---------------- */
    const mapOf = (row, field) => (row && typeof row[field] === 'object' && row[field] ? row[field] : {});
    /** 这个人在这处我该怎么叫：本场景优先 → 全局 → 老字段 alias 兜底 */
    function addrOf(row, chatId) {
        const m = mapOf(row, 'addresses');
        const own = m[scopeOf(chatId)] ?? m['*'];
        if (own)
            return clipChars(String(own).trim(), ADDRESS_MAX);
        /** `alias` 是旧面板留下的单值字段，以前填了没人读；现在当全局称呼用 */
        return clipChars(String(row?.alias ?? '').trim(), ADDRESS_MAX);
    }
    /** 别人怎么叫他：本场景 + 全局合并去重（只用于听懂"别人在说谁"） */
    function nicksOf(row, chatId) {
        const m = mapOf(row, 'nicknames');
        const s = scopeOf(chatId);
        const list = [
            ...(Array.isArray(m[s]) ? m[s] : []),
            ...(Array.isArray(m['*']) ? m['*'] : []),
        ].map((x) => clipChars(String(x ?? '').trim(), NICKNAME_MAX)).filter(Boolean);
        return [...new Set(list)];
    }
    function addressLines(chatId, limit) {
        const out = [];
        for (const r of [...load()].reverse()) {
            if (!r || r.noMemory || forgotten(r.key))
                continue;
            const label = clipChars(String(r.name || r.key || '').trim(), ADDRESS_MAX);
            /** 拿不到人类可读名字就不进这段：把 openid 塞给模型既浪费又没意义 */
            if (!label || label.length > 16)
                continue;
            const addr = addrOf(r, chatId);
            const nicks = nicksOf(r, chatId).filter((n) => n !== addr && n !== label);
            if (!addr && !nicks.length)
                continue;
            const parts = [];
            if (addr)
                parts.push(`叫他「${addr}」`);
            if (nicks.length)
                parts.push(`别人也说${nicks.slice(0, 3).map((n) => `「${n}」`).join('、')}`);
            out.push(`· ${label}：${parts.join('；')}`);
            if (out.length >= limit)
                break;
        }
        return out;
    }
    function render(limit) {
        /** `noMemory` 的人在档案段一律不注入，哪怕旧数据里还留着正文字段 */
        /** 注意这里**不含 `notes`**：备注是面板里自己看的，不进提示词（省 token、
         *  也免得稳定段跟着变把 prompt cache 打掉）。要注入是另一件事，另开任务。 */
        const list = load().filter((r) => !r.noMemory && !forgotten(r.key)
            && (r.impression || r.tips || r.dislikes || r.style || r.persona));
        const picked = limit > 0 ? list.slice(-limit).reverse() : [...list].reverse();
        if (!picked.length)
            return '';
        const lines = picked.map((r) => {
            const name = clipChars(r.name || r.key, 24);
            const imp = clipChars(r.impression || '', IMPRESSION_MAX);
            const tips = clipChars(r.tips || '', TIPS_MAX);
            const bad = clipChars(r.dislikes || '', DISLIKES_MAX);
            const style = clipChars(r.style || '', STYLE_MAX);
            const persona = clipChars(r.persona || '', PERSONA_MAX);
            return `· ${name}：${oneLine(imp)}`
                + (persona ? `（性格：${oneLine(persona)}）` : '')
                + (style ? `（说话方式：${oneLine(style)}）` : '')
                + (tips ? `（相处：${oneLine(tips)}）` : '')
                + (bad ? `（别踩：${oneLine(bad)}）` : '');
        });
        return `${HEADER}\n${lines.join('\n')}`;
    }
    return {
        /**
         * 记一笔。`openid` 优先于显示名当键；`aliases` 传 aliasesOf(chatId)。
         * 开关关着时由调用方决定不调这里——本模块不偷偷读配置（单一真相在 config）。
         */
        note({ who = '', openid = '', impression = '', tips = '', dislikes = '', style = '', persona = '', alias = '', sources = [], aliases = [], current = '' } = {}) {
            const key = canonicalKey(openid || who, aliases, current);
            if (!key)
                return 0;
            const all = load();
            const imp = accumulate('', impression, IMPRESSION_MAX);
            const tip = accumulate('', tips, TIPS_MAX);
            const bad = accumulate('', dislikes, DISLIKES_MAX);
            const sty = accumulate('', style, STYLE_MAX);
            const per = accumulate('', persona, PERSONA_MAX);
            const aliasIn = clipChars(String(alias ?? '').trim(), ADDRESS_MAX);
            const srcs = Array.isArray(sources) ? normalizeProfileSources(sources) : [];
            if (!imp && !tip && !bad && !sty && !per && !aliasIn)
                return 0;
            const name = clipChars(String(who || openid || key).trim(), 24) || key;
            const cur = all.find((r) => r.key === key);
            if (cur) {
                /** 不再记住的人：模型继续提炼也别再写回档案（面板标记优先） */
                if (cur.noMemory || forgotten(key))
                    return 0;
                /**
                 * 主人手填的字段不再被模型提炼冲掉（对齐 aurabot #604 的 ownerFields）。
                 * 锁的是「字段」而不是「值」：主人清空某字段等于交还给自动印象，
                 * 下次巩固就能重新写。老数据没有 ownerFields 字段时全部照旧。
                 */
                const manual = new Set(Array.isArray(cur.ownerFields) ? cur.ownerFields : []);
                cur.name = name || cur.name;
                if (!manual.has('impression'))
                    cur.impression = accumulate(cur.impression, impression, IMPRESSION_MAX);
                if (!manual.has('tips'))
                    cur.tips = accumulate(cur.tips, tips, TIPS_MAX);
                /** E4：只有真的提炼到讨厌项才写，空串不覆盖已有的 */
                if (bad && !manual.has('dislikes'))
                    cur.dislikes = accumulate(cur.dislikes, dislikes, DISLIKES_MAX);
                if (sty && !manual.has('style'))
                    cur.style = accumulate(cur.style || '', style, STYLE_MAX);
                if (per && !manual.has('persona'))
                    cur.persona = accumulate(cur.persona || '', persona, PERSONA_MAX);
                /**
                 * 可选称呼：仅在本人**没有**全局称呼（旧 `alias` 与 `addresses['*']` 都空）
                 * 且未被主人手填锁定（ownerFields）时才填——绝不覆盖主人设的叫法。
                 */
                if (aliasIn && !manual.has('alias')
                    && !String(cur.alias ?? '').trim()
                    && !(cur.addresses && typeof cur.addresses === 'object' && String(cur.addresses['*'] ?? '').trim())) {
                    cur.alias = aliasIn;
                }
                /** 来源引用：行内 additive（最多 6 条），只作面板/审计，不注入 */
                if (srcs.length) {
                    const merged = normalizeProfileSources([...(Array.isArray(cur.sources) ? cur.sources : []), ...srcs]);
                    if (merged.length)
                        cur.sources = merged;
                }
                cur.at = now();
                cur.hits = Number(cur.hits || 0) + 1;
            }
            else {
                /** 已遗忘的人不新建档案——否则巩固一次就长出半条，第二天又注入了 */
                if (forgotten(key))
                    return 0;
                all.push({
                    key, name, impression: imp, tips: tip, dislikes: bad, style: sty, persona: per,
                    ...(aliasIn ? { alias: aliasIn } : {}),
                    ...(srcs.length ? { sources: srcs } : {}),
                    at: now(), hits: 1,
                });
            }
            if (all.length > max)
                all.splice(0, all.length - max);
            /** 当天注入文本保持不变；新增的明天才进稳定段 */
            save();
            return all.length;
        },
        /** 稳定段注入块。enabled=false 直接空串，连盘都不读（默认关等价） */
        text({ enabled = true, day = dayKey(now()), limit = 6 } = {}) {
            if (!shouldInjectProfiles({ enabled }))
                return '';
            const lim = Number(limit);
            if (renderCache && renderCache.day === day && renderCache.limit === lim)
                return renderCache.value;
            const value = render(lim);
            renderCache = { day, limit: lim, value };
            return value;
        },
        /** 面板只读展示，最新在前；开关关着也给，否则用户清不掉旧数据 */
        recent(limit = 20) {
            const all = [...load()].reverse();
            return limit > 0 ? all.slice(0, limit) : all;
        },
        /**
         * 忘掉某一个人（面板星图详情「忘掉这个人」）。
         * 只删这一行，不动别人；当场作废渲染缓存，下一轮注入就不再带他。
         */
        forget(key) {
            const k = String(key ?? '').trim().toLowerCase();
            if (!k)
                return false;
            const cur = load();
            const next = cur.filter((r) => String(r.key ?? '').trim().toLowerCase() !== k);
            if (next.length === cur.length)
                return false;
            rows = next;
            renderCache = null;
            save();
            return true;
        },
        /**
         * 人物墙人工编辑（对齐 aurabot /persona/person/save 与 #604 ownerFields）。
         * 只覆盖 patch 里显式给的字段，模型提炼的其余字段原样留着；
         * `notes`（主人手写的备注）也走这里：覆盖式写入、上限 `NOTES_MAX`，
         * 和其它手填字段一样受 `ownerFields` 保护，清空即交还自动提炼。
         * 用户主动改 → 当场作废当日渲染缓存（隐私优先于 prompt cache）。
         * 手工填过的字段记进 ownerFields，后续 note() 不再自动覆盖；
         * 清空某字段（传空串）＝交还给自动印象，从 ownerFields 里移除。
         * @returns {{ok:boolean, message:string}}
         */
        edit(key, patch = {}, { isOwner = false } = {}) {
            const k = String(key ?? '').trim().toLowerCase();
            if (!k)
                return { ok: false, message: '缺人物 key' };
            const all = load();
            const row = all.find((r) => String(r.key ?? '').trim().toLowerCase() === k);
            if (!row)
                return { ok: false, message: '还没有这个人的档案' };
            /** G7：style 说话方式 / persona 性格 独立维度；handle 沿用 tips（怎么相处） */
            const fields = ['alias', 'impression', 'tips', 'dislikes', 'style', 'persona', 'notes'];
            const has = (f) => Object.prototype.hasOwnProperty.call(patch, f);
            if (!fields.some(has) && !has('tags') && !has('name'))
                return { ok: false, message: '没有要保存的内容' };
            const manual = new Set(Array.isArray(row.ownerFields) ? row.ownerFields : []);
            let tags;
            if (has('tags')) {
                const r = normalizePersonTags(patch.tags, { isOwner });
                if (!r.ok)
                    return { ok: false, message: r.message };
                tags = r.tags;
            }
            for (const f of fields) {
                if (!has(f))
                    continue;
                const max = f === 'impression' ? IMPRESSION_MAX
                    : f === 'tips' ? TIPS_MAX
                        : f === 'dislikes' ? DISLIKES_MAX
                            : f === 'style' ? STYLE_MAX
                                : f === 'persona' ? PERSONA_MAX
                                    : f === 'notes' ? NOTES_MAX
                                        : 24;
                const v = clipChars(String(patch[f] ?? '').trim(), max);
                /**
                 * 只有模型提炼的那三样按句累积（同一件事换个说法就再来一条）；
                 * `style/persona/alias/notes` 一律**覆盖**——备注尤其不能 accumulate，
                 * 否则用户每次失焦保存都会把旧备注再接一遍。
                 */
                if (f === 'impression' || f === 'tips' || f === 'dislikes')
                    row[f] = accumulate('', v, max);
                else
                    row[f] = v;
                /** 填了就锁住，清空就交还自动提炼；alias 不参与模型写入，记了也无害 */
                if (v)
                    manual.add(f);
                else
                    manual.delete(f);
            }
            if (has('name'))
                row.name = clipChars(String(patch.name ?? '').trim(), 24) || row.name;
            if (tags !== undefined) {
                row.tags = tags;
                row.tagsBy = 'owner';
            }
            if (manual.size)
                row.ownerFields = [...manual];
            else
                delete row.ownerFields;
            row.at = now();
            renderCache = null;
            save();
            return { ok: true, message: '人物印象已保存' };
        },
        /**
         * 称呼注入段（T3）。
         *
         * **不能塞进档案段**：`render()` 按日历日冻结（保 prompt cache），
         * 而称呼是"跟着当前会话走"的——同一个她，在 A 群叫老王、B 群叫小明，
         * 混进日缓存就会串群。所以单独一段、每轮现算。
         *
         * 没有内容就返回空串：不占 token，且与升级前逐字节一致。
         */
        addressText({ chatId = '', limit = ADDRESS_LINES_MAX } = {}) {
            const lines = addressLines(chatId, limit);
            if (!lines.length)
                return '';
            return `【怎么称呼他们】\n${lines.join('\n')}\n（「叫他」是你开口时的叫法；「别人也说」只用来听懂别人在说谁，不是让你也这么叫。）`;
        },
        /**
         * 设定「我该怎么叫他」：scope 给 chatId 就是只在这个场景生效，
         * 不给（'*'）就是全局。清空格值 = 删掉这个场景的称呼。
         */
        setAddress(key, value, { scope = '*' } = {}) {
            const k = keyOf(key);
            if (!k)
                return { ok: false, message: '缺人物 key' };
            const row = load().find((r) => keyOf(r.key) === k);
            if (!row)
                return { ok: false, message: '还没有这个人的档案' };
            const s = scopeOf(scope === '*' ? '' : scope);
            const v = clipChars(String(value ?? '').trim(), ADDRESS_MAX);
            const m = { ...mapOf(row, 'addresses') };
            if (v)
                m[s] = v;
            else
                delete m[s];
            if (Object.keys(m).length)
                row.addresses = m;
            else
                delete row.addresses;
            /**
             * 不再往 `alias` 里写：它只是读时的兜底，写进去就成了两处真相，
             * 面板改了地址而 alias 还是旧的，排查时不知道该信哪个。
             */
            row.at = now();
            renderCache = null;
            save();
            return { ok: true, message: v ? '称呼已记下' : '已清掉这个称呼', scope: s };
        },
        /**
         * 记一条「别人怎么叫他」（T2）：来源是平台给的 `mentions[].username`，
         * 也就是别人 @ 他那一刻的群名片——最可靠的别名，不是模型猜的。
         *
         * 只增不覆盖，且只认**已经存在档案**的人：没有档案说明还没聊过，
         * 为一条 @ 就给他建半条空档案，人物墙会被灌满噪音。
         * @returns {boolean} 是否真的新增了一条（false = 重复/没人/被遗忘）
         */
        addNickname(key, name, { scope = '' } = {}) {
            const k = keyOf(key);
            const n = clipChars(String(name ?? '').trim(), NICKNAME_MAX);
            if (!k || !n)
                return false;
            const row = load().find((r) => keyOf(r.key) === k);
            if (!row || row.noMemory || forgotten(row.key))
                return false;
            const s = scopeOf(scope);
            const m = { ...mapOf(row, 'nicknames') };
            const list = Array.isArray(m[s]) ? [...m[s]] : [];
            if (list.includes(n))
                return false;
            list.push(n);
            m[s] = list.slice(-NICKNAME_PER_SCOPE);
            row.nicknames = m;
            save();
            return true;
        },
        /**
         * 不再记住某人（对齐 aurabot setNoMemory + deleteExisting 的轻量版）。
         *
         * 打开：当场清掉档案正文（印象/相处/雷区/风格/性格/标签/备注/ownerFields），
         * 只留 key + noMemory 标记——档案段当天就不再注入这个人（render 过滤）。
         * 日记/facts 是纯文本、没有「关于谁」的结构字段，物理删除要动数据模型，
         * 这一档不做；撤回标记后旧日记仍会被正常想起（对应用户目的「不再记住」优先）。
         * 关闭：只撤标记，正文已经清掉，不会自动长回来（下次巩固重新提炼）。
         */
        setNoMemory(key, enabled = true) {
            const k = String(key ?? '').trim().toLowerCase();
            if (!k)
                return false;
            const row = load().find((r) => String(r.key ?? '').trim().toLowerCase() === k);
            if (!row)
                return false;
            if (enabled) {
                row.noMemory = true;
                /** 称呼/别名一起清：既然"不再记住"，就没人该被称呼了 */
                /**
                 * 备注也要清：它是**人写的一段话**，比模型印象更具体（"这人是同事、
                 * 别聊工作"）。"不再记住"却把备注留着，等于档案正文只清了一半。
                 */
                for (const f of ['impression', 'tips', 'dislikes', 'style', 'persona', 'alias', 'notes', 'tags', 'tagsBy', 'ownerFields', 'addresses', 'nicknames', 'sources']) {
                    delete row[f];
                }
            }
            else {
                delete row.noMemory;
            }
            renderCache = null;
            save();
            return true;
        },
        /**
         * U45 B2：按人重建档案（覆盖语义，**不走 `accumulate`**——多次重建不拼尾巴）。
         *
         * - 只接受模型字段 `impression/tips/dislikes/style/persona`；`ownerFields`
         *   锁定的字段、空串/非字符串、未给的字段都不覆盖旧值；
         * - `notes/tags/addresses/nicknames/name/noMemory/hits` 永不触碰；
         * - 只有真的改了字段才更新 `at`、清 `renderCache` 并写盘（无变化不改字节）；
         * - 不新建档案；行已被删或已遗忘返回 `dropped: true` 给 host 丢弃竞态结果。
         * @returns {{ok:boolean, message:string, dropped?:boolean, rebuilt?:string[], skipped?:string[]}}
         */
        rebuild(key, patch = {}) {
            const k = keyOf(key);
            if (!k)
                return { ok: false, message: '缺人物 key' };
            const row = load().find((r) => keyOf(r.key) === k);
            if (!row)
                return { ok: false, message: '还没有这个人的档案' };
            if (row.noMemory || forgotten(row.key)) {
                return { ok: false, dropped: true, message: '期间有遗忘操作，稍后重试' };
            }
            const fields = ['impression', 'tips', 'dislikes', 'style', 'persona'];
            const maxOf = {
                impression: IMPRESSION_MAX,
                tips: TIPS_MAX,
                dislikes: DISLIKES_MAX,
                style: STYLE_MAX,
                persona: PERSONA_MAX,
            };
            const manual = new Set(Array.isArray(row.ownerFields) ? row.ownerFields : []);
            const skipped = fields.filter((f) => manual.has(f));
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
                return { ok: false, message: '没有可写入的内容', rebuilt: [], skipped };
            }
            let anyGiven = false;
            const rebuilt = [];
            for (const f of fields) {
                if (!Object.prototype.hasOwnProperty.call(patch, f))
                    continue;
                if (typeof patch[f] !== 'string')
                    continue;
                const v = clipChars(patch[f].trim(), maxOf[f]);
                if (!v)
                    continue;
                anyGiven = true;
                if (manual.has(f))
                    continue;
                if (String(row[f] ?? '') === v)
                    continue;
                row[f] = v;
                rebuilt.push(f);
            }
            if (!anyGiven)
                return { ok: false, message: '没有可写入的内容', rebuilt: [], skipped };
            if (!rebuilt.length)
                return { ok: true, message: '没有变化', rebuilt: [], skipped };
            row.at = now();
            renderCache = null;
            save();
            return { ok: true, message: '按记忆重写好了', rebuilt, skipped };
        },
        /**
         * E4：撤销某个人的"雷区"（dislikes），保留印象/相处。
         * 为什么要单独可撤：雷区是模型提炼的主观判断，写错了会一直注入
         * "别踩：…"、还会被下一轮提炼喂回 prompt 自我强化（aurabot 用 tombstone 防这个）。
         * 这里做最小版：清掉这一项，下一轮提炼就不会再看到它。
         */
        clearDislikes(key) {
            const k = String(key ?? '').trim().toLowerCase();
            if (!k)
                return false;
            const row = load().find((r) => String(r.key ?? '').trim().toLowerCase() === k);
            if (!row || !row.dislikes)
                return false;
            delete row.dislikes;
            renderCache = null;
            save();
            return true;
        },
        /**
         * 自动标签（memory-review 的 `people[].like` → 喜欢/讨厌）：
         *   · 只在档案已存在、未被遗忘、`tagsBy !== 'owner'`（主人手填的标签不动）时改；
         *   · 喜欢/讨厌互斥（写一个就移除另一个）；最多 `PERSON_TAGS_MAX` 个；
         *   · 主人不能被自动打「讨厌」（`isOwner:true` 时硬拒）。
         * @returns {{ok:true, tags:string[]} | {ok:false, message:string}}
         */
        addAutoTag(key, tag, { isOwner = false } = {}) {
            const k = keyOf(key);
            if (!k)
                return { ok: false, message: '缺人物 key' };
            const raw = String(tag ?? '').trim();
            if (!raw)
                return { ok: false, message: '标签不能为空' };
            if (Array.from(raw).length > PERSON_TAG_LEN)
                return { ok: false, message: `每个标签最多 ${PERSON_TAG_LEN} 个字` };
            const row = load().find((r) => keyOf(r.key) === k);
            if (!row)
                return { ok: false, message: '还没有这个人的档案' };
            if (row.noMemory || forgotten(row.key))
                return { ok: false, message: '这个人已不再记住，不能改标签' };
            if (row.tagsBy === 'owner')
                return { ok: false, message: '标签是主人手填的，自动整理不改' };
            if (isOwner && raw === '讨厌')
                return { ok: false, message: '不能讨厌主人' };
            let tags = Array.isArray(row.tags) ? row.tags.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
            /** 喜/恶互斥：写入其中一个会移除另一个 */
            if (raw === '喜欢')
                tags = tags.filter((x) => x !== '讨厌');
            else if (raw === '讨厌')
                tags = tags.filter((x) => x !== '喜欢');
            if (tags.includes(raw)) {
                if (Array.isArray(row.tags) && row.tags.join('|') === tags.join('|'))
                    return { ok: true, tags };
                row.tags = tags;
                row.tagsBy = 'auto';
                row.at = now();
                save();
                return { ok: true, tags };
            }
            if (tags.length >= PERSON_TAGS_MAX)
                return { ok: false, message: `标签最多 ${PERSON_TAGS_MAX} 个` };
            tags.push(raw);
            row.tags = tags;
            row.tagsBy = 'auto';
            row.at = now();
            save();
            return { ok: true, tags };
        },
        /**
         * 只作废当日渲染缓存，**不动数据**。
         *
         * 给「按人遗忘」用：档案段按天冻结（保 prompt cache），但用户点了
         * 「不再记住」，那一秒就必须生效——等到明天才不提他，等于没做。
         */
        invalidate() {
            renderCache = null;
        },
        /** 独立清空入口（契约 §3④）；隐私优先，当场作废渲染缓存 */
        clear() {
            rows = [];
            renderCache = null;
            save();
        },
        get size() {
            return load().length;
        },
    };
}
