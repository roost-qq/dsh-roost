/**
 * 记忆：**两层，存在 dsh-roost 这边**。
 *
 * 为什么不在 ai-chat：
 *   1. 情绪要调制记忆（心情差记得更牢），两者必须同处一地
 *   2. 记忆的抽取/摘要/评分都要调模型，ai-chat 4.0.0 之后调不了模型
 *   3. 日记/图谱/向量最终都落在这边，facts 不该另起一处
 *
 * 两层：
 *   global —— 跨群共享（他是谁、经历过什么、约定过什么）
 *   chat   —— 这个群特有（梗、绰号、小圈子关系），**不串场**
 *
 * 存储：`<数据目录>/memory.json`，原子写（.tmp + rename）。形状：
 *
 *   {
 *     "global": ["主人住在杭州"],                 ← 事实正文，**永远是字符串数组**
 *     "chats":  { "g1": ["这个群管阿离叫小离"] },
 *     "meta":   { "global": { "主人住在杭州": { "w": 2, "at": 1750000000000, "src": {...},
 *                                              "until": 1750000000000 } },
 *                 "chats":  { "g1": { "…": {…} } } },
 *     "personas": {...}, "authz": {...}
 *   }
 *
 * `until` 有值 = 这条说法**被后来的说法取代了**（「搬到上海」之后的「住在杭州」）。
 * 不删，只打时间戳，和 `graph.js` 的双时态一个路子：注入只取活的，
 * 面板还看得见历史。没有 `until` 的老数据一律当活的。
 *
 * 为什么权重和出处**另开 meta，不把 facts 变成对象数组**：
 *   老版本的 `load()` 只认字符串（`filter(x => typeof x === 'string')`），
 *   一旦把 `global` 写成 `[{text:…}]`，降级回旧版就会**静默丢掉全部事实**——
 *   文件还在、内容也在，只是看不见。meta 是并行字段，老版本忽略它照常工作。
 *   代价是元数据以**文本**为 key，且**按层分开**：
 *   `meta.global[正文]` 与 `meta.chats[群][正文]` 是两份，**跨群不共用**。
 *   （2026-11-28 修正：这里原来写的是「同一句话在不同群共用一份」，与实现不符——
 *   实际是各自一份。行为是对的：同一句话在 A 群是「群里的梗」、在 B 群可能是
 *   「他说过的话」，权重和出处本来就该分开算；错的是注释。）
 */
