/**
 * 主动搭话：主人一阵子没找你，你主动在私聊里说句话。
 *
 * 照 Aurabot（`features/companion.js`）的做法，几条关键设计都是抄的：
 *
 *   1. **只在私聊，不在群里**——群里主动说话就是骚扰
 *   2. **随机间隔**，不是固定周期——固定周期一眼就是机器人
 *   3. **免打扰时段**——半夜三点找你聊天是灾难
 *   4. **只看私聊冷场**——群里再热闹，只要你没私聊她，她照样来找你
 *   5. **追问只追一次**——上次主动说了你没理，就不再追，免得像催债
 *   6. **首次只排期不触发**——不能让 DSH 一启动就收到一句「在吗」
 *
 * 我们自己加一条：**每日上限**。官方主动消息有配额（20 条/分、每群 1000 条/天），
 * 而且这是私聊，多了比不说更烦。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { codeRanges, parseDurationMs, parseOutboundActions } from './outbound-actions.js';
import { isOff } from './toggle.js';
import { writeJsonAtomic } from './atomic.js';
import { classifySendResult, newAttemptId, markInflight, clearInflight, recoverInflight, } from './delivery-receipt.js';
const MINUTE = 60_000;
/** 主动搭话分段：最多 5 段、单段间隔上限 60s（防刷屏 / 防长挂） */
const MAX_SEGMENTS = 5;
const MAX_SEGMENT_WAIT = 60_000;
/**
 * 按 `<<next: 3s>>` 把一段主动搭话正文切成多段，每段带「发之前要等多久」。
 *
 * 这是**主动搭话专属**的段间分隔：首段 waitMs 恒 0，后续段是「上一段发完 →
 * 这一段发出」之间的等待。段内的 card / image / image-alone / voice / say 等
 * 富文本标记**原样留着**——它们由下游 `outbound-actions.js` 各自解析成独立消息
 * （正文 + 卡片 + 图 + 语音），`<<next:>>` 只负责「段与段」的节奏。
 *
 * 无标记时返回单段、行为逐字不变；空段（摘掉标记后既没正文也没有可执行动作）
 * 直接丢弃，但「只有卡片 / 只有图」这种段靠 `parseOutboundActions().actions`
 * 保住——不要把富文本段误判成空。
 *
 * @param {string} raw 已经摘过 silence / skip 的正文
 * @param {{log?:Function}} [opts]
 * @returns {Array<{text:string, waitMs:number}>}
 */
export function splitSegments(raw, opts = {}) {
    const text = String(raw ?? '');
    const re = /<<\s*next\s*[:：]\s*([^>]*)>>/gi;
    /** 代码块里的 `<<next:>>` 是「写法示例」不是分隔符，和 outbound-actions 同一口径 */
    const ranges = codeRanges(text);
    const inCode = (at) => ranges.some(([a, b]) => at >= a && at < b);
    /** 原始切块，先不判空：超上限时要把后面的文本并进最后一段，不能丢 */
    const pieces = [];
    let cursor = 0;
    let waitMs = 0;
    let m;
    while ((m = re.exec(text))) {
        /** 围栏/行内代码里命中就跳过：模型讲解写法时不能把正文切碎 */
        if (inCode(m.index))
            continue;
        pieces.push({ text: text.slice(cursor, m.index), waitMs });
        /**
         * `parseDurationMs` 只认 s/m/h/d，没有 ms；段间毫秒是常见写法（测试节奏、
         * 短间隔），本地补一支，不改公共函数免得动到 `<<silence>>` 的口径。
         */
        const rawD = String(m[1] ?? '').trim();
        const msHit = rawD.match(/^(\d+(?:\.\d+)?)\s*ms$/i);
        let d = msHit ? Math.round(Number(msHit[1])) : parseDurationMs(rawD);
        if (!d)
            d = 0;
        if (d > MAX_SEGMENT_WAIT) {
            opts.log?.(`主动搭话：段间间隔 ${m[1]} 超过 ${MAX_SEGMENT_WAIT / 1000}s，按上限发`);
            d = MAX_SEGMENT_WAIT;
        }
        waitMs = d;
        cursor = m.index + m[0].length;
    }
    pieces.push({ text: text.slice(cursor), waitMs });
    /**
     * 判空时把 next 标记摘掉（它们是分隔符，不是内容），但 card/image/voice 等
     * 原样留给下游。空段（既没正文、也没可执行动作）连同它的间隔一起丢。
     */
    const kept = [];
    for (const p of pieces) {
        const nre = /<<\s*next\s*[:：]\s*[^>]*>>/gi;
        const pRanges = codeRanges(p.text);
        /** 段内残留的 next 也按代码块排除——模型在围栏里写的示例要原样保留 */
        const clean = p.text.replace(nre, (mm, offset) => {
            if (typeof offset === 'number' && pRanges.some(([a, b]) => offset >= a && offset < b))
                return mm;
            return '';
        }).trim();
        const parsed = parseOutboundActions(clean);
        if (!parsed.text && !parsed.actions.length)
            continue;
        kept.push({ text: clean, waitMs: p.waitMs });
    }
    if (!kept.length)
        return [];
    /** 超上限：第 5 段之后的文本并进第 5 段，不丢内容也不刷屏 */
    if (kept.length > MAX_SEGMENTS) {
        const tail = kept.slice(MAX_SEGMENTS - 1);
        opts.log?.(`主动搭话：分了 ${kept.length} 段，超过 ${MAX_SEGMENTS} 段，后面的并到最后一段`);
        kept[MAX_SEGMENTS - 1] = {
            text: tail.map((x) => x.text).filter(Boolean).join('\n'),
            waitMs: kept[MAX_SEGMENTS - 1].waitMs,
        };
        kept.length = MAX_SEGMENTS;
    }
    return kept;
}
/** 段间等待：可被注入以便测试，不真的挂住进程 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 默认配置 */
export const DEFAULTS = {
    enabled: false,
    /** 主人私聊的 openid。空 = 不工作（不知道怎么发） */
    chatId: '',
    /** 免打扰：只在 [awakeFrom, awakeTo) 之间说话，小时 */
    awakeFrom: 8,
    awakeTo: 23,
    /** 随机间隔范围（分钟）。太小会烦，太大会忘 */
    minIntervalMinutes: 180,
    maxIntervalMinutes: 480,
    /** 每天最多主动几次 */
    maxPerDay: 3,
    /**
     * 上次主动说了、主人没回，最多再追几次。
     *
     * `1` = 说了没回可以再追一次，追完还没回就闭嘴（注释里第 5 条
     * 「追问只追一次」）。`0` = 说一次没回就不再开口。
     * **不设上限的话**，不回她就每 3–8 小时追一次，一路追满 `maxPerDay`，
     * 那是最典型的「像催债」。
     */
    followUps: 1,
    /** 给 AI 的指令 */
    prompt: '主人有一阵子没找你了。主动发一条私聊消息给他，简短、自然，像朋友随口搭话。'
        + '不要问「在吗」，不要解释你为什么突然说话，不要提这是定时任务。一句话就够。',
};
/** 这一小时在不在清醒时段内（跨零点也支持，比如 22 → 6） */
export function inAwakeWindow(hour, from, to) {
    if (from === to)
        return true; // 全天
    return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}
/**
 * 该不该现在说话。
 *
 * 抽成纯函数是为了能测——时间相关的逻辑最容易写错，
 * 而它错了的表现是「半夜三点被机器人叫醒」，代价太大。
 *
 * @param {object} state { nextAt, todayCount, day, lastOwnerAt, lastBotAt }
 * @param {object} cfg
 * @param {number} now
 * @returns {{fire:boolean, why:string}}
 */