import { readFileSync, writeFileSync, readdirSync, unlinkSync, copyFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.js';
import { writeJsonAtomic } from './atomic.js';
import { normalizeTags, matchTags } from './tags.js';
import { maskPiiTextCount } from './pii-mask.js';
/** 一条最多 200 字，每层最多 40 条（比原来的 20 条放宽，跨群后量会涨） */
const FACT_MAX = 200;
const FACTS_MAX = 40;
/**
 * 记忆文件的 schema 版本（A1，对齐 aurabot 的版本化迁移）。
 *
 * 为什么需要：记忆是全系统唯一的"她记得什么"真相源，以前只有原子改名
 * （写不坏），但没有版本——升级加了字段后，老库/新库混在一起没法校验，
 * 也没法在迁移前留一份可回滚的快照。
 *
 * 约定：
 *   · 老文件没有 `schemaVersion` → 当 v1 读（老库逐字节兼容，不强制升级）
 *   · 下次 save() 时打上当前版本（懒升级，不惊动只读启动）
 *   · 文件版本 > 当前支持 → 隔离（quarantine）+ 空视图，绝不写回
 *   · 迁移函数从 v1 逐级跑上来，每级只做一件事
 */
export const MEMORY_SCHEMA_VERSION = 3;
/**
 * v(n) → v(n+1)：入参是整份对象，返回迁移后的对象；保持纯函数便于单测。
 *
 * v1→v2（2026-11-24，G8 衰减换 τ=20）：给每条 fact 的 meta 补注入热度字段。
 * **不推算历史**（没有 hitDays 历史，按 w/accessed 编造会让老记忆凭空抗遗忘）——
 * 一律给 0/空，行为就是 τ=20 的裸默认值，跟主人"接受老库衰减翻倍"的选择一致。
 * 只补确实存在的正文（meta 里孤立的旧键不处理）；幂等：有 schemaVersion=2 就不再跑。
 */
const SCHEMA_MIGRATIONS = Object.freeze({
    1: (raw) => {
        const meta = raw?.meta && typeof raw.meta === 'object' ? raw.meta : {};
        const fill = (list, mm) => {
            if (!mm || typeof mm !== 'object')
                return;
            for (const text of Array.isArray(list) ? list : []) {
                const x = mm[text];
                if (!x || typeof x !== 'object')
                    continue;
                if (x.hitDays === undefined)
                    x.hitDays = 0;
                if (x.lastHitDay === undefined)
                    x.lastHitDay = '';
                if (x.lastHit === undefined)
                    x.lastHit = 0;
            }
        };
        fill(raw.global, meta.global);
        for (const [cid, list] of Object.entries(raw.chats || {}))
            fill(list, meta.chats?.[cid]);
        return raw;
    },
    /**
     * v2 → v3：给事实加「关于谁」（`meta[*].about`）的**结构位**。
     *
     * 为什么这一档什么都不补：老数据只有 `src.speaker`（显示名，会改名、会重名），
     * 拿它猜 about 就是给「删错人」埋雷。归属只在**主人确认过别名**之后由
     * `backfillAbout()` 精确补，没确认的宁可留着空——空 about 在按人遗忘时
     * 一律保留，不会误删。
     *
     * 这一档存在的意义是版本号：让 v2 的库能继续被读，也让以后真有字段要补时
     * 有地方挂。
     */
    2: (raw) => raw,
});
export const SUPPORTED_SCHEMA_VERSIONS = Object.freeze([1, ...Object.keys(SCHEMA_MIGRATIONS).map(Number)]);
/** 权重的天花板：同一件事被反复提到会加分，但别让它无限涨 */
const W_MAX = 5;
/** 重复被提到 / 被用到时加多少 */
const W_BUMP = 0.5;
/** 用户（或她自己）明确说「记住」的权重；巩固抽出来的按 1 算 */
export const W_EXPLICIT = 2;
/**
 * 遗忘曲线基数（天）——对齐 aurabot 的 RETENTION_BASE=20（对方 memory.js:603/615）。
 * 2026-11-24 主人定：衰减机制整体换对方原生值 τ=20，接受老库衰减比原来 30 天半衰期快。
 * τ = base × (1 + min(10, hitDays)) × (0.5 + importance)，R = exp(-age/τ)。
 * 老数据无 hitDays/importance 时 τ=20×(1+0)×(0.5+0.5)=20，不崩。
 */
export const RETENTION_BASE = 20;
/** 保留旧常量名兼容外部 import（若有人用）；新公式不再拿它做半衰期 */
const HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;
/**
 * G8：一条事实的保留度 R=e^(-age/τ)（对方 memory.js:615-622 同款）。
 * hitDays 通过 strength 拉长 τ（封顶 10 天等效，防噪声记忆赖着不走）；
 * importance 越高 τ 越长。双信号分工：这里只影响衰减，不改 tier（core 升档仍由 evidence 独占）。
 */
/**
 * τ（时间常数，天）——从 `retentionOf` 里拆出来的**纯计算**。
 *
 * 拆出来是为了让面板能如实告诉用户"这次复习把 τ 从 20 天变成 22.6 天"：
 * 反馈里要显示的那个数必须和排序用的那个数**同源**，否则面板报 22.6、
 * 实际按 20 排，比不显示更糟。
 *
 * 语义分工没变：hitDays 拉长 τ、importance 拉长 τ，两者都只影响**衰减快慢**，
 * 不改 tier（升档仍由 evidence 独占）。
 */
export function retentionTauOf(meta, base = RETENTION_BASE) {
    const strength = 1 + Math.min(10, Math.max(0, Number(meta?.hitDays) || 0));
    const imp = Number.isFinite(Number(meta?.importance)) ? Math.max(0, Math.min(1, Number(meta.importance))) : 0.5;
    const b = Number.isFinite(Number(base)) && Number(base) > 0 ? Number(base) : RETENTION_BASE;
    return b * strength * (0.5 + imp);
}
export function retentionOf(meta, now = Date.now(), base = RETENTION_BASE) {
    /**
     * B2（2026-11-28 复核 #3）：衰减起点**不再看 `lastHit`**。
     *
     * `lastHit` 是"这条被自动注入过"，不是"被谁复习过"。把它当起点就是
     * 「注入即加冕」：被注入 → 时钟重置 → 分数不降 → 排得更前 → 更常被注入，
     * 列表就此冻结，再也换不出一批新的。
     *
     * 这跟 `journal.js` 早就立下的规矩是同一条：`accessed` 只由**检索**写入，
     * 自动注入不算。facts 此前是例外，现在并对齐。
     *
     * `hitDays` 仍然在 τ 里（`strength`）——那是 2026-11-24 定的"反复提到的事
     * 记得更牢"，是**期望行为**。区别在于：它现在只让衰减更慢，**不能把时钟
     * 拨回今天**，所以不再构成自我强化。
     */
    const last = Math.max(Number(meta?.at) || 0, Number(meta?.reviewedAt) || 0);
    /** 无任何时间戳（老库无 meta）时不衰减——保留旧的 start? days:0 语义 */
    const days = last ? Math.max(0, (now - last) / DAY_MS) : 0;
    return Math.exp(-days / retentionTauOf(meta, base));
}
/**
 * 待跟进（followUp）：一条事实到点了该问一句。
 *
 * 最多问 3 次，问完隔 1 / 3 / 7 天再提，问满就清掉（对齐 aurabot 的
 * `FOLLOW_UP_DELAYS` 节奏）。次数记账在**回复真的发出去之后**，
 * 不在拼提示词时——否则面板预览一次注入就烧掉一次机会。
 */
export const FOLLOW_UP_MAX = 3;
export const FOLLOW_UP_DELAYS = Object.freeze([1, 3, 7]);
/** 问句本身别太长，注入时只占一行 */
const FOLLOW_UP_Q_MAX = 60;
/**
 * 一条事实「该不该留」的分数：重要度 × 时间衰减。
 *
 * 没有元数据（老数据）时按 `w=1`、不衰减算 —— 于是全部同分，淘汰退化成
 * 「最旧的先走」，**跟加权重之前的行为完全一致**。
 * 这是刻意的：升级不该悄悄改变已有库的淘汰顺序。
 *
 * 被取代的说法（有 `until`）打个折：它们**不参与注入**，却仍占那 40 个
 * 名额。不打折的话，一条 w=2 的旧说法会长期压着新事实，把活的名额挤掉。
 */
export function scoreOfFact(meta, now = Date.now()) {
    /** 自动权重（被反复提到）与手动重要度取大者；pin=0 时就是原来的 w */
    const autoW = Number(meta?.w) > 0 ? Number(meta.w) : 1;
    const pin = clamp01(meta?.pin);
    const w = Math.max(autoW, pin > 0 ? 1 + pin * (W_MAX - 1) : 0);
    /**
     * 2026-11-24：衰减换成对方原生 e^(-age/τ)（见 retentionOf）。
     * core 档保留我方语义——永不衰减（对方没有直接对应档，这是我方刻意保留的永久层）。
     * hitDays/importance 老数据缺省时 τ=20，不崩；复习仍把起点拉回 reviewedAt。
     */
    const tier = FACT_TIERS.includes(meta?.tier) ? meta.tier : 'long';
    /** tier 倍率作用在 τ 上（short τ 减半→衰减更快），不是乘在结果上 */
    const base = tier === 'core' ? w : w * retentionOf(meta, now, RETENTION_BASE * (TIER_DECAY[tier] || 1));
    let score = meta?.until ? base * HISTORY_WEIGHT : base;
    if (meta?.archivedAt)
        score *= ARCHIVE_WEIGHT;
    /** E3 条目级时效：过了 validUntil 不删、保留历史，但不再当硬事实注入 */
    if (Number(meta?.validUntil) > 0 && Number(meta.validUntil) <= now)
        score *= HISTORY_WEIGHT;
    return score;
}
/** E3：一条事实在 now 是否处于有效期内（没有有效期 = 永远有效） */
export function isValidAt(meta, now = Date.now()) {
    const from = Number(meta?.validFrom);
    const until = Number(meta?.validUntil);
    if (Number.isFinite(from) && from > 0 && now < from)
        return false;
    if (Number.isFinite(until) && until > 0 && now >= until)
        return false;
    return true;
}
/**
 * 取代判定的相似度阈值（字符二元组 Jaccard）。
 *
 * 0.75 是**保守**值，只在"同一句话改了个尾巴"时触发：
 *   「主人住在杭州」vs「主人住在杭州市」         → 0.83 ✓ 取代
 *   「主人对花生过敏」vs「主人对花生过敏，严重」  → 0.75 ✓ 取代
 *   「主人养了猫」vs「主人养了狗」               → 0.43 ✗ 两条都留
 *   「主人在杭州工作」vs「主人住在杭州」          → 0.50 ✗ 两件事
 *
 * 宁可漏判（两条都留着，模型自己挑），不要误判（把不同的事当成改口抹掉）。
 */
const SUPERSEDE_SIM = 0.75;
/** 太短的文本不做取代判定：两三个字的二元组太少，比例没有意义 */
const SUPERSEDE_MIN_LEN = 4;
/** 已取代（历史）的分数折扣，见 `scoreOfFact` */
const HISTORY_WEIGHT = 0.5;
/* ---------------- 记忆数据扩展（2026-11-13） ----------------
 * 主人要求「记忆的数据能扩展就扩展」：给每条事实加可选元数据，让编辑文字 /
 * 改重要度 / 复习 / 层级 / 归档恢复都能真正落地，而不是因为数据模型不同
 * 就只做加删。
 *
 * 三条硬约束：
 *   1. 老库逐字不变：所有新字段都是可选，没有它们时 scoreOfFact 的结果
 *      、注入顺序、淘汰顺序与扩展前完全一致（有对照测试）。
 *   2. 稳定 id 由正文派生，不写进内存盘格式 —— 加事实那条路径一个字节
 *      都不改，也不会破坏已有的深等于断言。
 *   3. 自动权重 w（被反复提到）与手动重要度 pin 分开，不混成一个数。
 */
export const FACT_TIERS = Object.freeze(['short', 'long', 'core']);
/** short 衰减更快、core 不衰减；long 就是原来的 30 天 */
export const TIER_DECAY = Object.freeze({ short: 0.5, long: 1, core: 0 });
/** 归档的条目不注入，但留在库里可恢复；和 until 一样占名额时打折 */
export const ARCHIVE_WEIGHT = 0.25;
/**
 * B1 自动升档（对齐 aurabot growTier，但信号不同）：
 *   aurabot 用 hitDays（被检索命中的天数）；我们**故意不记 accessed**
 *   （"注入即加冕"——见上面 listRanked 的注释），所以改用 evidence 条数：
 *   每一条独立证据就是一次真实确认，不是"被自己读到"的假信号。
 *
 * 规则：short→long 需 2 条证据或 w≥2；long→core 需 4 条证据或 w≥4。
 * core 永不降级（aurabot 的 strongerTier 语义——永久层只升不降）。
 * 纯函数：不写盘，调用方在写入路径决定何时落。
 */
export function growTier(meta) {
    const cur = FACT_TIERS.includes(meta?.tier) ? meta.tier : 'long';
    /**
     * 信念强度护栏：被反驳到快不信了（confidence<0.5）不许升档。
     * 否则"反驳 4 次"会因为证据条数够了反而升到 core（永久不衰减）——
     * 那等于把"越被证伪越当真"，和证据账本的语义正好相反。
     */
    const confidence = Number(meta?.confidence);
    const weak = Number.isFinite(confidence) && confidence < 0.5;
    /**
     * B3（2026-11-28 复核 #5）：**core 也能降，一步降回 long**。
     *
     * 原来这里是 `if (cur === 'core') return 'core'`——升上去就永久不衰减
     * （`TIER_DECAY.core = 0`）。升档有护栏、降档没有，这不是"慎重"，是漏洞：
     * 一条被确认过四次的旧事，后来被反驳到 confidence 0.2、甚至被新说法顶掉，
     * 仍然稳稳占着"永不衰减"的位置，把真正活着的新事挤在后面。
     *
     * 只降**一步**（core → long，不连环降到 short）：一次反驳不该把一条
     * 长期事实打回临时层，那会让"说错一句就什么都不算了"。
     */
    if (cur === 'core')
        return weak ? 'long' : 'core';
    if (weak)
        return cur;
    const ev = Array.isArray(meta?.evidence) ? meta.evidence.length : 0;
    const w = Number(meta?.w) > 0 ? Number(meta.w) : 1;
    if (cur === 'short' && (ev >= 2 || w >= 2))
        return 'long';
    if (cur === 'long' && (ev >= 4 || w >= 4))
        return 'core';
    return cur;
}
/* ---------------- 复习信号（4a） ----------------
 * 面板上一直有个「还记得（复习）」按钮，但它只写一个 `reviewedAt`：
 * 衰减起点拉回今天，其余什么都没变，toast 也只回一句「已更新」——
 * 用户点完不知道发生了什么，也就不会再用第二次。
 *
 * 这里的定位是**把显式复习变成一个诚实的信号**，不是把 V2 的艾宾浩斯
 * 调度器搬过来。三条边界必须先说清楚：
 *
 *   1. **不碰 `hitDays` / `lastHit` / `lastHitDay`**。那是 G8 `bumpHeat` 的
 *      专属字段，语义是"模型真的在回复里引用了这条"，而且被 `memory-heat.js`
 *      的五层防护（自然日去重 / 封顶 40 / 最近 4 轮排除 / τ 内饱和）包着。
 *      让面板按钮也能写它，等于给用户开一个绕过全部防护的"手工刷热度"后门，
 *      而且会把"真想起"和"我手动标了一下"混成同一个数——那正是要避免的事。
 *   2. **不碰 `w`**。`w` 是"被反复提到"的自动权重，`scoreOfFact` 里直接乘在
 *      结果上。复习一次 w+0.5 就是"点一下按钮分数就涨"，比删掉的 `touch()`
 *      还糟。
 *   3. **不碰 `tier`**。升档由 evidence 条数独占（见 `growTier` 注释），
 *      主人 2026-11-24 定的双信号分工。
 *
 * 那改什么？只改**衰减速度**，也就是 τ 的第二个因子 `(0.5 + importance)`：
 * `importance` 这个槽位早就接进了 `retentionOf` 和 `brightnessOf`，但全仓
 * **没有一个写入方**——它恒为默认 0.5，等于一条铺好没通电的线。复习是最合适
 * 的通电方式："我觉得这条值得记得久一点"是使用者的主观判断，不是"我想起来了"，
 * 语义正好对得上。
 *
 * 会不会变成另一种"注入即加冕"？会有一点点：复习 → importance↑ → 分数↑ →
 * 更常注入 → hitDays↑ → τ 更长。区别在于**这个环的起点是人手点一次**，
 * 不是自动循环；而且 τ 有硬顶（importance 封顶 1 时最多 ×1.5）。
 * `touch()` 的病根是它自己给自己发信号，这里不是。
 */
/** 每次复习把 importance 往 1 推多少（指数逼近，永不越界） */
export const REVIEW_IMP_STEP = 0.25;
/** 复习次数上限：防脏数据，不是业务限制 */
export const REVIEW_COUNT_MAX = 9999;
/**
 * 复习一次后的 meta（**返回新对象，不改入参**，便于单测与变异验证）。
 *
 * importance 走 `cur + (1-cur)×step` 的指数逼近：
 *   0.50 → 0.625 → 0.719 → 0.789 → 0.842 → 0.881 → 0.911 → 0.933 …
 * 对应 τ（base=20、无热度）：20 → 22.5 → 24.4 → 25.8 → 26.8 → 27.6 → 28.2 → 28.7 天，
 * 封顶 1.0 时 30 天。**最多 ×1.5**，不足以让一条旧事永远压住新事。
 *
 * 信念护栏：`confidence < 0.5`（被反驳到快不信了）时不抬 importance，
 * 和 `growTier` 的同名判断一个口径——否则"越被证伪越抗遗忘"。
 */
export function reviewTouch(meta, { now: at = 0, step = REVIEW_IMP_STEP } = {}) {
    const m = meta && typeof meta === 'object' ? meta : {};
    const t = Number(at) > 0 ? Number(at) : Date.now();
    const next = { ...m };
    next.reviewedAt = t;
    /** 与 `reviewedAt` 分开记：那个字段历史上也被 `editFact` 写过，来源不纯 */
    next.lastReviewAt = t;
    next.reviewCount = Math.min(REVIEW_COUNT_MAX, Math.max(0, Math.trunc(Number(m.reviewCount) || 0)) + 1);
    const conf = Number(m.confidence);
    const weak = Number.isFinite(conf) && conf < 0.5;
    if (!weak) {
        const cur = Number.isFinite(Number(m.importance))
            ? Math.max(0, Math.min(1, Number(m.importance)))
            : 0.5;
        const s = Number.isFinite(Number(step)) ? Math.max(0, Math.min(1, Number(step))) : REVIEW_IMP_STEP;
        /** 抹掉浮点尾巴：面板要显示 0.625 而不是 0.6249999999999999 */
        next.importance = Math.round(Math.min(1, cur + (1 - cur) * s) * 1e6) / 1e6;
    }
    return next;
}
/**
 * 一条事实的"衰减视图"——面板与接口反馈共用的一份只读快照。
 *
 * `tau` 对 `core` 档给 `Infinity`：那一档 `TIER_DECAY.core = 0`，
 * 走 `retentionTauOf` 会拿到兜底值 20，显示成"20 天"是错的（它根本不衰减）。
 */
export function factDecayView(meta, at = 0) {
    const t = Number(at) > 0 ? Number(at) : Date.now();
    const tier = FACT_TIERS.includes(meta?.tier) ? meta.tier : 'long';
    return {
        tier,
        brightness: brightnessOf(meta, t),
        tau: tier === 'core' ? Infinity : retentionTauOf(meta, RETENTION_BASE * (TIER_DECAY[tier] || 1)),
        importance: Number.isFinite(Number(meta?.importance))
            ? Math.max(0, Math.min(1, Number(meta.importance)))
            : 0.5,
        reviewedAt: Number(meta?.reviewedAt) > 0 ? Number(meta.reviewedAt) : 0,
        reviewCount: Math.max(0, Math.trunc(Number(meta?.reviewCount) || 0)),
    };
}
/* ---------------- 可信度分级（2026-11-18） ----------------
 * 修的问题：群聊里"张三说他下周三出差"这种**转述**，和主人亲口说的
 * "我下周三出差"以前在库里长得一模一样，同样的 `w`、同样进 system 常驻。
 * 转述被当成铁律讲给主人听，是记忆系统最伤信任的一种错。
 *
 * 三档（`meta[正文].status`，旁路字段）：
 *   fact     本人说的 / 手记 / 模型标记 —— **老数据没有这个字段，一律按 fact**
 *   hearsay  听人转述的 —— 照常注入，但渲染时标「（听说的）」
 *   guess    模型推测的 —— **不注入**，留在库里给面板看
 *
 * 为什么是"标注"而不是"降权"：淘汰（每层配额 + 总量 40 条）与排序共用
 * `scoreOfFact`，动 `w` 等于让转述优先被静默删掉——用户只会看到"她忘事了"。
 * 只在排序处打折又违背 `listRanked` 注释里那条「留得下必须看得见」。
 *
 * 为什么不硬拦"转述不许取代本人陈述"：模型把真实改口（"我搬到上海了"）
 * 误标成 hearsay 时，旧事实就永远改不掉，两条矛盾长期并存——比被顶掉更糟。
 * 所以只拦**跨级顶替**（低可信度不许关掉高可信度），同级允许。
 */
export const FACT_STATUSES = Object.freeze(['fact', 'hearsay', 'guess']);
/** 数字越大越可信；只在"跨级顶替"时用，不参与打分 */
const STATUS_RANK = Object.freeze({ fact: 2, hearsay: 1, guess: 0 });
/** 拦截时给调用方/面板看的说法 */
const STATUS_LABEL = Object.freeze({ fact: '本人说的', hearsay: '听说的', guess: '猜的' });
/** 归一化：不认识的值 / 老数据没有 → fact（保守：宁可当真，也不静默丢一条） */
export function statusOf(meta) {
    const s = meta?.status;
    return FACT_STATUSES.includes(s) ? s : 'fact';
}
/**
 * 取两者里更可信的那个；用于"重提一次"时不降级、确认时可以升级。
 *
 * `a` 是**库里已有的值**：没有 status 的老数据按 `fact` 算（和 `statusOf`
 * 同一口径）。这一点不能省——`addInto` 的「又提了一次」分支没有跨级顶替
 * 护栏，若这里把 `undefined` 当成"空"再返回 `b`，一条老事实遇上一字不差的
 * 转述就会被静默降级成 `hearsay`，注入时还带上「（听说的）」，与"重提一次
 * 不降级"正好相反。`b` 不传 = 没表态，保持原样。
 */
export function strongerStatus(a, b) {
    const x = statusOf({ status: a });
    const y = FACT_STATUSES.includes(b) ? b : '';
    if (!y)
        return x;
    return STATUS_RANK[y] > STATUS_RANK[x] ? y : x;
}
/** 低可信度不许取代高可信度；同级 / 升级都允许 */
export function canSupersede(nextStatus, oldStatus) {
    return STATUS_RANK[statusOf({ status: nextStatus })] >= STATUS_RANK[statusOf({ status: oldStatus })];
}
/* ---------------- 证据账本（2026-11-23，P0） ---------------- */
/**
 * 一条信念的"证据强度"，与 `w`（重要性）、`accessed`（被想起次数）**三者正交**。
 *
 * 为什么不合并：`w` 是"这事多重要"，`accessed` 是"被检索到几次"（检索效用），
 * 而 `confidence` 是"有几条独立证据撑着"（认知强度）。一条被反复提起的
 * 转述（accessed 高、confidence 低）和一条主人强调过三次的事（都高）不是一回事。
 * 合并成一个数＝让频次冒充证据——`scoreOf` 防的"永久加冕"会换个名字复发。
 *
 * 存 `meta[正文]` 的三个旁路字段，**全部默认值不落盘**：
 *   proofs     独立证据条数（默认 0）
 *   evidence   出处摘要数组（默认 []，每条 {kind,at,detail}，detail 只留短句不抄原文）
 *   confidence 0..1 信念强度（默认 1，满信念；老库/普通事实字节不变）
 *
 * 为什么默认 confidence=1 而不是 0.5：老数据没有这个字段，一律当"我就是这么记的"
 * 的满信念；只有明确传来 weaken/contradict 才往下调。这样升级是纯增量。
 */
export const EVIDENCE_RELATIONS = Object.freeze(['reinforce', 'weaken', 'contradict', 'neutral']);
/**
 * 证据趋势的档位。照搬 Hindsight `engine/reflect/observations.py` 的 Trend，
 * 不改阈值、不改窗口——对面踩过坑的取舍直接用，别自己设计。
 */
export const EVIDENCE_TRENDS = Object.freeze(['new', 'strengthening', 'stable', 'weakening', 'stale']);
const ALPHA = 0.25;
const EVIDENCE_MAX = 12;
const TREND_RECENT_DAYS = 30;
const TREND_OLD_DAYS = 90;
/** U43 批 C：事实信念单日正向净增缺省上限（guard 未带上限时回落） */
const CONFIDENCE_UP_DEFAULT = 0.5;
/**
 * 本地日历日键（与 `profiles.ts` 的 `dayKey` 同口径：本地时区、非 UTC）。
 * 凌晨巩固时 UTC 还停在前一天，用 `toISOString()` 会把跨日算错。
 */
function localDayKey(ts) {
    const d = new Date(Number(ts) || 0);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/**
 * 当日已记证据的 delta 净增（正向加、负向减）。
 * 只认带合法 `relation` 且 `delta` 为有限数的条目——老数据没有这两个字段，
 * 一律跳过（不计数、不改写旧条目）。
 */
function dayDeltaNet(evidence, day) {
    let net = 0;
    for (const e of Array.isArray(evidence) ? evidence : []) {
        if (!e || typeof e !== 'object')
            continue;
        if (!EVIDENCE_RELATIONS.includes(String(e.relation ?? '')))
            continue;
        const d = Number(e.delta);
        if (!Number.isFinite(d))
            continue;
        const at = Number(e.at);
        if (!(at > 0) || localDayKey(at) !== day)
            continue;
        net += d;
    }
    return net;
}
/** 入口把 `opts.stabilityGuard` 整理成 applyEvidence 的 opts；关着（非 true）一律不传 = 老路径 */
function evidenceGuardOpts(opts = null) {
    if (!opts || typeof opts !== 'object')
        return null;
    const g = opts.stabilityGuard;
    if (!g || typeof g !== 'object' || g.facts !== true)
        return null;
    const o = { stabilityGuard: g };
    if (Number(opts.now) > 0)
        o.now = Number(opts.now);
    return o;
}
/** 归一化：老数据没有这些字段时给默认，不写回盘 */
/* ---------------- 双时态 + 记忆种类（A2，对齐 Hindsight 的 world/experience/observation） ---------------- */
/**
 * 一条事实"是什么种类"。照 Hindsight `retain/types.py` 的三分：
 *   world       客观事实（"他住在杭州"）——默认，老库一律当这个
 *   experience  亲历（"我上周搬到杭州"）——是第一人称经历
 *   observation 观察/判断（"他好像喜欢杭州"）——带主观色彩，容易被推翻
 *
 * 为什么分开：三种的可信度演化规则不同（observation 最脆，world 最稳），
 * 而且检索时可以按种类过滤。默认 world 保证老库逐字节不变。
 */
export const FACT_KINDS = Object.freeze(['world', 'experience', 'observation']);
/** 归一化种类；非法/缺省一律 world（老库兼容） */
export function kindOf(meta) {
    const k = String(meta?.kind ?? '');
    return FACT_KINDS.includes(k) ? k : 'world';
}
/**
 * 双时态：
 *   at          = 陈述/记录时间（这条记忆**什么时候进的库**）——所有旧逻辑都用它
 *   occurredAt  = 事发时间（这件事**实际什么时候发生的**）——可选，老库没有
 *
 * Hindsight 把这两个分开（occurred_start/end vs mentioned_at），因为
 * "上周说的那场三年前的搬家"里，两个时间差了三年。我们让 occurredAt
 * 可选、缺省回退到 at——这样老逻辑不用改，新能力只在有值时生效。
 */
export function occurredOf(meta, fallback) {
    const t = Number(meta?.occurredAt);
    if (Number.isFinite(t) && t > 0)
        return t;
    /** 没给 fallback 时自动回退到 meta.at——"没写事发时间"就是"事发即记录" */
    const f = fallback === undefined ? Number(meta?.at) : Number(fallback);
    return Number.isFinite(f) && f > 0 ? f : 0;
}
export function evidenceOf(meta) {
    const raw = Array.isArray(meta?.evidence) ? meta.evidence : [];
    return {
        proofs: Math.max(0, Number(meta?.proofs) || 0),
        evidence: raw.slice(0, EVIDENCE_MAX),
        confidence: clamp01(meta?.confidence ?? 1),
    };
}
/**
 * 四档证据关系 → 新的证据强度。纯函数，可单测。
 *
 * reinforce +α / weaken −α / contradict −2α / neutral 不动；全部夹在 [0,1]。
 * `proofs` 只在带来新出处时 +1（`evidence` 有内容），neutral 不算新证据。
 *
 * 这里**不改 status、不改 w**：跨级顶替护栏（`canSupersede`）仍由 `addInto` 守，
 * 证据只影响置信度，不动"谁能关掉谁"——否则信源判断会被绕过。
 */
export function applyEvidence(prev, relation, item = null, opts = null) {
    /**
     * 兼容两种传参：规范是 `(prev, relation, item, { stabilityGuard, now })`；
     * 只传选项、没有出处时也接受第三参 = `{ stabilityGuard, … }`（无 kind/detail/at）。
     */
    if (!opts && item && typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'stabilityGuard')) {
        opts = item;
        item = null;
    }
    const cur = evidenceOf(prev);
    const rel = EVIDENCE_RELATIONS.includes(relation) ? relation : 'neutral';
    let delta = rel === 'reinforce' ? ALPHA : rel === 'weaken' ? -ALPHA : rel === 'contradict' ? -2 * ALPHA : 0;
    const withItem = item && typeof item === 'object' && Object.keys(item).length > 0;
    const guard = opts && typeof opts === 'object' && opts.stabilityGuard && typeof opts.stabilityGuard === 'object'
        ? opts.stabilityGuard
        : null;
    /** 仅 `facts === true` 才进入批 C 限幅；关着时下面完全走老分支（逐字节一致） */
    const guardOn = guard !== null && guard.facts === true;
    if (!guardOn) {
        const evidence = withItem
            ? [...cur.evidence, { ...item, at: Number(item.at) > 0 ? Number(item.at) : Date.now() }].slice(-EVIDENCE_MAX)
            : cur.evidence;
        return {
            proofs: cur.proofs + (withItem ? 1 : 0),
            evidence,
            confidence: clamp01(cur.confidence + delta),
        };
    }
    /** 批 C：本次证据的落盘时间（缺省用注入的 now，再退真实时钟，和旧口径一致） */
    const nowOpt = Number(opts?.now) > 0 ? Number(opts.now) : 0;
    const entryAt = withItem
        ? (Number(item.at) > 0 ? Number(item.at) : (nowOpt || Date.now()))
        : (nowOpt || Date.now());
    if (delta > 0) {
        const capRaw = Number(guard.maxConfidenceUpPerDay);
        const cap = Number.isFinite(capRaw) ? Math.min(1, Math.max(0, capRaw)) : CONFIDENCE_UP_DEFAULT;
        const round6 = (n) => Math.round(n * 1e6) / 1e6;
        const day = localDayKey(entryAt);
        /** 当日净增按已记 evidence 的 delta 累计（只认同本地日、有 relation+delta 的新数据） */
        const remaining = round6(cap - dayDeltaNet(cur.evidence, day));
        if (!(remaining > 0))
            delta = 0;
        else if (delta > remaining)
            delta = round6(remaining);
    }
    /**
     * 新写入项 additive 带 `{ relation, delta, at }`；老条目原样保留、不改写。
     * 无出处但 guard 开着且真的动了信念时也记一条账（否则同日重复调用没法计数），
     * 但不加 `proofs`（没带出处不涨条数）。
     */
    let nextEntry = null;
    if (withItem)
        nextEntry = { ...item, at: entryAt, relation: rel, delta };
    else if (delta !== 0)
        nextEntry = { relation: rel, delta, at: entryAt };
    return {
        proofs: cur.proofs + (withItem ? 1 : 0),
        evidence: nextEntry ? [...cur.evidence, nextEntry].slice(-EVIDENCE_MAX) : cur.evidence,
        confidence: clamp01(cur.confidence + delta),
    };
}
/**
 * 证据趋势：由证据时间戳分布**算出来**，不是谁判定的动作。
 *
 * 逐行照搬 Hindsight `compute_trend()`（30/90 天窗口、密度比 1.5 / 0.5）：
 *   没有近期证据 → stale；全在近期 → new；近期密度是早期的 1.5 倍以上 →
 *   strengthening；不到一半 → weakening；其余 stable。
 *
 * 为什么这样就能解"weaken 没有调用方"：旧证据自然变稀疏，趋势自己会掉，
 * 不需要有人显式调用 weaken。这是对面成熟的地方——bet on it，不自己设计。
 *
 * 纯函数，不写盘、不依赖模型。`confidence` 是显式判定信号（对标它的 opinion
 * 网络），`trend` 是算出来的观察信号（对标 observation 网络），两者正交并存。
 */
export function trendOf(evidence, now = Date.now(), { recentDays = TREND_RECENT_DAYS, oldDays = TREND_OLD_DAYS } = {}) {
    const rows = Array.isArray(evidence) ? evidence : [];
    /**
     * **没有证据 ≠ 证据变弱**（2026-11-23 自检修 P0）。
     *
     * 以前这里返回 `stale`，而 `listRanked({skipStale:true})` 会把 stale 的
     * 从 facts 段整个剔掉、`staleSec` 还会把它们标成"别当准信"。结果：
     * 老库（v1.4.0 及以前）的事实一条证据都没有 → **每个会话首轮（deep）
     * 的 facts 段直接是空的**，只剩最多 5 条"可能过时"的提醒。
     *
     * 证据账本是后加的，没记过证据不代表这条事实可疑——那只是"没统计"。
     * 所以没证据给 `unknown`（不参与"过时"判定），有证据但全是老的才给 stale。
     */
    if (!rows.length)
        return 'unknown';
    const ts = rows.map((e) => Number(e?.at) || 0).filter((n) => n > 0);
    if (!ts.length)
        return 'unknown';
    const nowMs = Number(now) > 0 ? Number(now) : Date.now();
    const recentCut = nowMs - recentDays * DAY_MS;
    const oldCut = nowMs - oldDays * DAY_MS;
    const recent = ts.filter((t) => t > recentCut);
    const old = ts.filter((t) => t < oldCut);
    const middle = ts.filter((t) => t >= oldCut && t <= recentCut);
    if (!recent.length)
        return 'stale';
    if (!old.length && !middle.length)
        return 'new';
    const recentDensity = recentDays > 0 ? recent.length / recentDays : 0;
    const olderPeriod = oldDays - recentDays;
    const olderDensity = olderPeriod > 0 ? (old.length + middle.length) / olderPeriod : 0;
    if (!olderDensity)
        return 'new';
    const ratio = recentDensity / olderDensity;
    if (ratio > 1.5)
        return 'strengthening';
    if (ratio < 0.5)
        return 'weakening';
    return 'stable';
}
/** 每条事实最多链几条：多了会让「顺链想起」变成一锅粥 */
export const LINKS_MAX = 3;
/** 加一条相关链接：去重、环形成 LINKS_MAX 条；空不落盘（老库字节一致） */
export function addLink(meta, id) {
    const want = String(id || '').trim();
    if (!meta || !want)
        return meta;
    const cur = Array.isArray(meta.links) ? meta.links.map(String).filter(Boolean) : [];
    if (cur.includes(want))
        return meta;
    cur.push(want);
    meta.links = cur.slice(-LINKS_MAX);
    return meta;
}
/** 把算出的证据字段写进 meta；默认值删掉不落盘（老库字节一致） */
function writeEvidence(meta, next) {
    if (next.proofs > 0)
        meta.proofs = next.proofs;
    else
        delete meta.proofs;
    if (next.evidence.length)
        meta.evidence = next.evidence;
    else
        delete meta.evidence;
    if (next.confidence < 1)
        meta.confidence = next.confidence;
    else
        delete meta.confidence;
    return meta;
}
/**
 * 变更留痕：`changes[]`（参照 mem0 的 history 表，只取"会丢信息"的那几种动作）
 * ==========================================================================
 *
 * ## 为什么叫 changes 而不叫 history
 *
 * 仓里已经有 `memory-history.js` 管"**历史说法**"——把被 `supersede` 掉的旧条目
 * 投影成一条演变链。那是"同一件事先后怎么说"，读的是**别的行**。
 * 这里记的是"**这一行自己**被谁动过"，读的是**本行的字段**。两件事，名字必须分开，
 * 否则面板上两个「历史」会互相打脸。
 *
 * ## 为什么 supersede 不记
 *
 * 被顶掉时已经写了 `until`（何时失效）+ `supersededBy`（被谁顶掉）双指针，
 * `memory-history.js` 能据此还原整条链。再往 `changes` 里抄一遍就是**双份真相**，
 * 两处一旦不同步，排查时不知道该信谁。所以只记"没有别的字段能表达"的动作：
 *
 * | 事件 | 为什么必须记 |
 * |---|---|
 * | `edit` | 改了正文 → 旧说法原本会被 `delete mm[旧文本]` 直接抹掉，不记就永久丢失 |
 * | `archive` / `unarchive` | 软隐藏只有 `archivedAt` 一个时间点，说不出是"面板归档"还是"按人遗忘" |
 * | `expire` | `until` + `expiredBy` 只说"谁让它过期"，说不出"什么时候、被哪次整理" |
 * | `restore` | 恢复后 `until` 被删掉，等于把"曾经失效过"这件事擦干净了 |
 *
 * ## 与 `at` / `updatedAt` 的分工（三个时间别混）
 *
 * · `at`        = **最后一次被提到**（重提会覆盖它，这是既有行为，不动）
 * · `updatedAt` = **最后一次结构性修改**（编辑/作废/恢复/归档；只在真改时落盘）
 * · `changes[].at` = 每次修改**分别**的时间
 *
 * 老库没有这两个字段，读出时 `updatedAt` 缺省当 `at`、`changes` 当空数组——
 * **不写盘就等于不存在**，所以升级后老库仍是逐字节一样的文件。
 */
export const FACT_CHANGES_MAX = 6;
/** 旧正文只留前 80 字：够认出"原来是哪句"，不是备份 */
const CHANGE_TEXT_MAX = 80;
/** 读出规范化后的变更记录（老库/坏数据 → 空数组，从不抛） */
export function changesOf(meta) {
    const rows = Array.isArray(meta?.changes) ? meta.changes : [];
    return rows
        .filter((h) => h && typeof h === 'object' && Number(h.at) > 0)
        .slice(-FACT_CHANGES_MAX)
        .map((h) => ({
        event: String(h.event || '').slice(0, 16),
        at: Number(h.at),
        ...(h.from ? { from: String(h.from).slice(0, CHANGE_TEXT_MAX) } : {}),
        ...(h.to ? { to: String(h.to).slice(0, CHANGE_TEXT_MAX) } : {}),
        ...(h.by ? { by: String(h.by).slice(0, 24) } : {}),
    }));
}
/** 追加一条变更事件并环形成 6 条；空记录不落盘（老库字节一致） */
function pushChange(meta, entry) {
    if (!entry || !(Number(entry.at) > 0))
        return meta;
    const rows = changesOf(meta);
    rows.push({
        event: String(entry.event || '').slice(0, 16),
        at: Number(entry.at),
        ...(entry.from ? { from: String(entry.from).slice(0, CHANGE_TEXT_MAX) } : {}),
        ...(entry.to ? { to: String(entry.to).slice(0, CHANGE_TEXT_MAX) } : {}),
        ...(entry.by ? { by: String(entry.by).slice(0, 24) } : {}),
    });
    meta.changes = rows.slice(-FACT_CHANGES_MAX);
    return meta;
}
/** 正文 → 稳定短 id（djb2）；同一句话永远同一个 id，编辑后自然换新 id */
export function factIdOf(text) {
    let h = 5381;
    const str = String(text ?? '');
    for (let i = 0; i < str.length; i += 1)
        h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return `f${(h >>> 0).toString(36)}`;
}
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
/** 面板星图用的清晰度：0.15–1，复习会把衰减起点拉回来 */
export function brightnessOf(meta, now = Date.now()) {
    const w = Math.max(1, Number(meta?.w) || 1, 1 + (clamp01(meta?.pin) * (W_MAX - 1)));
    const tier = FACT_TIERS.includes(meta?.tier) ? meta.tier : 'long';
    /** 2026-11-24：衰减换对方 e^(-age/τ)；core 永不衰减保留我方语义 */
    const retention = tier === 'core' ? 1 : retentionOf(meta, now, RETENTION_BASE * (TIER_DECAY[tier] || 1));
    const imp = Number.isFinite(Number(meta?.importance)) ? Math.max(0, Math.min(1, Number(meta.importance))) : 0.5;
    /** 保留我方 0.15 底噪 + 权重维度（对方是 R×(0.6+0.4×imp)，我方融入权重与底噪） */
    const b = 0.15 + 0.85 * Math.min(1, w / W_MAX) * retention * (0.6 + 0.4 * imp);
    return Math.round(b * 1000) / 1000;
}
/**
 * 字符二元组。
 *
 * 中文没有空格，按字切比按词切稳 —— 不需要分词表，也不受"未登录词"影响。
 * 代价是它只看字面：语义改口（「搬到上海」vs「住在杭州」）它抓不到，
 * 那类要靠模型判定，别指望调阈值调出来。
 */
export function bigramsOf(text) {
    const s = String(text ?? '').replace(/\s+/g, '');
    const out = new Set();
    for (let i = 0; i + 1 < s.length; i += 1)
        out.add(s.slice(i, i + 2));
    if (!out.size && s)
        out.add(s);
    return out;
}
/**
 * 两句话是不是「互相矛盾」——字面很像但意思相反，不能当改口取代掉。
 *
 * `similarityOf` 只看字符二元组，看不出「过敏 / 不过敏」和
 * 「3 栋 / 4 栋」这种一个字的差别。相似度越高越危险：恰恰是这类
 * 句子会越过 0.75 阈值，把旧事实误标成历史，留下一条错的事实。
 *
 * 只查两件零成本的事：否定词个数、数字序列。宁可漏判（继续让模型
 * 用 `<<replace>>` 显式改口），也不能把相反的意思合成一条。
 */
const NEG_WORDS = /[不没无非未勿否别]/g;
export function conflicting(a, b) {
    const x = String(a ?? '');
    const y = String(b ?? '');
    const nx = (x.match(NEG_WORDS) || []).length;
    const ny = (y.match(NEG_WORDS) || []).length;
    if (nx !== ny)
        return true;
    const dx = x.match(/\d+(?:\.\d+)?/g) || [];
    const dy = y.match(/\d+(?:\.\d+)?/g) || [];
    if (dx.length !== dy.length)
        return true;
    return dx.some((n, i) => n !== dy[i]);
}
/** 两句话有多像（0~1）。Jaccard：不看顺序、不看长度 */
export function similarityOf(a, b) {
    const A = bigramsOf(a);
    const B = bigramsOf(b);
    if (!A.size || !B.size)
        return 0;
    let hit = 0;
    for (const g of A)
        if (B.has(g))
            hit += 1;
    return hit / (A.size + B.size - hit);
}
/**
 * 事实的出处，**统一在这里收口**。
 *
 * 为什么要一个收口函数：`src` 是从消息 payload 来的（`payload.id` / `payload.eventIds`），
 * 一路写进 `memory.json` 长期存着。不收口的话，一个畸形 payload 就能把
 * 几千个 event id 灌进每条事实里，文件悄悄涨到几十 MB，而没有任何一处会报错。
 *
 * 形状（都可有可无，全空就当没有出处）：
 *   journalId  这一轮对应的日记行 id（= 消息 id），拿它调 `/r/context?aroundId=` 能翻回原文
 *   eventIds   事件账本里的那几条（合并批是多条）
 *   at         记下这条的时间
 *   manual     面板上手动记的（人手写的，没有消息来源）
 *   by         谁记的（现在只有 'owner'）
 *   speaker    这句话是谁说的（巩固时从 `[id] 时间 某人(level): text` 里带出来）。
 *              **只记来源，不参与可信度判定**——status 在 `meta[正文].status`，
 *              免得同一个事实有两份真相；留着它是为了以后能重判（模型标错了，
 *              还能凭说话人重新算一次，而不是无从下手）。
 *
 * @returns {object|null} 清理过的出处；没有任何有效字段时返回 null（不存 `{}`）
 */
export function normalizeSrc(raw) {
    if (!raw || typeof raw !== 'object')
        return null;
    const out = {};
    const s = (v, max) => {
        const t = String(v ?? '').trim().slice(0, max);
        return t || '';
    };
    const journalId = s(raw.journalId, 120);
    if (journalId)
        out.journalId = journalId;
    if (Array.isArray(raw.eventIds)) {
        const ids = [...new Set(raw.eventIds.map((x) => s(x, 120)).filter(Boolean))].slice(0, 50);
        if (ids.length)
            out.eventIds = ids;
    }
    const at = Number(raw.at);
    if (Number.isFinite(at) && at > 0)
        out.at = at;
    if (raw.manual === true)
        out.manual = true;
    const by = s(raw.by, 20);
    if (by)
        out.by = by;
    const speaker = s(raw.speaker, 40);
    if (speaker)
        out.speaker = speaker;
    return Object.keys(out).length ? out : null;
}
/**
 * 合并「当前会话键 + 别名键」的聊天层事实。
 *
 * 别名是什么：这个群 / 这个人的**号码**，以及它名下**所有** openid
 * （含以前那只机器人给的）。openid 换机器人就变，旧记忆还在旧键下面——
 * 不多试几个键，换一次机器人记忆就等于丢了。存量数据一个字节都不动。
 *
 * 三条规矩：
 *   1. **当前键排在最前**，同一条事实在两处都有时用当前键的元数据（更新的）
 *   2. `fromAlias` 标出「这条是从别的键读来的」——它们不参与时间衰减，
 *      否则几十天前的老事实一上来就被 0.5^(天数/30) 打到看不见，
 *      「能读到」等于白搭
 *   3. 空键、非字符串一律跳过（脏数据不该让整个记忆读不出来）
 */
function collectChat(m, chatId, aliases) {
    const keys = chatKeys(chatId, aliases);
    const list = [];
    const meta = {};
    const fromAlias = new Set();
    const seen = new Set();
    for (const [i, k] of keys.entries()) {
        const arr = m.chats?.[k];
        if (!Array.isArray(arr))
            continue;
        const mm = m.meta?.chats?.[k] ?? {};
        for (const text of arr) {
            if (typeof text !== 'string' || !text || seen.has(text))
                continue;
            seen.add(text);
            list.push(text);
            if (mm[text])
                meta[text] = mm[text];
            if (i > 0)
                fromAlias.add(text);
        }
    }
    return { list, meta, fromAlias };
}
/**
 * 当前键 + 别名，去重、去空、**当前键永远排第一**。
 *
 * 读写两条路都要用它。只给读路径用是这个功能最容易犯的错：
 * 读的时候把旧键的事读出来了（面板上看得见、提示词里也注入了），
 * 用户说「忘掉这个」却只删当前键——删完再读，那条还在。
 * `journal.js` 里那句注释说得很准：「用户说忘掉三个月前那件事，
 * 实际没忘，是最不能接受的一种失败」。
 */
function chatKeys(chatId, aliases) {
    const out = [];
    const seen = new Set();
    for (const k of [chatId, ...(Array.isArray(aliases) ? aliases : [])]) {
        const s = String(k ?? '').trim();
        if (!s || seen.has(s))
            continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}
/**
 * 从**别名键**读来的事实的分数：**衰减最多打一次对折**。
 *
 * 为什么不能直接用 `scoreOfFact`：别名键里的都是换机器人之前的老事实，
 * 90 天前记的分数只剩 0.125，`slice(0, 3)` 永远轮不到——「能读到」等于白搭。
 *
 * 为什么也不能干脆不衰减：那样一条 `w=1` 的老事实分数正好是 1，
 * 而刚记的那条是 `1 × 0.5^(几毫秒/30天) ≈ 0.999999999`，
 * 老事实会以 1e-9 之差赢过刚说的话。所以给个**下限**而不是豁免：
 * 重要的老事（w 高）照样能浮上来，同权重的仍然让位给新的。
 */
/** 别名事实的衰减封顶天数：2026-11-24 换 τ=20 后从 30 改为 20（一个 τ），保住「重要老事实仍浮上来」 */
const ALIAS_DECAY_CAP_DAYS = 20;
function scoreOfAliasFact(meta, now = Date.now()) {
    const at = Number(meta?.at) || 0;
    /**
     * **没有 `at` 的老数据按「很老」算，不能按「刚记的」算。**
     *
     * 早期版本的 facts 只有字符串、没有 meta。直接 `scoreOfFact(undefined)`
     * 会以极小差距压过刚说的话，而老数据恰恰最可能没有 meta。
     */
    if (!at)
        return scoreOfFact({ ...meta, at: now - ALIAS_DECAY_CAP_DAYS * DAY_MS }, now);
    const days = Math.max(0, (now - at) / DAY_MS);
    const capped = Math.min(days, ALIAS_DECAY_CAP_DAYS);
    return scoreOfFact({ ...meta, at: now - capped * DAY_MS }, now);
}
export function createMemory({ now = () => Date.now(), capacityOf = null, factFilter = null, log = () => { } } = {}) {
    const file = () => join(dataDir(), 'memory.json');
    /**
     * 遗忘闸门（按人遗忘）：`keep({text, about})` 为 false 的条目**读不出、写不进**。
     *
     * 为什么不散在调用点：注入有浅注入 / deep 派生 / 召回 / 巩固读回好几条路径，
     * 少拦一处就是「档案清了她还知道这个人」。收口在这里，所有读写都得过。
     * 不传 = 恒 true，老行为逐字节不变。
     */
    const visible = (text, meta) => {
        if (typeof factFilter?.keep !== 'function')
            return true;
        try {
            return factFilter.keep({ text, about: String(meta?.about || '') }) !== false;
        }
        catch {
            return true;
        }
    };
    let cache = null;
    /**
     * 读盘遇到 ENOENT 之外的错误（EBUSY / EACCES / EIO）时置位。
     *
     * 这时**不能**把内存当空、更不能让下一次 `save()` 用空表覆盖整份文件：
     * Windows 上杀软、编辑器、OneDrive 短暂占用都会给 EBUSY，一次瞬时故障
     * 就会把 facts / personas / authz 全抹掉（表现是「重启一次记忆就没了」，
     * 而且没有任何报错）。宁可这一轮不写，等下次启动恢复。
     *
     * 与 `pending-opening.js` 同一套处理：读不动 ≠ 空。
     */
    let ioFailed = false;
    /** 上次尝试重读的时刻：读失败后按 5 秒节流重试，别每次访问都去撞坏路径 */
    let lastRetryAt = 0;
    const RETRY_MS = 5_000;
    /**
     * 缓存对应盘上哪个版本（A1，2026-11-28 复核）。
     *
     * `cacheMtime` = 上次成功读到（或自己写成功）那份文件的 `mtimeMs`；
     * **-1 表示当时文件不存在**（首次运行）。`cacheSize` 一起比：
     * 同一毫秒内两次写且长度相同时 mtime 可能一样，size 能再挡一层。
     *
     * 为什么必须校验：`load()` 原来一旦有缓存就**永远不再读盘**。于是
     * 「开发实例与运行副本共用一个 data 目录」「DSH 重启旧进程未退」这两种
     * 真实场景下，后写的一方会把另一方刚写进去的事实整份覆盖。
     * 别的数据坏了能重建，**记忆不能**。
     */
    let cacheMtime = -1;
    let cacheSize = -1;
    /**
     * 读进来那一刻的快照，写前发现盘上变了就拿它做三方合并。
     *
     * 没有快照就分不清「盘上少了一条」是本进程删的还是别人删的——
     * 一律补回来会**复活别人刚抹掉的事**，一律不补又会丢自己的新事实。
     */
    let snapshot = null;
    /** G8 一次性适配：load 时若从旧 schema 迁移上来，置位等 migrateIfNeeded() 落盘 */
    let schemaPendingWrite = false;
    /**
     * 坏文件先留一份再降级。
     *
     * 只留最近 3 份：一个反复损坏的文件不该每月堆 3 份含聊天原文的小文件。
     */
    function quarantine(text, why) {
        try {
            const dir = dataDir();
            const base = 'memory.json';
            const bak = join(dir, `${base}.corrupted.${Date.now()}`);
            writeFileSync(bak, text, 'utf8');
            const prefix = `${base}.corrupted.`;
            const all = readdirSync(dir).filter((n) => n.startsWith(prefix)).sort();
            for (const n of all.slice(0, -3)) {
                try {
                    unlinkSync(join(dir, n));
                }
                catch {
                    /* 清理失败不能拦住启动 */
                }
            }
            log(`记忆文件${why}，已备份到 ${bak}，按空记忆继续`);
        }
        catch (e) {
            log(`记忆文件${why}，备份也失败：${e?.message ?? e}`);
        }
    }
    /**
     * 把盘上的原始对象拍成内存形状。
     *
     * **从 `raw` 展开**，不是从空对象重建：以前这里是
     * `cache = { global, chats, personas }`，白名单漏了 `authz`——重启后读不到
     * 授权，而下一次 `save()` 还会把盘上那段**抹掉**，表现是「重启一次群主动
     * 就永久失效」。展开 raw 之后，别处写进来的字段都不会被白名单吃掉。
     */
    /**
     * 版本校验 + 逐级迁移。返回迁移后的对象，或 null（版本过高/非法，调用方隔离）。
     * 无 schemaVersion 的老库当 v1——这是"只增不减"的底线。
     */
    function migrateSchema(raw) {
        const v = raw.schemaVersion === undefined ? 1 : Number(raw.schemaVersion);
        if (!Number.isInteger(v) || v < 1)
            return null;
        /** 高版本文件绝不能读：用旧代码写回去会静默丢掉新版本字段 */
        if (v > MEMORY_SCHEMA_VERSION)
            return null;
        let out = { ...raw };
        for (let from = v; from < MEMORY_SCHEMA_VERSION; from += 1) {
            const step = SCHEMA_MIGRATIONS[from];
            if (typeof step !== 'function')
                return null;
            out = step(out) || out;
        }
        out.schemaVersion = MEMORY_SCHEMA_VERSION;
        return out;
    }
    function normalizeMemory(raw) {
        const meta = raw.meta && typeof raw.meta === 'object' ? raw.meta : {};
        return {
            ...raw,
            global: Array.isArray(raw.global) ? raw.global.filter((x) => typeof x === 'string' && x) : [],
            /** 数组也是 object：漏判会让字符串键在 `JSON.stringify` 时被丢掉 */
            chats: raw.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats) ? raw.chats : {},
            meta: {
                global: meta.global && typeof meta.global === 'object' ? meta.global : {},
                /** 数组也是 object：留着数组会让 `meta.chats[chatId]` 恒为 undefined，权重/有效期一起失效 */
                chats: meta.chats && typeof meta.chats === 'object' && !Array.isArray(meta.chats)
                    ? meta.chats
                    : {},
            },
            /**
             * 按群的人设覆盖（模型用 `<<persona: 内容>>` 写）。
             *
             * 为什么放这儿：人格以前在 ai-chat 有一份 500 字的碎文本，
             * 跟这边的 `personas/*.md` 打架。现在只留一处——
             * 覆盖优先于 personas 文件，清掉就回到文件里那个人格。
             */
            personas: raw.personas && typeof raw.personas === 'object' && !Array.isArray(raw.personas)
                ? raw.personas
                : {},
        };
    }
    /** 盘上版本戳；文件不存在给 null（≠「读不动」，后者会抛别的错） */
    function stampOf() {
        try {
            const st = statSync(file());
            return { m: st.mtimeMs, s: st.size };
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                return null;
            /** 读不动（EBUSY 等）：当成"不知道"，宁可多读一次盘 */
            return { m: NaN, s: NaN };
        }
    }
    /** 这份缓存与盘上一致吗 */
    function cacheInSync() {
        const st = stampOf();
        if (!st)
            return cacheMtime === -1;
        return st.m === cacheMtime && st.s === cacheSize;
    }
    /** 记下「这份缓存 = 盘上这个版本」，并留一份快照供写前合并 */
    function markSynced() {
        const st = stampOf();
        cacheMtime = st ? st.m : -1;
        cacheSize = st ? st.s : -1;
        try {
            snapshot = cache ? JSON.parse(JSON.stringify(cache)) : null;
        }
        catch {
            snapshot = null;
        }
    }
    /** 结构相等（不看键序）：三方合并要判断"这条是不是本进程改过" */
    function deepSame(a, b) {
        if (a === b)
            return true;
        if (typeof a !== typeof b || a === null || b === null)
            return false;
        if (typeof a !== 'object')
            return false;
        if (Array.isArray(a) !== Array.isArray(b))
            return false;
        const ka = Object.keys(a);
        const kb = Object.keys(b);
        if (ka.length !== kb.length)
            return false;
        for (const k of ka) {
            if (!Object.prototype.hasOwnProperty.call(b, k))
                return false;
            if (!deepSame(a[k], b[k]))
                return false;
        }
        return true;
    }
    /**
     * A2 三方合并：`snapshot`（读进来时）→ `cur`（本进程改完的）对 `disk`（别人写的）。
     *
     * 三个方向都要对，少一条就出事：
     *   · 盘上的列表是**后来**的事实 → 以它为骨架；
     *   · 我们新增的（快照里没有）→ 补上，否则自己的写入白做；
     *   · 快照里有、盘上没了 = **别人删的** → 尊重删除，不复活；
     *   · 元数据/其它顶层键：本进程改过（与快照不同）用我们的，否则用盘上的。
     *
     * @returns {boolean} false = 合并不了（读不动 / 解析失败），调用方须放弃这次写入
     */
    function mergeWithDisk(cur) {
        let disk = null;
        try {
            disk = normalizeMemory(JSON.parse(readFileSync(file(), 'utf8')) || {});
        }
        catch (e) {
            if (e?.code === 'ENOENT')
                disk = normalizeMemory({});
            else {
                log(`记忆文件在写入前被改动且读不出来（${e?.code || e?.message}），这次不写`);
                return false;
            }
        }
        const base = snapshot || normalizeMemory({});
        const mergeList = (curList, baseList, diskList) => {
            const out = Array.isArray(diskList) ? diskList.slice() : [];
            const seen = new Set(out);
            for (const text of Array.isArray(curList) ? curList : []) {
                if (seen.has(text))
                    continue;
                /** 快照里就有、现在盘上没了 → 别人删的，不补 */
                if (Array.isArray(baseList) && baseList.includes(text))
                    continue;
                out.push(text);
                seen.add(text);
            }
            return out;
        };
        const mergeMeta = (curMap, baseMap, diskMap, texts) => {
            const out = {};
            for (const text of texts) {
                const c = curMap?.[text];
                const b = baseMap?.[text];
                const d = diskMap?.[text];
                const ours = c !== undefined && !deepSame(c, b);
                const pick = ours ? c : (d !== undefined ? d : c);
                if (pick !== undefined)
                    out[text] = pick;
            }
            return out;
        };
        const next = { ...cur };
        next.global = mergeList(cur.global, base.global, disk.global);
        next.meta = { ...(cur.meta || {}) };
        next.meta.global = mergeMeta(cur.meta?.global, base.meta?.global, disk.meta?.global, next.global);
        const chatIds = [...new Set([...Object.keys(disk.chats || {}), ...Object.keys(cur.chats || {})])];
        next.chats = {};
        next.meta.chats = {};
        for (const cid of chatIds) {
            const list = mergeList(cur.chats?.[cid], base.chats?.[cid], disk.chats?.[cid]);
            if (!list.length && !cur.meta?.chats?.[cid] && !disk.meta?.chats?.[cid])
                continue;
            next.chats[cid] = list;
            next.meta.chats[cid] = mergeMeta(cur.meta?.chats?.[cid], base.meta?.chats?.[cid], disk.meta?.chats?.[cid], list);
        }
        /** 其它顶层键（personas / authz / …）：本进程改过就用我们的，否则用盘上的 */
        for (const k of Object.keys(disk)) {
            if (k === 'global' || k === 'chats' || k === 'meta')
                continue;
            if (next[k] === undefined)
                next[k] = disk[k];
            else if (deepSame(cur[k], base[k]))
                next[k] = disk[k];
        }
        /** 就地改缓存：调用方手里握着的 `m` 还是同一个对象，写完继续有效 */
        for (const k of Object.keys(cur)) {
            if (!(k in next))
                delete cur[k];
        }
        Object.assign(cur, next);
        log('记忆写入前发现盘上已被改动，已合并（别人的新增/删除都保留）');
        return true;
    }
    function load() {
        if (cache && !ioFailed) {
            if (cacheInSync())
                return cache;
            /**
             * 盘上变了：别的进程（或面板手改）写过。**丢掉缓存重读**，
             * 绝不能拿旧快照继续当真相——那正是"丢更新"的入口。
             */
            log('记忆文件被外部改过，重读');
            cache = null;
            snapshot = null;
        }
        /**
         * 读失败过：**不能就此永久放弃**。
         *
         * 只认一次失败的话，一次瞬时 EBUSY 会让整个进程再也读不到、也再也不写
         * （`ioFailed` 挡住 `save()`），表现是「记忆突然全空、怎么改都不落盘」。
         * 按 5 秒节流重试：锁一解除就自己恢复；网络盘上也不至于每次访问都卡几秒。
         */
        if (ioFailed) {
            if (now() - lastRetryAt < RETRY_MS)
                return cache || normalizeMemory({});
            lastRetryAt = now();
        }
        let text;
        try {
            text = readFileSync(file(), 'utf8');
        }
        catch (e) {
            if (e?.code === 'ENOENT') {
                /** 首次运行：空记忆是**真的**空，可以写 */
                ioFailed = false;
                cache = normalizeMemory({});
                markSynced();
                return cache;
            }
            /** 读不动 ≠ 空：给空视图但禁止落盘，别把盘上还能救的内容盖掉 */
            ioFailed = true;
            lastRetryAt = now();
            log(`记忆读取失败（${e?.code || e?.message}），本次不写入，稍后自动重试`);
            cache = cache || normalizeMemory({});
            return cache;
        }
        let raw;
        try {
            raw = JSON.parse(text) || {};
        }
        catch (e) {
            quarantine(text, `不是合法 JSON（${e?.message ?? e}）`);
            ioFailed = false;
            cache = normalizeMemory({});
            markSynced();
            return cache;
        }
        if (typeof raw !== 'object' || Array.isArray(raw)) {
            quarantine(text, '顶层不是对象');
            ioFailed = false;
            cache = normalizeMemory({});
            markSynced();
            return cache;
        }
        /** schema 版本校验：高版本/非法版本隔离，老库无版本按 v1 迁移上来 */
        const rawV = raw.schemaVersion === undefined ? 1 : Number(raw.schemaVersion);
        const migrated = migrateSchema(raw);
        /** G8：从旧版本迁上来的，记一笔等启动时一次性落盘（不推算历史，只补空字段） */
        if (migrated && Number.isInteger(rawV) && rawV < MEMORY_SCHEMA_VERSION)
            schemaPendingWrite = true;
        if (!migrated) {
            quarantine(text, `schema 版本不认识（${String(raw.schemaVersion)}，支持 1..${MEMORY_SCHEMA_VERSION}）`);
            /**
             * 高版本文件：给空视图**但禁止写盘**。
             * 若这里设 ioFailed=false，之后任意 add()/save() 会用 v1 空库覆盖
             * 盘上的高版本文件——原件虽在 .corrupted 备份里，但新版本升级回来
             * 读到的是被降级的空库。"绝不写回"就靠这个标志守住。
             */
            ioFailed = true;
            lastRetryAt = now();
            cache = normalizeMemory({});
            return cache;
        }
        /** 读成功了：解除禁令（可能是从上次的故障里恢复） */
        ioFailed = false;
        cache = normalizeMemory(migrated);
        markSynced();
        return cache;
    }
    function save() {
        /**
         * **用当前缓存，不在这里 reload。**
         *
         * 调用方是「`const m = load()` → 改 `m` → `save()`」这个形状；
         * 如果这里再 `load()` 一次，而盘上恰好被别人改过，`load()` 会把
         * `cache` 换成一份**新对象**——调用方刚做的修改就随旧对象一起被丢掉，
         * 然后我们心平气和地把没改过的内容写回去，还返回 `true`。
         * 这正是这次要修的"丢更新"，不能自己再造一个。
         */
        const m = cache || load();
        /** 读盘失败过：这一轮绝不写，避免用空表覆盖盘上还能救的内容 */
        if (ioFailed)
            return false;
        /**
         * A2：写前再看一眼盘上有没有被别人改过。
         *
         * 原来这里是"直接整份覆盖"。两个进程（开发实例 + 运行副本、
         * 或 DSH 重启后旧进程没退）各自持有一份缓存时，后写的一方会把
         * 另一方刚写进去的事实**整块抹掉**，而且谁都不会报错。
         * 现在先比对版本戳：变了就三方合并（见 `mergeWithDisk`），
         * 合并不了（读不动）就放弃这次写入——宁可少写一条，不能覆盖一片。
         */
        if (!cacheInSync() && !mergeWithDisk(m))
            return false;
        try {
            /**
             * 写前留一份快照（只留一份 .prev），回滚/迁移出错时能拿回上一版。
             * 首次运行（文件还不存在）没有可快照的内容，跳过。
             * 快照失败不拦住正常写——它是保险，不是命门。
             */
            try {
                if (existsSync(file()))
                    copyFileSync(file(), `${file()}.prev`);
            }
            catch { /* 快照写不下去也要继续写正本 */ }
            /** 老库/首次运行没有版本字段，写盘时补上（懒升级，只读启动不惊动） */
            writeJsonAtomic(file(), { ...m, schemaVersion: MEMORY_SCHEMA_VERSION });
            /** 写完重记版本戳：下一次 save 才不会以为自己落后于盘上的自己 */
            markSynced();
            return true;
        }
        catch {
            /* 写不进去就算了，不能因为存记忆把这一轮弄挂 */
            return false;
        }
    }
    const clean = (f) => String(f ?? '').trim().slice(0, FACT_MAX);
    /**
     * 在 global / 本会话（含别名键）里找一条事实。
     *
     * 待跟进要能"先按本会话找、找不到再找全局"，所以返回命中的那一层，
     * 而不是只回一个文本。`key` 既认原文也认 id（面板给的是 id）。
     *
     * @returns {{list:string[], mm:object, text:string, chatId:string}|null}
     */
    function findFact(m, chatId, scope, key, aliases = []) {
        const k = String(key ?? '').trim();
        if (!k)
            return null;
        const pairs = scope === 'global'
            ? [[m.global, m.meta.global, 'global']]
            : (chatId ? [chatId, ...(Array.isArray(aliases) ? aliases : [])] : [])
                .map((c) => [m.chats[c], m.meta.chats[c], c]);
        for (const [list, mm, c] of pairs) {
            if (!Array.isArray(list) || !mm)
                continue;
            const text = list.find((t) => t === k || factIdOf(t) === k);
            if (text)
                return { list, mm, text, chatId: c };
        }
        return null;
    }
    /**
     * 往一层里放一条，必要时按分数淘汰。
     *
     * @param {string[]} list
     * @param {object} metaMap 这一层的元数据（会被就地修改）
     * @param {string} fact
     * @param {{w?:number, src?:object, at?:number}} [opts]
     * @returns {string[]} 新的列表
     */
    /**
     * @param {string[]|null} [dropped] 因容量被挤掉的事实会追加到这里（A3）。
     *   调用方拿得到它，才能说「这条没能进库」，而不是让 `save()` 成功
     *   就以为一切正常——写盘成功 ≠ 这条还在库里。
     */
    function addInto(list, metaMap, fact, opts = {}, dropped = null) {
        const f = clean(fact);
        if (!f)
            return list;
        const t = Number(opts.at) > 0 ? Number(opts.at) : now();
        const old = metaMap[f];
        // 收口在这里：所有写入路径（模型标记、面板手记、以后新增的）都过一遍
        const src = normalizeSrc(opts.src);
        /**
         * 这条事实**关于谁**（稳定 id）。只在调用方明确给时落盘：
         * 老调用点不传 → 字段不出现，老库字节不变（默认行为零变化的落点）。
         * 空值不覆盖已有归属——重提一句没带归属，不该把之前判定的归属抹掉。
         */
        const about = String(opts.about ?? '').trim().toLowerCase().replace(/^@+/, '').slice(0, 64);
        /**
         * 写入闸门：这个人已经「不再记住」了，就别再把他的事写进来。
         * 返回原列表而不是报错——调用方不该因为一条被挡掉的事实而中断整轮。
         */
        if (!visible(f, { about }))
            return list;
        /**
         * 调用方不传 = **没表态**（不是"说这是真的"）。
         *
         * 区分这两种很重要：老调用点、`<<remember>>`、面板手记都不传，
         * 它们不该把一条"听说的"顺手升成事实；只有显式传 `status:'fact'`
         * （= 又一次亲口确认）才允许升级。
         */
        const nextStatus = FACT_STATUSES.includes(opts.status) ? opts.status : '';
        /**
         * 同槽位取代：这次记的和某条旧说法几乎是同一句，就给旧的打 `until`。
         *
         * 为什么要有：没有它，「主人住在杭州」和「主人住在杭州市」会同时留在
         * 库里、同时注入，白占两个名额，模型还得自己挑一条。
         *
         * 判定**故意用字面相似度**、不调模型：
         *   · 它只抓"同一句改了个尾巴"这一类，抓不到「搬到上海」那种语义改口
         *     —— 那是另一件事，要模型判定，不是调阈值能解决的；
         *   · 好处是零成本、可测、当场生效，而且宁漏不误（阈值 0.75）。
         *
         * 旧条目**不删**，只打时间戳（和 `graph.js` 的双时态一个路子）：
         * 面板还看得见历史，注入只取活的。
         */
        const supersede = () => {
            if (f.length < SUPERSEDE_MIN_LEN)
                return;
            for (const other of list) {
                if (other === f)
                    continue;
                const om = metaMap[other];
                if (om?.until)
                    continue; // 已经是历史了，不重复打
                /**
                 * 时间护栏：只让「不早于对方」的说法顶替对方。
                 * 继承会原样带回来源的 at（面板明示「事发时间要跟着走」），
                 * 于是可能拿 60 天前的旧说法去顶替目标库里今天才记的新说法——
                 * until 被写成过去，新说法反而移出注入队列。旧 at 只作历史时间戳，
                 * 不赋予它「更晚」的效力；老数据没有 at（NaN）时不拦，保持原行为。
                 */
                if (Number(om?.at) > t)
                    continue;
                if (other.length < SUPERSEDE_MIN_LEN)
                    continue;
                if (similarityOf(other, f) < SUPERSEDE_SIM)
                    continue;
                if (conflicting(other, f))
                    continue; // 过敏 / 不过敏、3 栋 / 4 栋：不是改口，都留着
                /**
                 * 跨级顶替护栏：听说的关不掉本人说的、猜的谁都关不掉。
                 *
                 * 为什么只拦跨级：模型把真实改口（"我搬到上海了"）误标成 hearsay 时，
                 * 硬拦会让旧事实**永远改不掉**，两条矛盾长期并存——比被顶掉更糟。
                 * 同级的照旧取代，人工入口（`<<remember>>`、面板手记）恒为 fact。
                 */
                if (!canSupersede(nextStatus, om?.status))
                    continue;
                /**
                 * 阶段8：除了打 until，再记下"被哪一条顶掉"——存新条目的稳定 id
                 * （factIdOf 由正文派生，不落正文副本，省空间）。没有它时，
                 * memory-history 只能靠相似度推断配对、不能宣称因果链（见该文件头注释）。
                 */
                /**
                 * `updatedAt` 一起写：这是"这条被改动过"的结构性修改。
                 * 不写 `changes` 事件——`until` + `supersededBy` 已经能还原整条链
                 * （见 `changesOf` 上方注释：不造双份真相）。
                 */
                metaMap[other] = {
                    ...om,
                    until: t,
                    supersededBy: factIdOf(f),
                    updatedAt: t,
                    /**
                     * B3：被顶掉的 core 不再"永久"。
                     * 它已经不作数了，继续占着 `TIER_DECAY.core = 0` 的永不衰减位置
                     * 只会把活着的新事往后挤。只在原来是 core 时才写，老库字节不变。
                     */
                    ...(om.tier === 'core' ? { tier: 'long' } : {}),
                };
            }
        };
        if (list.includes(f)) {
            /**
             * 又提了一次同一件事 —— 加权重，不加条目。
             *
             * 反复被提到的才是他真正在意的事。这比单纯按时间排队更接近人怎么记东西：
             * 「我生日是三月五号」被说过五次，不该因为今天新记了五条杂事就被挤掉。
             *
             * 如果这条**自己**已经是历史（被后来的说法取代过），这次重提就是
             * 重新确认 —— 把 `until` 清掉，让它回到活的那一批。
             */
            const next = {
                ...old,
                w: Math.min(W_MAX, (Number(old?.w) > 0 ? Number(old.w) : 1) + W_BUMP),
                at: t,
                src: src || old?.src || null,
                /** 重提一次不降级（听说的再听一遍还是听说的）；明确说了一次算确认，可升到 fact */
                status: strongerStatus(old?.status, nextStatus),
            };
            if (next.until) {
                next.until = null;
                next.supersededBy = null;
            }
            /**
             * 双时态：重提不改"这是什么种类 / 事发何时"——它们是事实的属性，
             * 不是每次陈述的属性。只在原来缺失时补一次（老库升级）。
             */
            if (!FACT_KINDS.includes(next.kind) && FACT_KINDS.includes(opts.kind))
                next.kind = opts.kind;
            if (!Number.isFinite(Number(next.occurredAt)) && Number(opts.occurredAt) > 0)
                next.occurredAt = Number(opts.occurredAt);
            /** 显式指令重提仍是指令（不会因为再提一次就降级成普通事实） */
            if (opts.directive === true)
                next.directive = true;
            /** 归属：只在这次明确给了才改，没给就保留原归属（老库没有则继续没有） */
            if (about)
                next.about = about;
            /**
             * 标签：只在调用方明确给时改，没给就保留原标签（重提一句不该悄悄抹掉归类）。
             * 给空数组 = 显式清空（面板清标签用），此时删字段保持老库字节不变。
             */
            if (Array.isArray(opts.tags)) {
                const nt = normalizeTags(opts.tags);
                if (nt.length)
                    next.tags = nt;
                else
                    delete next.tags;
            }
            /**
             * 重提＝一次 reinforce 证据。调用方给了 `opts.evidence`（出处摘要）才累计；
             * 老调用点不传，行为与字节都不变。跨级顶替护栏不受影响——证据只动
             * confidence，不动 status（`canSupersede` 仍在 supersede() 里守）。
             */
            if (opts.evidence) {
                writeEvidence(next, applyEvidence(old, 'reinforce', opts.evidence, evidenceGuardOpts(opts)));
                /**
                 * B1 自动升档：证据够了就往深一级走（short→long→core）。
                 * 只在真有证据写进来时判——老调用点不传 evidence，这一行不执行，
                 * 行为与字节都不变；也不会出现"被注入就升档"的加冕。
                 */
                const grown = growTier(next);
                if (grown !== (FACT_TIERS.includes(next.tier) ? next.tier : 'long'))
                    next.tier = grown;
            }
            /** fact 是默认值，不落盘——老库、普通事实的字节与升级前完全一致 */
            if (next.status === 'fact')
                delete next.status;
            metaMap[f] = next;
            supersede();
            return list;
        }
        list.push(f);
        /** 面板「加一颗」可以直接给重要度与层级（可选；老调用方不传，行为不变） */
        /**
         * memory-review 契约的事实重要度（0..1，只影响衰减 τ）：夹紧后落 `meta.importance`；
         * 缺省/非数字/布尔不写该字段——老调用方与老库字节不变。
         */
        const impRaw = opts.importance;
        const impNum = impRaw === undefined || impRaw === null || impRaw === '' || typeof impRaw === 'boolean'
            ? NaN : Number(impRaw);
        const fresh = {
            w: Number(opts.w) > 0 ? Number(opts.w) : 1, at: t, src,
            ...(opts.pin !== undefined ? { pin: clamp01(opts.pin) } : {}),
            ...(FACT_TIERS.includes(opts.tier) ? { tier: opts.tier } : {}),
            ...(Number.isFinite(impNum) ? { importance: clamp01(impNum) } : {}),
            ...(nextStatus && nextStatus !== 'fact' ? { status: nextStatus } : {}),
            /** 双时态：只在调用方明确给时才落盘，老调用方字节不变 */
            ...(FACT_KINDS.includes(opts.kind) && opts.kind !== 'world' ? { kind: opts.kind } : {}),
            ...(Number(opts.occurredAt) > 0 ? { occurredAt: Number(opts.occurredAt) } : {}),
            /** E1 显式指令："记住不要做X"当硬规则注入，不混在普通事实里被淘汰 */
            ...(opts.directive === true ? { directive: true } : {}),
            /** E3 条目级时效：只在显式给时落盘，老调用方字节不变 */
            ...(Number(opts.validFrom) > 0 ? { validFrom: Number(opts.validFrom) } : {}),
            ...(Number(opts.validUntil) > 0 ? { validUntil: Number(opts.validUntil) } : {}),
            /** 标签：默认 [] 不落盘，老库与旧调用方字节不变 */
            ...(normalizeTags(opts.tags).length ? { tags: normalizeTags(opts.tags) } : {}),
            /** 归属：只在明确给时落盘，老调用方字节不变 */
            ...(about ? { about } : {}),
        };
        /** 新建就带出处＝第一条证据；老调用点不传 evidence，这一行是空操作 */
        if (opts.evidence)
            writeEvidence(fresh, applyEvidence({}, 'reinforce', opts.evidence, evidenceGuardOpts(opts)));
        metaMap[f] = fresh;
        supersede();
        /**
         * 容量（面板「记忆库」可调）。
         *
         * `total` 是总条数上限（默认还是 40，与升级前一致）；
         * `perTier` 是每层额外配额（short/long/core），0 或不填 = 不限。
         * 先按层裁超额的，再按总数裁——这样「临时」那层不会把长期的全挤掉。
         */
        let cap = {};
        try {
            cap = capacityOf?.() || {};
        }
        catch {
            cap = {};
        }
        const total = Number(cap.total) > 0 ? Math.max(1, Math.floor(Number(cap.total))) : FACTS_MAX;
        const perTier = cap.perTier && typeof cap.perTier === 'object' ? cap.perTier : {};
        let kept = list;
        for (const [tier, quota] of Object.entries(perTier)) {
            const q = Math.floor(Number(quota)) || 0;
            if (q <= 0)
                continue;
            const inTier = kept.filter((x) => (FACT_TIERS.includes(metaMap[x]?.tier) ? metaMap[x].tier : 'long') === tier);
            if (inTier.length <= q)
                continue;
            const ranked = inTier
                .map((x, i) => ({ x, i, s: scoreOfFact(metaMap[x], t) }))
                .sort((a, b) => b.s - a.s || b.i - a.i);
            const drop = new Set(ranked.slice(q).map((r) => r.x));
            if (dropped)
                for (const x of drop)
                    dropped.push(x);
            for (const x of drop)
                delete metaMap[x];
            kept = kept.filter((x) => !drop.has(x));
        }
        if (kept.length <= total)
            return kept;
        /**
         * 超了：按分数留前 40 条，同分时**新的优先**。
         *
         * 同分新的优先，是为了让没有元数据的老库表现跟以前（FIFO）一模一样——
         * 升级不该顺手把人家存了很久的事换一批。
         */
        const scored = kept
            .map((text, i) => ({ text, i, s: scoreOfFact(metaMap[text], t) }))
            .sort((a, b) => b.s - a.s || b.i - a.i);
        const keep = new Set(scored.slice(0, total).map((x) => x.text));
        if (dropped)
            for (const text of kept)
                if (!keep.has(text))
                    dropped.push(text);
        for (const text of kept)
            if (!keep.has(text))
                delete metaMap[text];
        return kept.filter((text) => keep.has(text));
    }
    /**
     * D11 retention：按 (scope, chatId, 正文) 精确定位一条事实。
     *
     * 不复用 `supersede()` / `remove()`：前者按关键词 `includes` 找、命中多条
     * 就「不猜」返回失败，拿完整正文当 needle 还会误伤「约定：A」与「约定：A 补充」；
     * 后者是关键词抹除，两个后端都按覆盖率删，同样会误伤。dry-run 已经算出
     * 精确的三元组，这里只认完全相等。
     */
    function locateFact(m, it) {
        const scope = String(it?.scope || 'global');
        const chatId = String(it?.chatId || '');
        const text = String(it?.text ?? it?.id ?? '');
        if (!text)
            return null;
        if (scope === 'chat') {
            if (!chatId)
                return null;
            const list = m.chats?.[chatId];
            const mm = m.meta.chats?.[chatId];
            if (!Array.isArray(list) || !mm || !list.includes(text))
                return null;
            return { list, mm, text };
        }
        if (!Array.isArray(m.global) || !m.global.includes(text))
            return null;
        return { list: m.global, mm: m.meta.global, text };
    }
    return {
        /**
         * 丢掉内存缓存，下次读盘重来。
         *
         * 「一键改写 / 一键回退」会直接覆盖 `memory.json`。不清缓存的话，
         * 下一次 `save()` 会把内存里那份旧数据原样写回去，把刚恢复的文件又盖掉——
         * 用户点了「回退」，看起来成功了，一刷新数据还是改写后的。
         */
        reload() {
            cache = null;
            /** 快照也清掉：否则下次写前合并会拿一份过期基准去算"谁改了什么" */
            snapshot = null;
            /**
             * 也要清掉读失败标记：`reload()` 就是「请重新读一次盘」的显式请求
             * （一键改写 / 一键回退之后必调）。不清的话，之前一次瞬时读故障会让
             * 后面所有 `save()` 继续被拒——用户点了回退，看着成功，实际没落盘。
             */
            ioFailed = false;
        },
        /**
         * 读两层（正文）。签名不变——注入路径和面板都按字符串用。
         *
         * **只返回活的**：被取代的说法（`meta.until` 有值）不进这里。
         * 默认安全优先 —— 谁拿 `list()` 去拼提示词都不会把历史说法带进去。
         * 要看历史的用 `listFull()`。
         *
         * `aliases` 是这个会话的备用键（号码 + 该号码名下的所有 openid）。
         * 换机器人之后旧事实在旧键下面，靠它才读得到；不传就是老行为。
         */
        list(chatId, aliases = []) {
            const m = load();
            const c = collectChat(m, chatId, aliases);
            const alive = (arr, mm) => (Array.isArray(arr) ? arr : [])
                .filter((text) => !mm?.[text]?.until && !mm?.[text]?.archivedAt)
                /** E3 时效：还没生效 / 已过期的条目不当"活事实"给调用方 */
                /** 用注入的 now，不直接用 Date.now()——测试/补跑历史时口径才一致 */
                .filter((text) => isValidAt(mm?.[text], now()))
                /** 按人遗忘：被遗忘者的条目对调用方不存在（**只过滤返回行，不改盘**） */
                .filter((text) => visible(text, mm?.[text]));
            return {
                global: alive(m.global, m.meta.global),
                chat: alive(c.list, c.meta),
            };
        },
        /**
         * 按「重要度 × 时间衰减」排序的正文，**注入用这个**。
         *
         * 为什么不能再用 `list().slice(-N)`：数组是插入序，取尾部等于取
         * "最近记的"，跟权重毫无关系。一条被反复强调（w=5）的事只要最近
         * 没人再提，就永久沉在数组前段——平时那 6 个名额永远轮不到它，
         * 只有每 15 轮的 deep 才可能露一次。权重于是只服务于淘汰，
         * "记得牢"的那半根本没接上。
         *
         * 排序键和 `addInto` 的淘汰排序**必须一致**（`b.s - a.s || b.i - a.i`）：
         * 否则"留得下"和"看得见"是两套口径，会出现"它还在库里，但你永远
         * 看不到它"这种最难查的状态。
         *
         * 深度重注（deep）也用这个顺序，但**不截断**：全量照给，只是让
         * `fitBudget` 万一要砍时，砍掉的是分数低的尾巴而不是最新的几条。
         *
         * 历史（`until`）不参与排序：它不注入，排进来只会白占名额。
         * `guess`（猜的）同理不注入。
         *
         * @param {{annotate?:boolean}} [opts] `annotate:true` 时给 `hearsay` 加「（听说的）」后缀，
         *   只在拼提示词时用；其它调用方要原文
         */
        listRanked(chatId, aliases = [], opts = {}) {
            const annotate = opts?.annotate === true;
            /**
             * E1：deep 段会单独置顶注入 directive，这里就要跳过，免得同一条说两遍。
             * 默认 false——非 deep 时 directive 仍当普通事实，不会凭空消失。
             */
            const skipDirective = opts?.skipDirective === true;
            /** B3：deep 段单独提示"可能过时"，普通 facts 段就别再说一遍 */
            const skipStale = opts?.skipStale === true;
            const m = load();
            const t = now();
            /**
             * 从别名键读来的事实用 `scoreOfAliasFact`：衰减最多打一次对折。
             *
             * 完全按天数衰减，90 天前的老事只剩 0.125，`slice(0, 3)` 永远轮不到；
             * 完全不衰减，又会以浮点误差赢过刚说的话。所以给下限，不给奖励。
             *
             * 排序三层：
             *   1. 分数高的先
             *   2. **同分时当前键优先**——这一层必须显式写，不能靠下标：
             *      下标是插入序，别名的下标更大，`b.i - a.i` 会让别名反赢
             *   3. 同一组里同分新的优先（老行为，升级不该换一批）
             */
            const rank = (list, mm, noDecay) => (Array.isArray(list) ? list : [])
                /**
                 * `guess`（模型猜的）不参与注入，但**留在库里**给面板看。
                 *
                 * 这里必须是**黑名单**（`!== 'guess'`），不能写白名单（`=== 'fact'`）：
                 * 老库一条 status 都没有，白名单会把它们一次性全滤掉——升级即失忆。
                 */
                .filter((text) => !mm?.[text]?.until && !mm?.[text]?.archivedAt
                && isValidAt(mm?.[text], t)
                /** 按人遗忘：浅注入与 deep 都用这一处，漏了就是「档案清了她还知道他」 */
                && visible(text, mm?.[text])
                && statusOf(mm?.[text]) !== 'guess'
                && !(skipDirective && mm?.[text]?.directive === true)
                && !(skipStale && ['stale', 'weakening'].includes(trendOf(evidenceOf(mm?.[text]).evidence, t)))
                /** 标签过滤：不传 opts.tags 时 matchTags 恒 true，注入路径逐字不变 */
                && matchTags(mm?.[text]?.tags, opts?.tags, opts?.tagsMode))
                .map((text, i) => {
                const meta = mm?.[text];
                const alias = Boolean(noDecay?.has(text));
                const s = alias ? scoreOfAliasFact(meta, t) : scoreOfFact(meta, t);
                return { text, i, s, alias, st: statusOf(meta) };
            })
                .sort((a, b) => b.s - a.s || (a.alias === b.alias ? b.i - a.i : a.alias ? 1 : -1))
                /**
                 * 「（听说的）」是**可选**的渲染标注，默认不加：
                 * `listRanked` 还被扩展读接口和巩固的对照清单用着，那些地方要的是原文。
                 * 只有真正拼进提示词的 `memoryStatic` 才传 `annotate: true`。
                 */
                .map((x) => (annotate && x.st === 'hearsay' ? `${x.text}（听说的）` : x.text));
            const c = collectChat(m, chatId, aliases);
            return {
                global: rank(m.global, m.meta.global, null),
                chat: rank(c.list, c.meta, c.fromAlias),
            };
        },
        /**
         * 带权重、出处和**历史**的版本（面板、调试用）。
         *
         * 单独开一个方法而不是让 `list()` 返回对象：`list()` 有四处调用点，
         * 全都要跟着改的话，漏一处就是「注入里出现 `[object Object]`」。
         *
         * `until` 有值 = 这条被后来的说法取代了，仍然留着但不注入。
         */
        listFull(chatId, aliases = [], opts = {}) {
            const m = load();
            const one = (list, mm) => (Array.isArray(list) ? list : [])
                /** 按人遗忘：deep 派生块从这里取，必须在映射前就滤掉 */
                .filter((text) => visible(text, mm?.[text]))
                .map((text) => {
                const x = mm?.[text] || {};
                return {
                    text,
                    id: factIdOf(text),
                    w: Number(x.w) > 0 ? Number(x.w) : 1,
                    at: Number(x.at) || 0,
                    src: x.src || null,
                    until: Number(x.until) > 0 ? Number(x.until) : null,
                    /**
                     * 可信度：面板据此标「听说的 / 猜的」。
                     * 老数据没有这个字段，`statusOf` 一律给 `fact`——不写回磁盘。
                     * `speaker` 从出处里取，只作展示/以后重判用，不参与打分。
                     */
                    status: statusOf(x),
                    speaker: String(x.src?.speaker ?? ''),
                    /**
                     * 这条事实**关于谁**（稳定 id：QQ 号优先，其次 openid）。
                     * 老库没有这个字段 → 空串，表示"不知道关于谁"，按人遗忘时
                     * 一律保留（宁漏不误）。不写回磁盘。
                     */
                    about: String(x.about || ''),
                    /** 相关链接（别的 fact 的稳定 id）：面板显示「相关 N」，不参与注入 */
                    links: Array.isArray(x.links) ? x.links.map(String) : [],
                    /** 以下都是可选扩展字段，老库没有时给默认，不写回磁盘 */
                    tier: FACT_TIERS.includes(x.tier) ? x.tier : 'long',
                    /** A2 双时态：种类 + 事发时间（缺省回退到 at，老库表现不变） */
                    kind: kindOf(x),
                    occurredAt: occurredOf(x, Number(x.at) || 0),
                    /** E1 显式指令：面板/注入都要认得出 */
                    directive: x.directive === true,
                    /** E3 时效区间 */
                    validFrom: Number(x.validFrom) > 0 ? Number(x.validFrom) : null,
                    validUntil: Number(x.validUntil) > 0 ? Number(x.validUntil) : null,
                    pin: clamp01(x.pin),
                    archivedAt: Number(x.archivedAt) > 0 ? Number(x.archivedAt) : null,
                    reviewedAt: Number(x.reviewedAt) > 0 ? Number(x.reviewedAt) : null,
                    /** G8 注入热度：老库缺省 0，不写回盘 */
                    hitDays: Math.max(0, Math.trunc(Number(x.hitDays) || 0)),
                    lastHitDay: String(x.lastHitDay || ''),
                    lastHit: Number(x.lastHit) > 0 ? Number(x.lastHit) : 0,
                    /**
                     * 4a：保留度系数与显式复习次数。
                     *
                     * 面板要把两个来源分开显示——`hitDays` 是"模型真引用过"，
                     * `reviewCount` 是"用户手动标过"。混成一个数就回到了
                     * 「同名不同物」那个坑里。老库缺省给 0.5 / 0，不写回盘。
                     */
                    importance: Number.isFinite(Number(x.importance))
                        ? Math.max(0, Math.min(1, Number(x.importance)))
                        : 0.5,
                    reviewCount: Math.max(0, Math.trunc(Number(x.reviewCount) || 0)),
                    lastReviewAt: Number(x.lastReviewAt) > 0 ? Number(x.lastReviewAt) : null,
                    brightness: brightnessOf(x, Date.now()),
                    /** 证据账本：老库给默认（0 条 / 满信念），不写回盘 */
                    ...evidenceOf(x),
                    /** 趋势是算出来的（对标 Hindsight 的 computed_field），不存在盘上 */
                    trend: trendOf(evidenceOf(x).evidence),
                    /** 标签：老库没有就是空数组，不写回盘（面板据此显示/筛选） */
                    tags: normalizeTags(x.tags),
                };
            });
            const c = collectChat(m, chatId, aliases);
            /**
             * 按标签筛的是**事实层**（不是日记表，那是另一套存储）。
             * 不传 opts.tags 就原样返回全量——面板默认视图逐字不变。
             */
            const pick = (rows) => {
                const wanted = normalizeTags(opts?.tags);
                return wanted.length ? rows.filter((r) => matchTags(r.tags, wanted, opts?.tagsMode)) : rows;
            };
            return {
                global: pick(one(m.global, m.meta.global)),
                chat: pick(one(c.list, c.meta)),
            };
        },
        /**
         * 给一条已存在的记忆记一次证据判定（显式入口，供巩固 / 未来的 decide 模型用）。
         *
         * 为什么单独开方法而不是塞进 `add()`：`weaken` / `contradict` 要改的是
         * **已有**信念的置信度，不是新记一条事实。走 `add()` 会触发 supersede/
         * 容量淘汰那一整套，语义不对。这里只按 (scope,chatId,正文) 精确定位一条，
         * 改证据字段，不动 w / status / until。
         *
         * 同样守跨级护栏的定位口径：只认完全相等，不猜、不模糊匹配（同 locateFact）。
         *
         * U43 批 C：`opts` 可带 `{ stabilityGuard, now }`（也可作为第 5 参对象传入）——
         * 仅 `guard.facts === true` 时对当日正向净增生效；不传与老调用逐字节一致。
         *
         * @returns {{ok:boolean, why?:string, confidence?:number, proofs?:number}}
         */
        recordEvidence(chatId, text, relation, evidence = null, scope = 'global', opts = null) {
            if (scope && typeof scope === 'object') {
                opts = scope;
                scope = 'global';
            }
            const m = load();
            const hit = locateFact(m, { scope, chatId, text });
            if (!hit)
                return { ok: false, why: 'not_found' };
            if (!EVIDENCE_RELATIONS.includes(relation))
                return { ok: false, why: 'bad_relation' };
            const next = applyEvidence(hit.mm[hit.text], relation, evidence, evidenceGuardOpts(opts));
            writeEvidence(hit.mm[hit.text], next);
            /**
             * B1：只有 reinforce 才升档。weaken/contradict 虽然也记一条证据，
             * 但那是"反证变多"，不该让这条事实更深——否则越被反驳越永久。
             */
            if (relation === 'reinforce') {
                const target = hit.mm[hit.text];
                const grown = growTier(target);
                if (grown !== (FACT_TIERS.includes(target.tier) ? target.tier : 'long'))
                    target.tier = grown;
            }
            else {
                /**
                 * B3：反证也要能降。`growTier` 只在 reinforce 时调，所以这里补一刀——
                 * 否则一条 core 被反驳到 confidence 0.2 也仍然是"永不衰减"，
                 * 护栏只挡住了升档，没管住已经在顶上的。
                 */
                const target = hit.mm[hit.text];
                if (target.tier === 'core' && Number(target.confidence) < 0.5)
                    target.tier = 'long';
            }
            save();
            return { ok: true, confidence: next.confidence, proofs: next.proofs };
        },
        /**
         * 记一条。
         *
         * @param {'global'|'chat'} scope 默认 global —— 用户说"记住 XX"多半是关于他自己
         * @param {{w?:number, status?:'fact'|'hearsay'|'guess', src?:{journalId?:string, eventIds?:string[], speaker?:string, at?:number}, at?:number, evidence?:{kind?:string,detail?:string,at?:number}}} [opts]
         *   `status` 不传 = `fact`（手记、`<<remember>>`、老调用点都是这一档）
         *   `evidence` 传了才累计证据账本（重提=reinforce），老调用点不传行为不变
         */
        add(chatId, fact, scope = 'global', opts = {}) {
            const m = load();
            /**
             * A3：调用方可以传 `opts.dropped: []` 进来收"因容量被挤掉的事实"。
             *
             * 为什么不改返回值：`add()` 的布尔返回值被 `apply-markers`、面板、
             * 巩固、测试共十几处当真假用，改成对象会静默把 `=== false` 全变成 false
             * （"没记上"永远不触发）。收集数组是加法，老调用点一个字都不用改。
             */
            const dropped = Array.isArray(opts.dropped) ? opts.dropped : null;
            if (scope === 'chat') {
                if (!chatId)
                    return false;
                const cur = Array.isArray(m.chats[chatId]) ? m.chats[chatId] : [];
                const mm = (m.meta.chats[chatId] = m.meta.chats[chatId] || {});
                m.chats[chatId] = addInto(cur, mm, fact, opts, dropped);
            }
            else {
                m.global = addInto(m.global, m.meta.global, fact, opts, dropped);
            }
            /**
             * **把落盘结果如实回给调用方**（2026-11 复核）。
             *
             * `save()` 在读盘失败（`ioFailed`）或写不进去时返回 false。以前这里
             * 无条件 `return true`：工具回「记住了」、面板回 `ok:true`，可 5 秒后
             * 重读成功时 `cache` 会被盘上内容整体替换——那条事实**内存和磁盘都没了**，
             * 而模型以为记住了。
             *
             * 注意：**写盘成功 ≠ 这条还在库里**（容量满了会挤掉一条）。要分清这层
             * 的调用方传 `dropped` 数组进来，见上面 A3 的说明。
             */
            return save();
        },
        /**
         * 这里原本有个 `touch()`：注入进提示词、这一轮又确实回了话，就给
         * 这条事实 +0.5 权重。**故意删掉的，别加回来。**
         *
         * 两个理由：
         *   1. 它从写下来那天起就**没有任何生产调用点**（只有测试调过），
         *      注释却写得像在生效 —— 比没有这个方法更误导。
         *   2. 语义现在是错的。`listRanked` 让"被注入"直接影响"下次还注不注"，
         *      再叠一层"被注入就加分"，就是注入即加冕：越常被注入的越容易被
         *      注入，列表冻结，再也换不出一批新的。
         *
         * 同一个坑在日记那边踩过并锁死了：`journal.js` 的 `accessed`
         * **只由检索写入，自动注入不算**，`test/memory.test.js` 有断言。
         * facts 走同一条结论 —— **自己读到、自己整理，不强化**。
         */
        /**
         * 把「旧说法」标记为已被取代（打 `until`），**不删除**。
         *
         * 和 `remove` 的区别：remove 是「这件事不许存在」（连日记一起抹），
         * supersede 是「这件事过时了」——面板还看得见历史，注入只取活的。
         *
         * 为什么需要它：`addInto` 里的同槽位取代只认**字面相似**（0.75），
         * 抓不到「住在杭州」→「搬到上海」这种语义改口。那条路径上模型给不了
         * 帮助（它不知道哪条旧的），所以给一个**显式**入口：
         * 模型说「改成 X，旧的用 Y 找」，这里按 Y 去定位。
         *
         * 定位规则：
         *   · 只搜**活着的**（已经有 `until` 的不再参与，避免连环替换）
         *   · 命中 0 条 → 不猜，返回失败让调用方决定（通常是"只记新的"）
         *   · 命中多条 → 也不猜，把候选带回去；猜错等于关掉一条无关的记忆
         *
         * @param {string} chatId
         * @param {string} needle 旧说法里的片段
         * @param {{at?:number}} [opts]
         * @returns {{ok:boolean, text?:string, scope?:string, why?:string, candidates?:string[]}}
         */
        /**
         * 建立「相关链接」（由巩固里那次模型判定调用）。
         *
         * 为什么判据不在这一层：字符相似度在这件事上是**反的**（本仓实测
         * 「狗叫 Max」vs「带 Max 露营」0.21，而「喜欢咖啡」vs「喜欢喝茶」0.57），
         * 任何阈值都会既漏又误。所以判断交给模型，这里只做**校验与落账**：
         * 两条都必须在这一层、都还活着、不是同一条，否则整对丢弃（宁漏不误）。
         *
         * @returns {{ok:boolean, linked:number, why?:string}}
         */
        link(chatId, aText, bText, { scope = 'chat' } = {}) {
            const m = load();
            const layer = scope === 'global'
                ? { list: m.global, mm: m.meta.global }
                : (() => {
                    const id = String(chatId || '');
                    return { list: m.chats[id], mm: m.meta.chats[id] };
                })();
            const a = String(aText ?? '').trim();
            const b = String(bText ?? '').trim();
            if (!a || !b || a === b)
                return { ok: false, linked: 0, why: '两条得都不一样且有内容' };
            const { list, mm } = layer;
            if (!Array.isArray(list) || !mm)
                return { ok: false, linked: 0, why: '这一层没有事实' };
            if (!list.includes(a) || !list.includes(b))
                return { ok: false, linked: 0, why: '有一句不在这一层' };
            if (mm[a]?.until || mm[b]?.until || mm[a]?.archivedAt || mm[b]?.archivedAt) {
                return { ok: false, linked: 0, why: '已作废/已归档的不链' };
            }
            addLink(mm[a], factIdOf(b));
            addLink(mm[b], factIdOf(a));
            save();
            return { ok: true, linked: 1 };
        },
        supersede(chatId, needle, opts = {}) {
            const w = String(needle ?? '').trim();
            if (!w)
                return { ok: false, why: '要替换的旧说法不能为空' };
            const m = load();
            const at = Number(opts.at) > 0 ? Number(opts.at) : now();
            const pools = [{ scope: 'global', list: m.global, mm: m.meta.global }];
            if (chatId && m.chats?.[chatId]) {
                m.meta.chats[chatId] = m.meta.chats[chatId] || {};
                pools.push({ scope: 'chat', list: m.chats[chatId], mm: m.meta.chats[chatId] });
            }
            const hits = [];
            for (const p of pools) {
                for (const text of Array.isArray(p.list) ? p.list : []) {
                    if (p.mm?.[text]?.until)
                        continue;
                    if (String(text).includes(w))
                        hits.push({ scope: p.scope, text, mm: p.mm });
                }
            }
            if (!hits.length)
                return { ok: false, why: `没找到包含「${w}」的活事实`, candidates: [] };
            if (hits.length > 1) {
                return {
                    ok: false,
                    why: `「${w}」匹配到 ${hits.length} 条，说具体一点`,
                    candidates: hits.map((h) => h.text),
                };
            }
            const h = hits[0];
            /**
             * 不在公开 supersede() 加时间护栏：这里的 `at` 常来自注入的时钟
             * （consolidate 用 `now()`，测试固定成昨天），而旧事实的 at 是真实
             * 落盘时刻，看起来「更新」——护栏会把正常的 update 全拦掉。
             * 继承时间倒退的真问题已在 addInto() 内拦住，足够。
             */
            /**
             * 跨级顶替护栏（和 `addInto` 里那条同一口径）。
             *
             * 约定更新是**唯一**会走到这里的自动化路径：巩固可能把一条"听说的"
             * 当成 update 递进来。放它过去，主人亲口说的事就被一句转述关掉了。
             * 拦下来时上层（`consolidate.js`）会退化成新增，不丢新信息。
             *
             * @param {{at?:number, status?:string}} [opts]
             */
            if (!canSupersede(opts.status, h.mm[h.text]?.status)) {
                const was = statusOf({ status: h.mm[h.text]?.status });
                return {
                    ok: false,
                    why: `「${h.text}」是${STATUS_LABEL[was]}，这次只有${STATUS_LABEL[statusOf({ status: opts.status })]}，不能顶掉它`,
                    candidates: [h.text],
                };
            }
            h.mm[h.text] = {
                ...(h.mm[h.text] ?? {}),
                until: at,
                /**
                 * 有「新说法」就把因果链补全（`supersededBy` + `updatedAt`）。
                 * 不传 `by` 时一个字段都不加——老的 `<<replace>>` / 面板调用字节不变。
                 */
                ...(opts.by ? { supersededBy: factIdOf(String(opts.by)), updatedAt: at } : {}),
                /** B3：被顶掉的 core 不再"永久"（同 addInto 里那条） */
                ...(h.mm[h.text]?.tier === 'core' ? { tier: 'long' } : {}),
            };
            save();
            return { ok: true, text: h.text, scope: h.scope };
        },
        /**
         * 按关键词删，两层都搜；返回删掉几条。
         *
         * `aliases` 必须传：读的时候把别名键的事读出来了，删的时候只删当前键，
         * 就会出现「说了忘掉、下一条又想起来了」——用户会以为她故意装傻。
         */
        remove(chatId, word, aliases = []) {
            const w = String(word ?? '').trim();
            if (!w)
                return 0;
            const m = load();
            let n = 0;
            /** 删正文的同时删元数据 —— 不然再记一次同样的内容会"继承"旧权重 */
            const drop = (list, mm) => {
                const gone = list.filter((f) => f.includes(w));
                for (const f of gone)
                    delete mm[f];
                return list.filter((f) => !f.includes(w));
            };
            const g0 = m.global.length;
            m.global = drop(m.global, m.meta.global);
            n += g0 - m.global.length;
            for (const k of chatId ? chatKeys(chatId, aliases) : []) {
                if (!Array.isArray(m.chats[k]))
                    continue;
                const c0 = m.chats[k].length;
                m.chats[k] = drop(m.chats[k], (m.meta.chats[k] = m.meta.chats[k] || {}));
                n += c0 - m.chats[k].length;
            }
            if (n)
                save();
            return n;
        },
        /**
         * 给老事实**精确补归属**（`meta[*].about`）。
         *
         * 为什么不能自动猜：老数据只有 `src.speaker`，是**显示名**——会改名、
         * 会重名。拿它当条件补 about，等于给「删错人」埋雷。所以只接受调用方
         * 给的 `resolve(speaker)`，而调用方只喂**主人确认过的别名**
         * （`persons.aliases`，经 `pending-aliases` 确认）。解析不出来的一律
         * 留着空——空 about 在按人遗忘时保留，不会误删。
         *
         * @param {{resolve?: (speaker:string)=>(string|'')}} opts
         * @returns {{checked:number, changed:number}}
         */
        backfillAbout({ resolve = null } = {}) {
            if (typeof resolve !== 'function')
                return { checked: 0, changed: 0 };
            const m = load();
            let checked = 0;
            let changed = 0;
            const walk = (list, mm) => {
                if (!mm || typeof mm !== 'object')
                    return;
                for (const text of Array.isArray(list) ? list : []) {
                    const x = mm[text];
                    if (!x || typeof x !== 'object')
                        continue;
                    checked += 1;
                    if (String(x.about || '').trim())
                        continue;
                    const sp = String(x.src?.speaker || '').trim();
                    if (!sp)
                        continue;
                    const id = String(resolve(sp) || '').trim().toLowerCase();
                    if (!id)
                        continue;
                    x.about = id;
                    changed += 1;
                }
            };
            walk(m.global, m.meta.global);
            for (const [cid, list] of Object.entries(m.chats || {}))
                walk(list, m.meta.chats?.[cid]);
            if (changed)
                save();
            return { checked, changed };
        },
        /**
         * 按人物理删事实（hard 档专用）：`about` 精确命中 **或** 正文提到
         * 这个名字的条目一起删，两层（全局 + 所有会话）都扫。
         *
         * 为什么不做成「按会话 + 关键词」的循环：`remove()` 一次一个会话一个词，
         * 一个人可能横跨十几个群 + 多个键，循环调用既慢又会漏（别名键没枚举到）。
         *
         * 只给「用户明确要求彻底忘掉」用——正文删了不可恢复。
         * @returns {number} 删掉几条
         */
        removePerson({ about = '', names = [] } = {}) {
            const a = String(about ?? '').trim().toLowerCase();
            const ns = (Array.isArray(names) ? names : [])
                .map((x) => String(x ?? '').trim())
                .filter(Boolean);
            if (!a && !ns.length)
                return 0;
            const m = load();
            /** 单字名会误删一大片（「明」），和遗忘闸门同一个底线 */
            const safe = ns.filter((n) => n.length >= 2);
            const hit = (f, meta) => {
                if (a && String(meta?.about || '').toLowerCase() === a)
                    return true;
                return safe.some((n) => f.includes(n));
            };
            let n = 0;
            const drop = (list, mm) => {
                const gone = (Array.isArray(list) ? list : []).filter((f) => hit(f, mm?.[f]));
                for (const f of gone)
                    delete mm[f];
                n += gone.length;
                return (Array.isArray(list) ? list : []).filter((f) => !gone.includes(f));
            };
            m.global = drop(m.global, m.meta.global);
            for (const k of Object.keys(m.chats || {})) {
                m.chats[k] = drop(m.chats[k], (m.meta.chats[k] = m.meta.chats[k] || {}));
            }
            if (n)
                save();
            return n;
        },
        /**
         * 清本群层，不动全局。
         *
         * 别名键一起清：「这个群忘了」是**对这个人/这个群**说的，
         * 不是对某个 openid 说的。留一半下来只会让下一条消息又想起来。
         */
        clearChat(chatId, aliases = []) {
            const m = load();
            let dirty = false;
            for (const k of chatId ? chatKeys(chatId, aliases) : []) {
                if (m.chats[k]) {
                    delete m.chats[k];
                    dirty = true;
                }
                if (m.meta.chats[k]) {
                    delete m.meta.chats[k];
                    dirty = true;
                }
            }
            if (dirty)
                save();
        },
        /** 清全局（等于让它忘掉所有跨群的事） */
        clearGlobal() {
            const m = load();
            m.global = [];
            m.meta.global = {};
            save();
        },
        /**
         * 编辑一条事实（唯一的写入口，供面板 /memory/fact 用）。
         *
         * 定位只认**完全相等**的正文或它派生出的 id，不做关键词模糊匹配 ——
         * D11 retention 那条踩过坑：用正文当 needle 去 `includes` 会误伤
         * 「约定：A」与「约定：A 补充」。
         *
         * `patch` 白名单：text / pin / tier / reviewedAt / archivedAt。
         * 改正文时把 meta 键一起搬过去（w、at、src、until、pin、tier
         * 一个不丢），否则编辑一次就把权重和出处洗掉了。
         */
        editFact(chatId, scope, key, patch = {}, aliases = []) {
            const m = load();
            const k = String(key ?? '').trim();
            if (!k)
                return { ok: false, message: '没给要改哪条事实' };
            const pairs = scope === 'global'
                ? [[m.global, m.meta.global, 'global']]
                : (chatId ? [chatId, ...(Array.isArray(aliases) ? aliases : [])] : [])
                    .map((c) => [m.chats[c], m.meta.chats[c], c]);
            let hit = null;
            for (const [list, mm, c] of pairs) {
                if (!Array.isArray(list) || !mm)
                    continue;
                const text = list.find((t) => t === k || factIdOf(t) === k);
                if (text) {
                    hit = { list, mm, text, chatId: c };
                    break;
                }
            }
            if (!hit)
                return { ok: false, message: '没找到这条事实（可能已删或换了会话）' };
            const { list, mm, text } = hit;
            let nextText = text;
            if (patch.text !== undefined) {
                nextText = String(patch.text ?? '').trim();
                if (!nextText)
                    return { ok: false, message: '内容不能为空' };
                if (nextText !== text && list.includes(nextText))
                    return { ok: false, message: '已经有一模一样的一句了' };
            }
            if (patch.tier !== undefined && !FACT_TIERS.includes(patch.tier)) {
                return { ok: false, message: '层级只能是 short / long / core' };
            }
            const meta = { ...(mm[text] || {}) };
            if (patch.pin !== undefined)
                meta.pin = clamp01(patch.pin);
            if (patch.tier !== undefined)
                meta.tier = patch.tier;
            /**
             * 标签：空数组 = 清空（删字段，老库字节不变）。
             * 复用 editFact 而不是新开 setTags——新 store 方法要登记 personaScope PLAN，
             * 漏登记在人格隔离开启后会写到逻辑键、静默失效。
             */
            if (patch.tags !== undefined) {
                const nt = normalizeTags(patch.tags);
                if (nt.length)
                    meta.tags = nt;
                else
                    delete meta.tags;
            }
            if (patch.reviewedAt !== undefined) {
                meta.reviewedAt = Number(patch.reviewedAt) > 0 ? Number(patch.reviewedAt) : Date.now();
            }
            if (patch.archivedAt !== undefined) {
                const v = Number(patch.archivedAt);
                if (v > 0)
                    meta.archivedAt = v;
                else
                    delete meta.archivedAt;
            }
            /**
             * 变更留痕：只记"别的字段表达不出来"的动作。
             *
             * 改正文时把旧说法留在 `from` 里——因为下面 `delete mm[text]` 一执行，
             * 旧的那句话就**永久消失**了（这条正是参照 mem0 的 history 表补的）。
             */
            const changedText = nextText !== text;
            const changedMeta = patch.pin !== undefined || patch.tier !== undefined
                || patch.tags !== undefined || patch.archivedAt !== undefined;
            if (changedText || changedMeta) {
                const t = now();
                meta.updatedAt = t;
                pushChange(meta, {
                    event: patch.archivedAt !== undefined ? (Number(patch.archivedAt) > 0 ? 'archive' : 'unarchive') : 'edit',
                    at: t,
                    ...(changedText ? { from: text, to: nextText } : {}),
                });
            }
            if (nextText !== text) {
                list[list.indexOf(text)] = nextText;
                delete mm[text];
                mm[nextText] = meta;
            }
            else {
                mm[text] = meta;
            }
            save();
            return {
                ok: true, text: nextText, id: factIdOf(nextText),
                tier: meta.tier || 'long', pin: meta.pin || 0,
                archivedAt: meta.archivedAt || null,
                brightness: brightnessOf(meta),
                tags: normalizeTags(meta.tags),
            };
        },
        /**
         * G8 一次性适配：老库（v1，无 schemaVersion）load 时已在内存补好热度字段，
         * 这里把它落盘一次并打 schemaVersion=2，之后不再重跑。
         * 返回 { migrated, ok }；读失败/写不进去时返回 migrated:false，不影响启动。
         * 可被启动方用 DSH_ROOST_SKIP_MIGRATE 跳过（和 migratePersonaName 同款开关）。
         */
        migrateIfNeeded() {
            /** 先 load 才会读盘、才会置 schemaPendingWrite（不能先检查再 load） */
            load();
            if (!schemaPendingWrite)
                return { migrated: false, ok: true };
            if (ioFailed)
                return { migrated: false, ok: false, reason: 'io-failed' };
            const ok = save();
            if (ok)
                schemaPendingWrite = false;
            return { migrated: ok, ok, reason: ok ? '' : 'save-failed' };
        },
        /**
         * G8：只读取出若干正文的当前热度账，给 planHeat 做自然日去重/封顶判定。
         * 返回 { [text]: {hitDays, lastHitDay, lastHit} }，只含热度过的事实。
         */
        heatOf(texts = [], { scope = 'global', chatId = '', aliases = [] } = {}) {
            const want = Array.isArray(texts) ? texts.filter((x) => typeof x === 'string') : [];
            if (!want.length)
                return {};
            const m = load();
            const out = {};
            /**
             * 精确寻址：按 scope/chatId 定位层，不跨群扫。
             * 老库跨群同名 fact 很常见，按 text 全局找会把 A 群热度读到 B 群（串场）。
             * annotate 后的"（听说的）"后缀也要剥掉再查（findFact 认原文/id）。
             */
            for (const raw of want) {
                const key = raw.replace(/（听说的）$/, '');
                const hit = findFact(m, chatId, scope, key, aliases);
                if (!hit)
                    continue;
                const x = hit.mm[hit.text];
                if (x && typeof x === 'object' && (Number(x.hitDays) > 0 || x.lastHitDay)) {
                    /** 用剥后缀的正文作 key，与 planHeat 的 injected（同样剥后缀）对齐 */
                    out[key] = {
                        hitDays: Math.max(0, Number(x.hitDays) || 0),
                        lastHitDay: String(x.lastHitDay || ''),
                        lastHit: Number(x.lastHit) || 0,
                    };
                }
            }
            return out;
        },
        /**
         * G8 注入热度批量写入：一次 load、一次 save，把 planHeat 的 updates 落到 fact meta。
         * 只有真实存在的正文才写（防止已删/已取代的fact留下孤立热度）；返回实际写入条数。
         * 与 editFact 不同：这里只碰 hitDays/lastHitDay/lastHit 三个热度字段，不碰 text/tier/pin。
         */
        bumpHeat(updates = [], { scope = 'global', chatId = '', aliases = [] } = {}) {
            const list = Array.isArray(updates) ? updates.filter((u) => u && typeof u.text === 'string') : [];
            if (!list.length)
                return 0;
            const m = load();
            let n = 0;
            for (const u of list) {
                /** 剥掉注入时的 annotate 后缀，再按 scope/chatId 精确定位（不跨群串场） */
                const key = u.text.replace(/（听说的）$/, '');
                const hit = findFact(m, chatId, scope, key, aliases);
                if (!hit)
                    continue;
                const cur = hit.mm[hit.text] && typeof hit.mm[hit.text] === 'object' ? hit.mm[hit.text] : {};
                cur.hitDays = Math.max(0, Math.trunc(Number(u.hitDays) || 0));
                cur.lastHitDay = String(u.lastHitDay || '');
                cur.lastHit = Number(u.lastHit) > 0 ? Number(u.lastHit) : now();
                hit.mm[hit.text] = cur;
                n += 1;
            }
            if (n)
                save();
            return n;
        },
        /**
         * 4a：显式复习（面板「还记得」/ 扩展 op `memory.reviewMany` 共用）。
         *
         * **一次 load、一次 save**。以前 `reviewMany` 是在循环里逐条调 `editFact`，
         * 200 条就是 200 次全量读盘 + 200 次全量写盘；面板批量复习时会明显卡住。
         *
         * 逐条返回 `{ok, id, text, before, after, message}`：`before/after` 都是
         * `factDecayView` 的形状（亮度 / τ / importance / 复习次数）。面板据此
         * 告诉用户"这次复习实际改了什么"——只回一句「已更新」等于什么也没说。
         *
         * 已归档 / 被取代的条目**拒绝复习**：它们不参与注入，复习不会让它回来，
         * 只会制造"我复习过了"的错觉。要复习先恢复（`archivedAt: 0`）。
         */
        reviewFacts(chatId, ids, { scope = 'global', aliases = [], at = 0 } = {}) {
            const want = Array.isArray(ids)
                ? ids.map((x) => String(x ?? '').trim()).filter(Boolean)
                : [];
            if (!want.length)
                return { ok: false, message: '没给要复习哪条事实', done: 0, items: [] };
            const m = load();
            const t = Number(at) > 0 ? Number(at) : now();
            const items = [];
            let dirty = false;
            for (const id of want) {
                const hit = findFact(m, chatId, scope, id, aliases);
                if (!hit) {
                    items.push({ ok: false, id, message: '没找到这条事实（可能已删或换了会话）' });
                    continue;
                }
                const cur = hit.mm[hit.text] && typeof hit.mm[hit.text] === 'object' ? hit.mm[hit.text] : {};
                if (cur.until || cur.archivedAt) {
                    items.push({
                        ok: false,
                        id: factIdOf(hit.text),
                        text: hit.text,
                        message: cur.until
                            ? '这条已经被新说法取代，复习不会让它重新注入'
                            : '这条已归档，复习不会让它重新注入；先恢复',
                    });
                    continue;
                }
                const before = factDecayView(cur, t);
                const next = reviewTouch(cur, { now: t });
                hit.mm[hit.text] = next;
                dirty = true;
                const after = factDecayView(next, t);
                const changed = [];
                if (after.reviewedAt !== before.reviewedAt)
                    changed.push('reviewedAt');
                if (after.importance !== before.importance)
                    changed.push('importance');
                if (after.reviewCount !== before.reviewCount)
                    changed.push('reviewCount');
                items.push({ ok: true, id: factIdOf(hit.text), text: hit.text, before, after, changed });
            }
            /** 有写才落盘：全部失败时不该平白多一次全量写 */
            const ok = dirty ? save() === true : true;
            return { ok, done: items.filter((x) => x.ok).length, items };
        },
        /**
         * 待跟进：这条事实到点了该问一句（比如「他下周三考试」→ 周四问结果）。
         *
         * 为什么挂在 fact 的 meta 上、不另开一张提醒表：问的是"那条事实的结果"，
         * 事实被删 / 被取代 / 过期，跟进就该跟着消失，不该留下一张孤立的提醒。
         *
         * @param {string} fact 事实原文（或 id）
         * @param {{at?:number, inDays?:number, question?:string}} opts `at` 绝对时间戳，`inDays` 相对天数
         */
        setFollowUp(chatId, fact, { at = 0, inDays = 0, question = '' } = {}, scope = 'global', aliases = []) {
            const when = Number(at) > 0
                ? Number(at)
                : (Number(inDays) > 0 ? now() + Number(inDays) * DAY_MS : 0);
            if (!(when > 0))
                return { ok: false, message: '没说什么时候问（给 at 或 inDays）' };
            const m = load();
            const hit = findFact(m, chatId, scope, fact, aliases);
            if (!hit)
                return { ok: false, message: '没找到这条事实（先记住，再设跟进）' };
            const q = String(question ?? '').trim().slice(0, FOLLOW_UP_Q_MAX);
            hit.mm[hit.text] = {
                ...(hit.mm[hit.text] || {}),
                followUp: { at: when, tries: 0, ...(q ? { question: q } : {}) },
            };
            if (!save())
                return { ok: false, message: '记忆文件正被占用或写不进去，稍后重试' };
            return { ok: true, text: hit.text, at: when, question: q, scope: hit.chatId === 'global' ? 'global' : 'chat' };
        },
        /**
         * 到点该问的（按到期时间从早到晚）。
         *
         * **只读、幂等**：面板预览注入不会消耗次数，消耗发生在回复真正发出之后。
         * 历史（`until`）/ 归档 / 已过时效 / 只是猜的，一律不追问。
         */
        dueFollowUps(chatId, aliases = [], { at = 0, limit = 3 } = {}) {
            const m = load();
            const t = Number(at) > 0 ? Number(at) : now();
            const keys = chatId ? [chatId, ...(Array.isArray(aliases) ? aliases : [])] : [];
            const out = [];
            const collect = (list, mm, scope, cid) => {
                if (!Array.isArray(list) || !mm)
                    return;
                for (const text of list) {
                    const meta = mm[text];
                    const f = meta?.followUp;
                    if (!f || !(Number(f.at) > 0) || Number(f.at) > t)
                        continue;
                    if (Number(f.tries) >= FOLLOW_UP_MAX)
                        continue;
                    if (meta.until || meta.archivedAt)
                        continue;
                    if (!isValidAt(meta, t))
                        continue;
                    if (statusOf(meta) === 'guess')
                        continue;
                    /**
                     * 按人遗忘：待跟进也是「她会主动提起他」的一条路。
                     * 不过闸门的话，忘掉一个人之后下一句还是「他考试怎么样了」。
                     */
                    if (!visible(text, meta))
                        continue;
                    out.push({
                        text,
                        scope,
                        chatId: cid,
                        question: String(f.question || ''),
                        at: Number(f.at),
                        tries: Number(f.tries) || 0,
                    });
                }
            };
            collect(m.global, m.meta.global, 'global', 'global');
            for (const c of keys)
                collect(m.chats[c], m.meta.chats[c], 'chat', c);
            out.sort((a, b) => a.at - b.at || a.text.localeCompare(b.text));
            return Number(limit) > 0 ? out.slice(0, Number(limit)) : out;
        },
        /**
         * 记一次「问过了」：`tries+1`，按 1/3/7 天顺延；问满 3 次就清掉。
         *
         * 只在**回复真的发出去之后**调。在拼提示词时调的话，模型没问也算一次，
         * 三次机会在同一轮里就烧完了。
         */
        markFollowUpAsked(chatId, fact, aliases = []) {
            const m = load();
            const hit = findFact(m, chatId, 'chat', fact, aliases) || findFact(m, chatId, 'global', fact, aliases);
            if (!hit)
                return { ok: false, message: '没找到这条事实' };
            const meta = { ...(hit.mm[hit.text] || {}) };
            const f = meta.followUp;
            if (!f)
                return { ok: false, message: '这条没有待跟进' };
            const tries = Number(f.tries || 0) + 1;
            if (tries >= FOLLOW_UP_MAX)
                delete meta.followUp;
            else
                meta.followUp = { ...f, tries, at: now() + FOLLOW_UP_DELAYS[tries - 1] * DAY_MS };
            hit.mm[hit.text] = meta;
            if (!save())
                return { ok: false, message: '记忆文件正被占用或写不进去' };
            return { ok: true, text: hit.text, tries, done: tries >= FOLLOW_UP_MAX };
        },
        /** 撤销 / 已经问到了：只删跟进，事实本身留着 */
        clearFollowUp(chatId, fact, aliases = []) {
            const m = load();
            const hit = findFact(m, chatId, 'chat', fact, aliases) || findFact(m, chatId, 'global', fact, aliases);
            if (!hit)
                return { ok: false, message: '没找到这条事实' };
            const meta = { ...(hit.mm[hit.text] || {}) };
            if (!meta.followUp)
                return { ok: false, message: '这条没有待跟进' };
            delete meta.followUp;
            hit.mm[hit.text] = meta;
            if (!save())
                return { ok: false, message: '记忆文件正被占用或写不进去' };
            return { ok: true, text: hit.text };
        },
        /**
         * 这个群的人设覆盖（没有就返回空串，回落到 personas/*.md）。
         *
         * 别名键也看：换机器人之后如果只在旧键下指定过人格，不带别名就会
         * 「群里突然变回默认人格」——用户完全不知道是自己换机器人换出来的。
         */
        getPersonaOverride(chatId, aliases = []) {
            if (!chatId)
                return '';
            const m = load();
            for (const k of chatKeys(chatId, aliases)) {
                const t = String(m.personas?.[k]?.text ?? '');
                if (t)
                    return t;
            }
            return '';
        },
        /** 设/清这个群的人设覆盖。传空串就是清掉。 */
        setPersonaOverride(chatId, text) {
            if (!chatId)
                return;
            const m = load();
            const t = String(text ?? '').trim().slice(0, 500);
            if (!t)
                delete m.personas[chatId];
            else
                m.personas[chatId] = { text: t, at: Date.now() };
            save();
        },
        /**
         * 记一条授权（`c2c_push` / `group_push`）。
         *
         * 为什么要记：**群主动消息必须有 `group_push` 授权**，
         * 这是比限频更根本的前置。没这条记录，C7 群聊主动一发就失败。
         */
        setAuthz(chatId, scope, extra = {}) {
            if (!chatId || !scope)
                return;
            const m = load();
            if (!m.authz || typeof m.authz !== 'object')
                m.authz = {};
            m.authz[chatId] = { scope, at: Date.now(), ...extra };
            save();
        },
        /**
         * 查这个会话有没有某个授权。
         *
         * 别名键任一有就算有。不这么做的后果很具体：旧机器人时期群授权过
         * `group_push`，换机器人后 chatId 变了 → 恒 false → **这个群永久不主动说话**，
         * 而面板上看不出任何异常。迁移页特意把「只授权过、一句话没记」的键
         * 也列出来让人绑，就是为这一步铺路——绑完这里还读不到，那页就白做了。
         */
        hasAuthz(chatId, scope, aliases = []) {
            const m = load();
            for (const k of chatKeys(chatId, aliases)) {
                const a = m.authz?.[k];
                if (a && (!scope || a.scope === scope))
                    return true;
            }
            return false;
        },
        /**
         * 这个会话的授权记录，给面板看。
         *
         * 以前只有 `hasAuthz` 这种问句形式，面板拿不到「是什么授权、什么时候给的」，
         * 于是群主动搭话的门槛在界面上完全看不见——用户只知道「群里她不说话」。
         */
        authz(chatId) {
            const m = load();
            const a = chatId ? m.authz?.[chatId] : null;
            if (!a)
                return null;
            return { scope: String(a.scope || ''), at: Number(a.at || 0), type: a.type, optScene: a.optScene };
        },
        /**
         * 把这份文件里出现过的**所有会话键**列出来（「账号迁移」页扫描用）。
         *
         * 扫四个地方，不是只扫 `chats`：
         *   · `chats`       —— 事实正文
         *   · `meta.chats`  —— 只有元数据、正文被清空过的残留
         *   · `personas`    —— 按群的人设覆盖
         *   · `authz`       —— 主动消息授权
         *
         * 后两个经常是**唯一**留痕的地方：一个群可能只授权过、一句话没记，
         * 只扫 `chats` 就会漏掉它，换机器人之后那条授权再也对不上，
         * 表现是「群里她突然不主动说话了」——很难归因。
         *
         * 只读，不改文件。
         */
        scanKeys() {
            const m = load();
            const out = new Map();
            const touch = (k) => {
                const key = String(k || '');
                if (!key)
                    return;
                if (!out.has(key))
                    out.set(key, 0);
            };
            for (const [k, v] of Object.entries(m.chats || {})) {
                touch(k);
                out.set(k, out.get(k) + (Array.isArray(v) ? v.length : 0));
            }
            for (const k of Object.keys(m.meta?.chats || {}))
                touch(k);
            for (const k of Object.keys(m.personas || {}))
                touch(k);
            for (const k of Object.keys(m.authz || {}))
                touch(k);
            return [...out].map(([chatId, facts]) => ({ chatId, facts }));
        },
        /**
         * 从旧版本（记忆还放在 ai-chat 时）导入。
         * 幂等：重复导入不会产生重复条目（已存在的正文直接跳过，字节也不动）。
         *
         * U42：`opts.enabled !== false` 时对每条正文（global / chats）先过
         * `maskPiiText` 打码，再进 `addInto`。`chats` 的键（chatId）不清洗也不打码。
         * 返回值仍是导入条数（兼容既有调用）；脱敏计数经 `opts.stats.masked` 回传，
         * 只统计「确实新增且正文被改过」的条目。
         */
        import({ global: g = [], chats = {} } = {}, opts = {}) {
            const enabled = opts?.enabled !== false;
            const stats = opts?.stats && typeof opts.stats === 'object' ? opts.stats : null;
            if (stats)
                stats.masked = 0;
            const m = load();
            let n = 0;
            const maskOf = (f) => {
                if (!enabled || typeof f !== 'string')
                    return { f, hit: false };
                const r = maskPiiTextCount(f);
                return { f: r.text, hit: r.count > 0 };
            };
            for (const raw of Array.isArray(g) ? g : []) {
                const { f, hit } = maskOf(raw);
                const key = clean(f);
                /** 重复导入：正文已存在即跳过（不重走 addInto 的重提加权分支，保证字节不变） */
                if (key && m.global.includes(key))
                    continue;
                const before = m.global.length;
                m.global = addInto(m.global, m.meta.global, f);
                if (m.global.length > before) {
                    n += 1;
                    if (hit && stats)
                        stats.masked += 1;
                }
            }
            for (const [cid, list] of Object.entries(chats ?? {})) {
                if (!cid || !Array.isArray(list))
                    continue;
                let cur = Array.isArray(m.chats[cid]) ? m.chats[cid] : [];
                const mm = (m.meta.chats[cid] = m.meta.chats[cid] || {});
                for (const raw of list) {
                    const { f, hit } = maskOf(raw);
                    const key = clean(f);
                    if (key && cur.includes(key))
                        continue;
                    const before = cur.length;
                    const next = addInto(cur, mm, f);
                    if (next.length > before) {
                        n += 1;
                        if (hit && stats)
                            stats.masked += 1;
                    }
                    cur = next;
                    m.chats[cid] = next;
                }
            }
            save();
            return n;
        },
        /**
         * 人格记忆继承：把来源人格的事实**复制**进目标人格，来源一个字节不动。
         *
         * 只处理 chat 作用域。`m.global` 没有人物维度——全局事实本来就所有人格
         * 共享，再「继承」一份只会变成重复条目，而且继承完还删不掉（谁也不知道
         * 那份副本是继承来的）。
         *
         * 为什么不让调用方循环调 `add()`：
         *   1. `add()` 每条 `save()` 一次。继承几十上百条就是几十次全量写盘，
         *      memory.json 大了以后每次几百毫秒。这里照 `import()` 的做法，
         *      一次算完再落盘。
         *   2. `add()` 命中「重提」分支会 `+w`、改 `at`。继承必须是**幂等**的：
         *      重复点一次提交不该把权重刷高一次。所以目标库里已有的条目直接跳过，
         *      根本不进 `addInto`。
         *
         * 逐条带 `opts`（`w` / `tier` / `status` / `tags` / `about` / `at`）：
         * 一条 core 事实搬过去变成 `w=1` 的普通条目，等于把「她最在意的那几件事」
         * 降级成杂事——继承就白做了。
         *
         * **只能拿 `memoryRaw`（裸 store）调，不能走 `personaScope` 包装的那份。**
         * 它不在 `PLAN` 里（行是数组、不是位置参数，规则表表达不了），所以包装层
         * 不会替它换算键——传逻辑 chatId 进来会**原样写到逻辑键上**，人格隔离开启
         * 之后那个键读不到，表现是「提示写入成功，但目标人格什么都没多」。
         *
         * @param {{rows?: Array<{chatId:string, text:string, opts?:object}>}} [o]
         *   `chatId` 必须是**目标物理键**（`chatId::p:<人格>`），由调用方算好。
         *   这里不碰人格映射：把逻辑键写进物理库的后果是「隔离开着却读不到」。
         * @returns {{ok:boolean, added:number, skipped:number, dropped:string[]}}
         */
        inheritInto({ rows = [] } = {}) {
            const input = Array.isArray(rows) ? rows : [];
            if (!input.length)
                return { ok: true, added: 0, skipped: 0, dropped: [] };
            const m = load();
            let added = 0;
            let skipped = 0;
            const dropped = [];
            for (const r of input) {
                const chatId = String(r?.chatId ?? '');
                const text = clean(r?.text);
                if (!chatId || !text) {
                    skipped += 1;
                    continue;
                }
                const cur = Array.isArray(m.chats[chatId]) ? m.chats[chatId] : [];
                const mm = (m.meta.chats[chatId] = m.meta.chats[chatId] || {});
                /** 目标库里已经有了 → 跳过。走 addInto 的重提分支会 +w、改 at，不幂等 */
                if (cur.includes(text)) {
                    skipped += 1;
                    continue;
                }
                const opts = r?.opts && typeof r.opts === 'object' ? r.opts : {};
                /**
                 * **先量长度再写**：`addInto` 直接往传进去的数组里 push，返回的是同一个
                 * 引用。写完再比 `next.length > cur.length` 永远是假（两个名字指一份数组），
                 * 结果「写进去了但计数为 0」——`import()` 那边也是先量 `before`。
                 */
                const before = cur.length;
                const next = addInto(cur, mm, text, opts, dropped);
                if (next.length > before)
                    added += 1;
                else
                    skipped += 1;
                m.chats[chatId] = next;
            }
            /** 一条都没进就不写盘：默认状态字节不变（与 retention 的「有改动才 save」同款） */
            const ok = added > 0 ? save() === true : true;
            return { ok, added, skipped, dropped };
        },
        /**
         * D11 retention 专用接口（阶段 4c）。
         *
         * 作废复用现成的 `until`（注入只取活条目），另加 `expiredBy='retention'`
         * 标明来源：恢复时只清自己打过的，不能把「被新说法取代」的历史也放回来。
         * 所有方法**只在真有改动时才 save()**——默认状态下不写盘，这是
         * §3⑤「默认关输出逐字节一致」的一部分。
         */
        retention: {
            /** 全库条目（含已作废的），给 dry-run 收集用。只读 */
            entries() {
                const m = load();
                const out = [];
                const push = (scope, chatId, list, mm) => {
                    for (const text of Array.isArray(list) ? list : []) {
                        const x = mm?.[text] || {};
                        out.push({
                            id: text,
                            text,
                            scope,
                            chatId,
                            at: Number(x.at) || 0,
                            w: Number(x.w) > 0 ? Number(x.w) : 1,
                            src: x.src || null,
                            until: Number(x.until) > 0 ? Number(x.until) : 0,
                            expiredBy: String(x.expiredBy || ''),
                            /**
                             * 下面这几个字段**必须一起导出**，否则「清理 → 后悔 → 还原」
                             * 会把它们全丢掉：`insertRaw()` 只重建它认识的那几个键。
                             * 丢了 `status` 的后果最直接——一条「听说的」还原回来变成
                             * 「本人说的」，注入时不再带后缀，还挡得住同级取代。
                             */
                            status: statusOf(x),
                            tier: FACT_TIERS.includes(x.tier) ? x.tier : 'long',
                            /** A2 双时态：同 status 的教训——不导出，清理→还原就把它们抹掉 */
                            kind: kindOf(x),
                            /** 导出原始值，不用 occurredOf 的 at 回退——否则老库还原会凭空多一个字段 */
                            occurredAt: Number(x.occurredAt) > 0 ? Number(x.occurredAt) : 0,
                            directive: x.directive === true,
                            /** E3 时效区间 */
                            validFrom: Number(x.validFrom) > 0 ? Number(x.validFrom) : null,
                            validUntil: Number(x.validUntil) > 0 ? Number(x.validUntil) : null,
                            pin: clamp01(x.pin),
                            reviewedAt: Number(x.reviewedAt) > 0 ? Number(x.reviewedAt) : 0,
                            /** G8 注入热度：漏一个，清理→还原就把抗遗忘记录抹掉（同 status 教训） */
                            hitDays: Math.max(0, Math.trunc(Number(x.hitDays) || 0)),
                            lastHitDay: String(x.lastHitDay || ''),
                            lastHit: Number(x.lastHit) > 0 ? Number(x.lastHit) : 0,
                            archivedAt: Number(x.archivedAt) > 0 ? Number(x.archivedAt) : 0,
                            /** 阶段8：被哪条事实顶替（新条目稳定 id）；清理→还原不能丢，否则真链断了 */
                            supersededBy: String(x.supersededBy || ''),
                            /**
                             * 变更留痕：同 `status` 的教训——不导出，「清理→后悔→还原」就把
                             * "这条被改过什么"抹干净，用户看不出少的是哪一层。
                             * 0 / [] 都按"没有"导出，`insertRaw` 据此不落盘，老库逐字节一致。
                             */
                            updatedAt: Number(x.updatedAt) > 0 ? Number(x.updatedAt) : 0,
                            changes: changesOf(x),
                            /** 相关链接：清理→还原不能丢，否则'顺链想起'在还原后静默消失 */
                            links: Array.isArray(x.links) ? x.links.map(String).slice(-LINKS_MAX) : [],
                            /**
                             * E2 待跟进：**必须一起导出**。
                             * 不导出的话，「清理 → 后悔 → 还原」之后这条事实回来了，
                             * 但「到点该问一句」悄悄没了——用户看不出哪里少了东西。
                             */
                            followUp: x.followUp && Number(x.followUp.at) > 0
                                ? {
                                    at: Number(x.followUp.at),
                                    tries: Math.max(0, Number(x.followUp.tries) || 0),
                                    ...(x.followUp.question ? { question: String(x.followUp.question).slice(0, 60) } : {}),
                                }
                                : null,
                            /** 证据账本三个字段：漏一个，清理→还原就把证据抹掉（同 status 的教训） */
                            ...evidenceOf(x),
                            /** 标签：同 status 的教训——不导出，清理→后悔→还原就把归类抹掉 */
                            tags: normalizeTags(x.tags),
                        });
                    }
                };
                push('global', '', m.global, m.meta.global);
                for (const [cid, list] of Object.entries(m.chats || {})) {
                    push('chat', cid, list, m.meta.chats?.[cid]);
                }
                return out;
            },
            /** 作废：打 until，不删行。返回实际作废条数 */
            expire(items, at = now()) {
                const m = load();
                const t = Number(at) > 0 ? Number(at) : now();
                let n = 0;
                for (const it of Array.isArray(items) ? items : []) {
                    const hit = locateFact(m, it);
                    if (!hit || hit.mm[hit.text]?.until)
                        continue;
                    const next = {
                        ...(hit.mm[hit.text] || {}),
                        until: t,
                        expiredBy: 'retention',
                        /** 结构性修改留痕：`expiredBy` 只说"谁让它过期"，说不出是哪一次整理 */
                        updatedAt: t,
                    };
                    pushChange(next, { event: 'expire', at: t });
                    hit.mm[hit.text] = next;
                    n += 1;
                }
                if (n)
                    save();
                return n;
            },
            /** 恢复：只清本功能打过的标记。items 为空 = 全部恢复 */
            restore(items) {
                const m = load();
                const want = Array.isArray(items) && items.length
                    ? new Set(items.map((x) => JSON.stringify([
                        String(x.scope || 'global'), String(x.chatId || ''), String(x.text ?? x.id ?? ''),
                    ])))
                    : null;
                let n = 0;
                const each = (scope, chatId, list, mm) => {
                    for (const text of Array.isArray(list) ? list : []) {
                        const x = mm?.[text];
                        if (!x || x.expiredBy !== 'retention' || !x.until)
                            continue;
                        if (want && !want.has(JSON.stringify([scope, chatId, text])))
                            continue;
                        const next = { ...x };
                        delete next.until;
                        delete next.expiredBy;
                        /**
                         * 恢复后 `until` 被删掉，"曾经失效过"这件事只剩这条记录能说明。
                         * 不留痕的话，面板上"为什么这条突然又活了"永远查不到。
                         */
                        const t = now();
                        next.updatedAt = t;
                        pushChange(next, { event: 'restore', at: t });
                        mm[text] = next;
                        n += 1;
                    }
                };
                each('global', '', m.global, m.meta.global);
                for (const [cid, list] of Object.entries(m.chats || {})) {
                    each('chat', cid, list, m.meta.chats?.[cid]);
                }
                if (n)
                    save();
                return n;
            },
            /** 真删行（purge）：调用方必须先备份。返回实际删掉条数 */
            purge(items) {
                const m = load();
                let n = 0;
                for (const it of Array.isArray(items) ? items : []) {
                    const hit = locateFact(m, it);
                    if (!hit)
                        continue;
                    const idx = hit.list.indexOf(hit.text);
                    if (idx < 0)
                        continue;
                    hit.list.splice(idx, 1);
                    delete hit.mm[hit.text];
                    n += 1;
                }
                if (n)
                    save();
                return n;
            },
            /** 面板「已过期」：本功能作废过的条目 */
            expired() {
                return this.entries().filter((e) => e.expiredBy === 'retention' && e.until > 0);
            },
        },
        /**
         * E4 / D11 备份还原：**原样插回**一条事实。
         *
         * 绝对不能走 `add()`：它会先跑 `addInto()` 的 `supersede()`，字面相似度
         * 过 0.75 就给别的活事实打 `until` —— 还原一条旧事实会顺手作废另一条
         * 无关的（交接 §3③）。这里直接写回 `list` + `meta`，保留 `w/at/src/until`
         * 与作废来源。按 `(scope, chatId, 正文)` 判重，重复还原不产生第二行。
         */
        insertRaw(row) {
            const m = load();
            const scope = row?.scope === 'chat' ? 'chat' : 'global';
            const cid = String(row?.chatId || '');
            const text = String(row?.text ?? '');
            if (!text)
                return false;
            const list = scope === 'global' ? m.global : (m.chats[cid] || (m.chats[cid] = []));
            const mm = scope === 'global' ? m.meta.global : (m.meta.chats[cid] || (m.meta.chats[cid] = {}));
            if (list.includes(text))
                return false;
            const meta = { w: Number(row.w) || 1, at: Number(row.at) || 0 };
            if (row.src != null)
                meta.src = row.src;
            if (Number(row.until) > 0)
                meta.until = Number(row.until);
            if (row.expiredBy)
                meta.expiredBy = String(row.expiredBy);
            /**
             * 原样插回**必须带上这几个**。`insertRaw` 是 retention 还原的落点，
             * 它不经过 `addInto`，字段少一个就静默退回默认值——最刺眼的是
             * `status`：「听说的」还原成「本人说的」，面板上没有任何痕迹。
             * 默认值照 `addInto` 的口径不落盘（fact / long / 0），
             * 这样老库还原回来仍是逐字节一样的文件。
             */
            if (FACT_STATUSES.includes(row.status) && row.status !== 'fact')
                meta.status = row.status;
            if (FACT_TIERS.includes(row.tier) && row.tier !== 'long')
                meta.tier = row.tier;
            /** A2 双时态：默认 world / 无 occurredAt 不落盘，老库还原逐字节一致 */
            if (FACT_KINDS.includes(row.kind) && row.kind !== 'world')
                meta.kind = row.kind;
            if (Number(row.occurredAt) > 0)
                meta.occurredAt = Number(row.occurredAt);
            if (row.directive === true)
                meta.directive = true;
            if (Number(row.validFrom) > 0)
                meta.validFrom = Number(row.validFrom);
            if (Number(row.validUntil) > 0)
                meta.validUntil = Number(row.validUntil);
            if (Number(row.pin) > 0)
                meta.pin = clamp01(row.pin);
            if (Number(row.reviewedAt) > 0)
                meta.reviewedAt = Number(row.reviewedAt);
            /** G8 注入热度：空不落盘，老库还原逐字节一致 */
            if (Number(row.hitDays) > 0)
                meta.hitDays = Math.max(0, Math.trunc(Number(row.hitDays)));
            if (row.lastHitDay)
                meta.lastHitDay = String(row.lastHitDay);
            if (Number(row.lastHit) > 0)
                meta.lastHit = Number(row.lastHit);
            if (Number(row.archivedAt) > 0)
                meta.archivedAt = Number(row.archivedAt);
            /** 阶段8：还原被取代指针（空不落盘，老库逐字节一致） */
            if (row.supersededBy)
                meta.supersededBy = String(row.supersededBy);
            /** 变更留痕：0 / 空数组不落盘，老库与升级前的文件逐字节一致 */
            if (Number(row.updatedAt) > 0)
                meta.updatedAt = Number(row.updatedAt);
            /** 相关链接：空数组不落盘，老库还原逐字节一致 */
            if (Array.isArray(row.links) && row.links.length) {
                for (const id of row.links.slice(-LINKS_MAX))
                    addLink(meta, id);
            }
            const ch = changesOf({ changes: row.changes });
            if (ch.length)
                meta.changes = ch;
            /** E2 待跟进：同样默认不落盘，还原后与升级前的老库逐字节一致 */
            if (row.followUp && Number(row.followUp.at) > 0) {
                meta.followUp = {
                    at: Number(row.followUp.at),
                    tries: Math.max(0, Number(row.followUp.tries) || 0),
                    ...(row.followUp.question ? { question: String(row.followUp.question).slice(0, 60) } : {}),
                };
            }
            /** 证据账本：默认值不落盘，还原后与升级前的老库逐字节一致 */
            writeEvidence(meta, evidenceOf(row));
            /** 标签：空数组不落盘，老库还原逐字节一致 */
            const tags = normalizeTags(row.tags);
            if (tags.length)
                meta.tags = tags;
            list.push(text);
            mm[text] = meta;
            /** 同 `add()`：还原进内存但没落盘，要如实回 false（备份还原靠它判断） */
            return save();
        },
    };
}