export function shouldFire(state, cfg, now) {
    if (isOff(cfg.enabled))
        return { fire: false, why: '没开' };
    if (!cfg.chatId)
        return { fire: false, why: '没配 chatId' };
    const hour = new Date(now).getHours();
    if (!inAwakeWindow(hour, cfg.awakeFrom, cfg.awakeTo)) {
        return { fire: false, why: `免打扰（${cfg.awakeFrom}–${cfg.awakeTo} 点）` };
    }
    /**
     * 她自己要求安静（`<<silence:2h>>`）。
     *
     * 框架那边的会话闸也记了一份（拦收到的消息），这里必须**再记一份**：
     * 主动搭话走的是 outbound，不经过 pipeline，闸拦不到它。
     * 两边都记，才是「安静就是真的安静」。
     */
    if (state.silenceUntil && now < state.silenceUntil) {
        const mins = Math.ceil((state.silenceUntil - now) / MINUTE);
        return { fire: false, why: `她自己要求安静（还剩 ${mins} 分钟）` };
    }
    // 跨天了就把计数归零
    const day = new Date(now).toDateString();
    const count = state.day === day ? state.todayCount || 0 : 0;
    if (count >= (cfg.maxPerDay ?? DEFAULTS.maxPerDay)) {
        return { fire: false, why: `今天已经说了 ${count} 次` };
    }
    // 主人刚说过话，不用主动
    if (state.lastOwnerAt && now - state.lastOwnerAt < (cfg.minIntervalMinutes ?? 180) * MINUTE) {
        return { fire: false, why: '主人刚说过话' };
    }
    /**
     * **追问只追一次**（文件头第 5 条）。
     *
     * 以前这里只看 `lastOwnerAt`，于是主人一直不回就每 3–8 小时追一次，
     * 一路追满 `maxPerDay: 3`——三句话全都石沉大海，最像催债。
     * `lastBotAt` 早在 `fire()` 里就记了，但**全仓没有一处读它**，
     * 等于这条设计写在注释里、从没实现过。
     *
     * `unanswered` 是「连续几条主动消息没被回」，`noteOwner` 归零。
     * 老状态文件里没有这个字段时按 0 算，下一次 `fire()` 会从时间戳补回来
     * （见 `fire()` 里那段推导），所以升级不会卡在「永远 0」。
     */
    const followUps = Math.max(0, Number(cfg.followUps ?? DEFAULTS.followUps) || 0);
    if (Number(state.unanswered || 0) > followUps) {
        return {
            fire: false,
            why: `上次主动说了主人还没回（连着 ${state.unanswered} 条），不再追`,
        };
    }
    if (!state.nextAt || now < state.nextAt) {
        return { fire: false, why: '还没到时间' };
    }
    return { fire: true, why: '到点了' };
}
/**
 * 从模型输出里取 `<<silence:2h>>` 的毫秒数。没有返回 0。
 *
 * 为什么在 dsh-roost 这边也要解析一遍：主动搭话的文本由她生成，走的是
 * `speakup → sendOut → 通道层 → 外接协议`，出站标记由 `outbound-actions.js`
 * 统一执行；但 `fire()` 里那句 `raw.replace(/<<[^>]*>>/g, '')` 会把标记
 * **全部**抹平，抹掉之后时长就找不回来了。所以必须**先提取，再摘掉**。
 *
 * 单位默认分钟（`<<silence:30>>` 比 `<<silence:30m>>` 更可能是人想写的），
 * 上限 30 天——`<<silence:9999h>>` 那种等于永久静默，恢复只能靠面板。
 */
export function silenceMsOf(text) {
    const m = String(text ?? '').match(/<<silence[:：]\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*>>/i);
    if (!m)
        return 0;
    const mul = { s: 1000, m: MINUTE, h: 60 * MINUTE, d: 24 * 60 * MINUTE }[(m[2] || 'm').toLowerCase()];
    return Math.min(Math.round(Number(m[1]) * mul), 30 * 24 * 60 * MINUTE);
}
/** 下一次什么时候（在 [min, max] 之间随机） */
export function scheduleNext(cfg, now = Date.now()) {
    const min = Math.max(1, cfg.minIntervalMinutes ?? DEFAULTS.minIntervalMinutes);
    const max = Math.max(min, cfg.maxIntervalMinutes ?? DEFAULTS.maxIntervalMinutes);
    return now + (min + Math.random() * (max - min)) * MINUTE;
}
/**
 * 下一次什么时候 —— 跨天版。
 *
 * 给「今天的主动额度用完了」用。官方额度是**按天**算的，等一分钟没用，
 * 只能等跨天重置。推到下一个清醒时段开始（`awakeFrom` 点），
 * 再加 0–30 分钟随机：不加随机的话每天都会在同一个整点撞上去，一眼就是机器。
 */
export function scheduleNextDay(cfg, now = Date.now()) {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(cfg.awakeFrom ?? DEFAULTS.awakeFrom, 0, 0, 0);
    return d.getTime() + Math.random() * 30 * MINUTE;
}
export function createSpeakUp({ dataDir, cfgOf, ownerOf, generate, send, log = () => { } }) {
    const file = () => join(dataDir, 'speakup.json');
    /**
     * 当前配置，**已把「发给谁」补好**。
     *
     * `speakUp.chatId` 只是其中一种来源：Roost 那边本来就有一份更权威的
     * 主人 openid（`config/bots/<bot>.json` 的 `owners`）。以前这里只读
     * 自己那份，于是「Roost 认得主人、DSH 说没配」——用户没有任何理由
     * 知道要填两遍。
     *
     * 三级兜底，越靠前越优先：
     *   1. `speakUp.chatId`（面板显式填的，认人）
     *   2. `ownerOf()`（宿主给的：Roost 配置 / 从真实消息里学到的）
     *   3. 空 → 上层判定「没配」，什么都不做
     *
     * 抽成一个函数是因为原来三处（noteOwner / fire / tick）各拼了一遍，
     * 任何一处漏改就会出现「排期认了主人、发送却说不认识」。
     */
    function cfgNow() {
        const c = { ...DEFAULTS, ...(cfgOf().speakUp ?? {}) };
        if (!String(c.chatId || '').trim()) {
            const auto = String(ownerOf?.() || '').trim();
            if (auto)
                c.chatId = auto;
        }
        return c;
    }
    let state = {
        nextAt: 0, todayCount: 0, day: '', lastOwnerAt: 0, lastBotAt: 0,
        lastText: '', silenceUntil: 0, unanswered: 0,
    };
    try {
        state = { ...state, ...JSON.parse(readFileSync(file(), 'utf8')) };
    }
    catch { }
    function save() {
        try {
            writeJsonAtomic(file(), state, { indent: null });
        }
        catch (e) {
            log(`主动搭话状态存不下来：${e.message}`);
        }
    }
    /**
     * U15 批 B：读入后处理残留的在途标记（at-most-once）。
     * 盘上有 `inflight` = 上次进程在「平台已受理 → 本地落盘」之间崩了，
     * 按「可能已发」结案：清标记、把 `nextAt` 至少推到 `inflight.at + minInterval`，
     * 本轮不重发（宁可漏一条，不接受重复发一条）。
     */
    {
        const rec = recoverInflight(state, { now: Date.now() });
        if (rec.recovered) {
            const cfg = cfgNow();
            const minMs = Math.max(1, Number(cfg.minIntervalMinutes ?? DEFAULTS.minIntervalMinutes) || DEFAULTS.minIntervalMinutes) * MINUTE;
            state.nextAt = Math.max(Number(state.nextAt) || 0, (rec.at || Date.now()) + minMs);
            save();
            log('上次主动搭话结果不明，顺延');
        }
    }
    /** 收到主人的消息时调一下，用来算冷场 */
    function noteOwner(chatId) {
        const cfg = cfgNow();
        if (!cfg.chatId || chatId !== cfg.chatId)
            return;
        state.lastOwnerAt = Date.now();
        // 主人回来了，「连着几条没被回」的账清零——追问额度重新攒
        state.unanswered = 0;
        // 主人回来了，重新排期
        state.nextAt = scheduleNext(cfg);
        save();
    }
    async function fire(reason = '定时', opts = {}) {
        const cfg = cfgNow();
        /**
         * 扩展素材通道（0.4）会带 `material` 进来：把外部素材拼在原有 prompt 后面，
         * 让**模型**自己决定说不说、怎么说。不带 material 时行为和以前完全一致，
         * 所以冷场搭话那条路一个字都不用改。
         *
         * 素材也会记进这本主动开口账（todayCount / nextAt）——和 Aurabot 的
         * 「共享预算域」同口径：不管是谁让她开口，一天里主动找人的总次数都在
         * 同一本账上，才不会出现两条线各说 3 次、加起来 6 条刷屏。
         */
        /**
         * 没配主人 openid 就**什么都不做**：不建会话、不跑模型、不排期。
         *
         * `tick()` 和 `shouldFire()` 都检查过这一条，但面板上的「立刻走一次」
         * 是**直接调 `fire()`** 的，绕过前面所有门。以前这里没有检查，于是：
         *   1. 宿主那边拿字面量 `'speakup'` 当 chatId 建了一个假会话
         *      （会话列表里凭空多出一个叫「主动搭话」的会话）
         *   2. 跑了一轮模型（真的花钱）
         *   3. `compose` 拿到空 chatId，`journal.recent('')` 返回**所有会话**的
         *      最近几条，可能引用群里的对话（串场）
         *   4. 最后才在发送那一步报「缺 target」
         * 顺序整个是反的：该在第一行拦住的事，拖到最后一行才报。
         */
        if (!cfg.chatId && !opts.target) {
            return { ok: false, why: '不知道该发给谁：Roost 没配主人（owners），DSH 也没填 chatId' };
        }
        try {
            const prompt = opts.material ? `${cfg.prompt}\n\n${opts.material}` : cfg.prompt;
            /**
             * 素材要**单独**再传一份：宿主的 `generate` 在「主动搭话」分支里不直接用
             * 这个 prompt（`awake.compose()` 会另拼一套带记忆/惦记的模板），只把
             * `opts.material` 作为独立段落插进去。以前没传，结果模型根本没看到
             * 扩展投来的视频，自然只会回 `<<skip>>` —— 表现就是「投了素材、
             * 花了一次模型调用、什么都没发出去」。
             */
            const raw = String((await generate(prompt, { material: opts.material ?? '' })) ?? '').trim();
            /**
             * **她自己决定不说** —— 这是正常结局，不是失败。
             *
             * 第 5 期把"到点就发一句"改成了"到点问她要不要说"，她能说不。
             * 两种情况（空回答 / `<<skip>>`）都必须**重新排期**：
             * 不排的话 `tick` 每分钟都会再问她一次，等于每 60 秒叫醒一次，
             * 正好违反"只唤醒"这条铁律。
             *
             * 也不计入今日次数——她没说，就不该占掉今天开口的额度。
             */
            const skipped = !raw || /<<\s*skip\s*>>/i.test(raw);
            if (skipped) {
                state.nextAt = scheduleNext(cfg);
                save();
                log(`醒了但决定不说（${reason}）：${raw ? '模型给了 skip' : '没内容'}`);
                return { ok: false, skipped: true, why: raw ? '她自己决定不说' : 'AI 没说话' };
            }
            const silenceMs = silenceMsOf(raw);
            /**
             * **只摘掉宿主自己消费的标记**（`<<silence:>>` / `<<skip>>`），其余原样往下传。
             *
             * 以前这里是 `replace(/<<[^>]*>>/g, '')` —— 一刀把所有标记抹平，于是主动轮次
             * **永远发不出卡片、图片、语音**：`<<card:>>` / `<<image-alone:>>` 还没到
             * `outbound-actions.js` 就被吃掉了，看起来像「主动消息不支持富文本」，
             * 实际是这一行干的。被动回复那条链路没这行，所以聊天里能发。
             *
             * 下游标记交给 `outbound-actions.js` 解析：它认得 card / image-alone / voice /
             * say / button，并且「正文为空但只有卡片」时只发卡片、不发一条空消息。
             */
            const text = raw
                .replace(/<<\s*silence[:：][\s\S]*?>>/gi, '')
                .replace(/<<\s*skip\s*>>/gi, '')
                .trim();
            if (!text && silenceMs <= 0) {
                state.nextAt = scheduleNext(cfg);
                save();
                return { ok: false, skipped: true, why: '去掉标记后没内容' };
            }
            /**
             * 按 `<<next: 3s>>` 切成多段，段间等待后依次发。**每段仍走同一条
             * `send → sendOut → deliverBatch`**：card / image / voice 等富文本标记
             * 原样留在段里，由下游各自拆成独立消息；这里只管「段与段」的节奏。
             *
             * 无标记 = 单段，下面的循环只跑一次，和改动前逐字一致。
             */
            const segments = splitSegments(text, { log });
            /**
             * 纯静默请求（只有 `<<silence: 30m>>`、没有正文）：切段后是空数组，
             * 但「只要求安静」是合法结局——补一个空文本段走原发送路径，让下游
             * 记下 silenceUntil；否则这里直接返回 skipped，下一分钟又问一遍模型。
             */
            if (!segments.length && silenceMs > 0)
                segments.push({ text: '', waitMs: 0 });
            /**
             * 首段结果定整轮的成败 / 记账 / 排期：一次主动搭话无论发几段，
             * 都只算一次额度、一次 unanswered、一个 nextAt（否则分 3 段就吃掉
             * 今天 3 次主动额度）。后续段失败只记日志，不回滚也不中断剩余段。
             */
            let r = null;
            /**
             * U15 批 B：写前在途标记（WAL 语义）。
             * 切段完成、首段 `send` 之前先同步原子落盘：崩在「平台已受理 → 本地记账」
             * 之间时，重启读回 `inflight` 按「可能已发」顺延，不重发。
             */
            let attempt = null;
            if (segments.length) {
                const at = Date.now();
                const target = String(opts.target || cfg.chatId);
                attempt = {
                    id: newAttemptId('speakup', target, at),
                    at,
                    scene: opts.scene === 'group' ? 'group' : 'c2c',
                    target,
                };
                markInflight(state, attempt);
                save();
            }
            for (let i = 0; i < segments.length; i += 1) {
                const seg = segments[i];
                if (i > 0 && seg.waitMs > 0)
                    await sleep(seg.waitMs);
                const one = await send({
                    scene: opts.scene === 'group' ? 'group' : 'c2c',
                    target: opts.target || cfg.chatId,
                    /** silenceMs 是整轮状态，只挂首段；后续段不再重复设闸 */
                    text: seg.text, ...(i === 0 ? { silenceMs } : {}),
                    /** 群主动的硬前置由通道层真算好再传，channel.send 的默认值是 true */
                    ...(opts.scene === 'group' ? { hasGroupAuthz: Boolean(opts.hasGroupAuthz) } : {}),
                    /** 幂等键：首段 = attemptId，多段按 `${id}:${seg}` 约定 */
                    ...(attempt ? { requestId: i === 0 ? attempt.id : `${attempt.id}:${i}` } : {}),
                });
                if (i === 0)
                    r = one;
                else if (!one?.ok)
                    log(`主动搭话第 ${i + 1} 段没发出去：${one?.message || '未知原因'}`);
                /** 总开关在段间被关掉（sendOut 回 code:'disabled'）：停发后续段，不补发 */
                if (one?.code === 'disabled') {
                    log('主动搭话：段间总开关被关，后续段不发了');
                    if (i === 0)
                        r = one;
                    break;
                }
            }
            /** 极端：切段后全被判空（如只有分隔符）→ 按「没内容」处理，别记成发过 */
            if (!r) {
                clearInflight(state);
                state.nextAt = scheduleNext(cfg);
                save();
                return { ok: false, skipped: true, why: '去掉标记后没内容' };
            }
            /**
             * 只要求安静、没有要说的话：这不是「说了一次」，不能占今日额度，
             * 但要把 `silenceUntil` 记下来——否则下一分钟又问她一遍，
             * 她每分钟都说一次「让我静静」，比不静默还吵。
             */
            if (r?.ok && !text && silenceMs > 0) {
                state.silenceUntil = Date.now() + silenceMs;
                state.nextAt = state.silenceUntil + scheduleNext(cfg, 0);
                clearInflight(state);
                save();
                log(`她自己要求安静 ${Math.round(silenceMs / MINUTE)} 分钟（没说话）`);
                return { ok: true, silent: true, silenceMs };
            }
            const cls = classifySendResult(r);
            const now = Date.now();
            /**
             * `definite`（明确未发：quota/rate/disabled/去重跳过等）：不记账，
             * 按 code 重排下一次并清在途。
             *
             * 但「多久之后」要看失败原因——一律用随机间隔会让两种相反的情况
             * 都处理错：
             *   `quota` 今天这个会话的主动额度用完了，等一分钟也没用，
             *           按随机间隔（3–8 小时）重试就是一天空撞好几次，直接推到明天；
             *   `rate`  这一分钟发得太密，等一分钟就好，
             *           按随机间隔处理等于白白少说一次话。
             * 其余（disabled/去重/接口明确拒绝）按正常随机间隔，下次再说。
             *
             * 注意 quota 不是「她说得太多」——是**这个会话**今天的总额度被用掉了，
             * 面板手动发、别的插件 `ctx.push` 都记同一本账，所以跟 maxPerDay 无关。
             */
            if (cls === 'definite') {
                state.nextAt =
                    r?.code === 'quota' ? scheduleNextDay(cfg, now)
                        : r?.code === 'rate' ? now + MINUTE
                            : scheduleNext(cfg, now);
                clearInflight(state);
                save();
                log(`主动搭话没发出去（${r?.code || 'unknown'}）：${r?.message || '未知原因'}`);
                return { ok: false, code: r?.code, message: r?.message || '发失败' };
            }
            /**
             * `review`（审核中）/ `unknown`（结果不明）：按 at-most-once **视为已用**
             * ——不重试、后续段也不再补发，记账同成功（今日额度 +1、排下一次），
             * 但对外返回 `ok:false + unclear`，面板不把它当成「已送达」。
             */
            const unclear = cls === 'review' || cls === 'unknown';
            /**
             * 「连着几条没被回」的账。
             *
             * 三种情况要分开，只写 `+1` 会把第三种算错：
             *   1. 上一条被回了（或从没说过）→ 重新从 1 开始
             *   2. 有账（`unanswered > 0`）→ 往上加
             *   3. **老状态文件没有这个字段**（默认 0），但从 `lastBotAt > lastOwnerAt`
             *      看得出上一条确实欠着 → 这次是第 2 条
             * 少了第 3 条，升级后的第一次追问会被当成「第 1 条」，
             * 于是又能追满一整轮——等于这次修复对存量数据不生效。
             *
             * 必须在写新的 `lastBotAt` **之前**取旧值，否则比较永远成立。
             */
            const prevBotAt = Number(state.lastBotAt || 0);
            if (prevBotAt <= Number(state.lastOwnerAt || 0)) {
                state.unanswered = 1;
            }
            else if (Number(state.unanswered || 0) > 0) {
                state.unanswered = Number(state.unanswered) + 1;
            }
            else {
                state.unanswered = 2;
            }
            state.lastBotAt = Date.now();
            state.lastText = text.slice(0, 100);
            /**
             * 今天的次数：**试运行不算**（2026-11-18 复查）。话没真发出去，却把
             * `maxPerDay` 的名额吃掉，预览几次就「今天已经说过了」——和 `voice` /
             * `file` 额度是同一个道理。
             *
             * `unanswered` / `lastBotAt` 仍照写：「以为说过、没人回」是方案 §5.5.2
             * 明确要的试运行观感（记忆与惦记照写，只有真发那一步被跳过）。
             */
            if (!r?.dryRun) {
                state.todayCount = (state.day === new Date().toDateString() ? state.todayCount : 0) + 1;
                state.day = new Date().toDateString();
            }
            state.nextAt = scheduleNext(cfg);
            /**
             * 「说完这句，让我静静」——两个动作可以同时发生。
             * 排期取两者较大的那个，省得静默期内每分钟空问一遍。
             */
            if (silenceMs > 0) {
                state.silenceUntil = Date.now() + silenceMs;
                state.nextAt = Math.max(state.nextAt, state.silenceUntil);
                log(`顺带要求安静 ${Math.round(silenceMs / MINUTE)} 分钟`);
            }
            clearInflight(state);
            save();
            if (unclear) {
                log(`主动搭话结果不明（${cls}），按已用处理、不重发：${r?.message || '未知原因'}`);
                return {
                    ok: false, unclear: true,
                    ...(cls === 'review' ? { pending: true } : {}),
                    code: r?.code,
                    message: r?.message || '结果不明，按已用处理',
                };
            }
            log(`主动找主人说话了（${reason}）：${text.slice(0, 40)}`);
            /**
             * `dryRun` 要**透传出去**：扩展主动（`ext-proactive.drain`）靠它决定
             * 素材算不算「已发」——试运行把队列里的素材标成 sent，用户关掉试运行
             * 后就没东西可发了。
             */
            return { ok: true, text, ...(r?.dryRun ? { dryRun: true } : {}) };
        }
        catch (e) {
            log(`主动搭话失败：${e?.message ?? e}`);
            /**
             * 发送阶段抛错 = 结果不明（可能已受理）：按已用处理、清在途、不重试。
             * 还没落过在途（生成阶段就抛）则照旧只顺延，不占额度。
             */
            const wasInflight = Boolean(state.inflight);
            clearInflight(state);
            if (wasInflight) {
                state.todayCount = (state.day === new Date().toDateString() ? state.todayCount : 0) + 1;
                state.day = new Date().toDateString();
                state.lastBotAt = Date.now();
            }
            // 失败了也排下一次，不然会每分钟重试一次
            state.nextAt = scheduleNext(cfg);
            save();
            return { ok: false, message: e?.message ?? String(e), ...(wasInflight ? { unclear: true } : {}) };
        }
    }
    /** 每分钟跑一次 */
    async function tick(now = Date.now()) {
        const cfg = cfgNow();
        // 「没开」和「没配 chatId」是两件事，报同一个 why 会让人查错方向
        if (isOff(cfg.enabled))
            return { ok: false, why: '没开' };
        if (!cfg.chatId)
            return { ok: false, why: '不知道该发给谁：Roost 没配主人（owners），DSH 也没填 chatId' };
        // 第一次只排期，不触发——不能让 DSH 一启动就发一句「在吗」
        if (!state.nextAt) {
            state.nextAt = scheduleNext(cfg, now);
            save();
            return { ok: false, why: '首次排期' };
        }
        const d = shouldFire(state, cfg, now);
        if (!d.fire)
            return { ok: false, why: d.why };
        return fire('定时');
    }
    return {
        tick,
        fire,
        noteOwner,
        state: () => ({ ...state }),
        /**
         * 「现在能不能主动说话」——门与 `fire()` 内部用的是**同一份**配置。
         *
         * 外部（`/v1/proactive`）必须走这个方法，不要自己拿 `cfgOf().speakUp` 拼：
         *   · 原始配置没合并 `DEFAULTS`，`enabled` 缺失会被判成「没开」；
         *   · 没在 config 里填 `chatId` 时，`cfgNow()` 会从 `ownerOf()` 自动补，
         *     原始配置拿不到 —— 两条加起来，端点会**永远**返回「不能发」。
         */
        canFire: (now = Date.now()) => shouldFire(state, cfgNow(), now),
    };
}
