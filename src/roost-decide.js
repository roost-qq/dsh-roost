/**
 * 接话策略：这条群消息要不要理。
 * ============================
 *
 * 走 ai-chat 时这一层是它做的（`decide.js` 的 `shouldConsider`）。直连之后
 * 框架会把**每条群消息**都推过来，没有这层就等于：
 *
 *   · 群里每句话都触发一轮模型调用（费用直接爆）
 *   · 别人发个 `!/roll` 也被接走，插件之间抢活
 *   · 刚回完一句，下一句又立刻回，看起来像刷屏
 *
 * 所以规则逐条搬过来，行为对齐，只在两处刻意不搬：
 *   · **relevance 模式**（关键词相关度打分）——它省的是模型调用，不是能力；
 *     要搬得连词表一起搬，收益不抵复杂度。
 *   · 框架的「免 @ 窗口」（`sticky`）——那个是 `mentioned || isCommand || sticky`
 *     的合并布尔，认它就等于「@ 过一次之后句句都接」，用户设的「只在被 @ 时」
 *     形同虚设（ai-chat 线上真实反馈过）。
 *
 * 判定顺序（**顺序本身是语义**；025 起把「必回 / 连聊 / 插话」拆成正交层）：
 *   私聊 → 空消息 → 忽略词 → 必回四触发（@ / 引用 / 唤醒词 / 追问）
 *   → 静默 → 连聊 → 模式收敛 → 免@窗口 → 冷却 → 每分钟配额
 *   → 突发 / 每小时 → 群冷清 → 话题闸 → 插话概率
 *
 * 连聊必须在冷却与配额**之前**：那两道是为「她主动插话」设的，已经聊开了
 * 还随机丢一句很怪；次数上限交给 `engagedMaxTurns` 单独管。
 *
 * 2.2b 加的两层：**按群覆写**（`group.overrides[chatId]`，在入口把全局
 * 判据换掉）和**插话概率**（`group.interruptChance`，最后一道，只管「群里
 * 没人叫她的普通一句」）。两者默认都不生效，升级前后行为完全一致。
 */
/**
 * 总开关的判据**复用** `features.js` 的 `isOff`——那份认布尔 `false`，
 * 也认手改成字符串的 `"false"`。在这里再写一遍 `=== false` 就会漏后者：
 * 面板显示关着、实际还在接话。`features.js` 本身零 import，不循环。
 */
import { isOff } from './features.js';
/** 默认忽略词：别的插件靠这些前缀干活，别抢 */
export const DEFAULT_IGNORE = ['/'];
/**
 * 按群覆写允许改的键。
 *
 * 白名单而不是整份 spread：overrides 是用户手填的开放字典，把整个对象
 * 铺进判据等于让一个错键（比如 `__proto__` 或者拼错的 `maxPerHr`）悄悄
 * 影响她接不接话，而且面板上完全看不出来。只认这张表里的键。
 */
export const OVERRIDE_KEYS = Object.freeze([
    'mode', 'engagedMaxTurns', 'windowMin', 'cooldownSec', 'maxRepliesPerMin',
    /**
     * 连聊三项 + 必回两项（025 接话分层）：
     * `engagedEnabled` / `engageMin` 决定「连聊」这一层怎么判，
     * `replyToMe` / `wakeWords` 是两条不受接话方式限制的必回触发。
     */
    'engagedEnabled', 'engageMin', 'replyToMe', 'wakeWords',
    'maxPerHour', 'burstMax', 'quietStartHour', 'quietEndHour',
    /** 对外静默窗口（这段内只有主人叫得醒）——单群可单独设或关掉 */
    'guestQuietFrom', 'guestQuietTo',
    'shortAskMustReply', 'silent', 'ignoreWords',
    /** group 层自己的键也允许按群覆写 */
    'interruptChance',
    /** 话题与群活跃度（逐群可单独设） */
    'interests', 'minRelevance', 'minRecentMessages', 'activeWindowSec', 'burstWindowSec',
]);
/** 群响应模式：只决定「这个群让不让她说话」，不碰「说话时怎么判断该不该接」 */
export const GROUP_RESPONSE_MODES = Object.freeze(['chat', 'observe', 'off']);
/** 话题与群活跃度：全局值放在 `group` 段，可按群覆写（不走 roostHost.decide） */
const TOPIC_KEYS = Object.freeze(['interests', 'minRelevance', 'minRecentMessages', 'activeWindowSec']);
/**
 * 最近这段群聊和她感兴趣的话题有多相关（0–1）。
 *
 * 只做**子串命中**：命中的词数 × 0.3，封顶 1。不做分词、不做向量——
 * 这条路要的是「便宜且可解释」（决策链里能写出为什么），不是语义相似度。
 * 词表为空返回 0，调用方靠「词表空就不启用门槛」来兜底。
 *
 * @param {string[]} recentTexts 最近若干条群消息正文
 * @param {string[]} interests 感兴趣的话题词
 */
export function topicRelevance(recentTexts, interests) {
    const words = (Array.isArray(interests) ? interests : []).filter((w) => w && String(w).trim());
    if (!words.length)
        return 0;
    const text = (Array.isArray(recentTexts) ? recentTexts : []).join(' ').toLowerCase();
    let hits = 0;
    for (const w of words) {
        if (text.includes(String(w).trim().toLowerCase()))
            hits += 1;
    }
    return Math.min(1, hits * 0.3);
}
/**
 * 某个群当前响应模式。缺省 / 配坏一律 `chat`——升级前所有群都能接话，
 * 不能因为新增字段把老群弄哑。
 */
export function responseModeOf(cfg, chatId = '') {
    const group = cfg?.group ?? {};
    const id = String(chatId ?? '');
    const modes = group.responseModes;
    if (id && modes && typeof modes === 'object' && !Array.isArray(modes)) {
        const mode = modes[id];
        if (GROUP_RESPONSE_MODES.includes(mode))
            return mode;
    }
    return GROUP_RESPONSE_MODES.includes(group.responseDefault) ? group.responseDefault : 'chat';
}
/**
 * 不回应的人：按 openid 匹配，群范围可选「全部群 / 指定群」。
 *
 * 为什么不按 QQ 号：官方事件只给 openid；`uin` 是管理员在「身份」页
 * 手动绑定后才有的反查值，不能拿它当默认键。主人永远豁免——主人被误加进
 * 名单会让「她怎么不理我」变成最难查的一类问题。
 */
export function memberFiltered(cfg, chatId, sender, ownerIds = []) {
    const filter = cfg?.group?.memberFilter;
    if (!filter || filter.enabled !== true)
        return false;
    const id = String(chatId ?? '');
    const openid = String(sender?.openid ?? sender?.id ?? '').trim();
    if (!id || !openid)
        return false;
    const owners = (Array.isArray(ownerIds) ? ownerIds : [ownerIds])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean);
    if (owners.includes(openid))
        return false;
    const rules = Array.isArray(filter.rules) ? filter.rules : [];
    return rules.some((rule) => rule?.openid === openid
        && (rule.scope === 'all'
            || (rule.scope === 'groups' && Array.isArray(rule.groups) && rule.groups.includes(id))));
}
/** 概率夹紧到 0–100；没配 / 配坏了都当 100（= 不拦，保持原行为） */
function chanceOf(v) {
    const n = Number(v);
    if (!Number.isFinite(n))
        return 100;
    return Math.min(100, Math.max(0, n));
}
/**
 * 连聊这一层开不开。
 *
 * **三态而不是布尔**：`null` / 没配 = 跟随 `mode`（只有「聊开了就接下去」这一档
 * 才连聊），显式 `true` / `false` 覆盖。这样老配置一个字不改、行为也不变；
 * 而「`ai` + 连聊」这种 aurabot 的默认形态只要显式打开就行。
 */
export function engagedEnabledOf(decide = {}) {
    if (typeof decide?.engagedEnabled === 'boolean')
        return decide.engagedEnabled;
    return decide?.mode === 'engaged';
}
/** 连聊窗口长度（毫秒）。`engageMin` 缺省 / 配坏一律 3 分钟，和以前写死的值一致 */
export function engageMsOf(decide = {}) {
    return Math.max(1, Number(decide?.engageMin) || 3) * 60_000;
}
/**
 * 正文里有没有叫到唤醒词。**子串命中、不区分大小写**——中文用不上大小写，
 * 但用户完全可能填英文词（`Bot` / `bot`），精确匹配会漏。
 *
 * @returns {string} 命中的那个词（原样，写进 reason 给人看）；没命中返回空串
 */
function wakeHitOf(text, list) {
    const t = String(text ?? '').toLowerCase();
    if (!t)
        return '';
    const words = (Array.isArray(list) ? list : [])
        .map((w) => String(w ?? '').trim())
        .filter(Boolean);
    for (const w of words) {
        if (t.includes(w.toLowerCase()))
            return w;
    }
    return '';
}
/**
 * 解析某个会话真正生效的接话配置。
 *
 * 导出给单测和面板共用：同一份「谁覆盖谁」的逻辑只写一遍，别在三个地方
 * 各推一次。优先级：`guild.overrides[chatId]`（仅频道会话）> `group.overrides[chatId]`
 * > `roostHost.decide` 全局。`interruptChance` 单独走 group 层（decide 里没有这个键）。
 *
 * **两个来源不合并**：频道页写 `guild.overrides`、群页写 `group.overrides`，
 * 合并会把用户配置改写一份镜像，`pruneTo` 之后两份还会漂移。这里只做「挑一份」。
 *
 * @returns {{decide:object, chance:number, overridden:boolean}}
 */
export function resolveGroupPolicy(cfg, chatId = '') {
    const decide = { ...(cfg?.roostHost?.decide ?? {}) };
    const group = cfg?.group ?? {};
    const id = String(chatId ?? '');
    const groupOv = group.overrides?.[id];
    /**
     * 频道会话（`chatId` 形如 `guild:<guildId>`，框架与频道页两侧用的是同一个键）
     * 优先用「按频道覆写」，群覆写兜底——兜底是为了兼容手写进 `group.overrides`
     * 的同一份键，升级前后那些人的配置不能突然失效。
     *
     * 先过一遍对象校验再参与挑选：`guild.overrides[id]` 被手填成字符串 / 数组时，
     * 不能让 `??` 选中它、把 `group.overrides` 的兜底悄悄吃掉。
     */
    const guildRaw = id.startsWith('guild:') ? cfg?.guild?.overrides?.[id] : undefined;
    const guildOv = guildRaw && typeof guildRaw === 'object' && !Array.isArray(guildRaw)
        ? guildRaw : undefined;
    const raw = guildOv ?? groupOv;
    const ov = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    for (const k of OVERRIDE_KEYS) {
        if (k === 'interruptChance' || ov[k] === undefined)
            continue;
        decide[k] = ov[k];
    }
    /**
     * 话题与群活跃度的全局值在 `group` 段（和 `interruptChance` 同一套路），
     * 不在 `roostHost.decide` 里。单群覆写了就用覆写的，没覆写才落回全局。
     */
    for (const k of TOPIC_KEYS) {
        if (ov[k] !== undefined)
            continue;
        if (group[k] !== undefined)
            decide[k] = group[k];
    }
    /**
     * 027 迁移兜底：频道页在 027 之前把「话题相关度门槛」按 0–100 存
     * （用户填 30 就写 30），而合法范围是 0–1。这些值以前没人读，027 让
     * `guild.overrides` 生效后它们会一起醒过来——`judge` 里
     * `Math.min(1, …)` 把 30 夹成 1，等于要求相关度 100%，那个频道基本不再接话。
     *
     * 读时折回百分数，**只改副本**（`decide` 是 `{...}`，用户配置一个字不动），
     * 所以「面板上还是 30」这件事由客户端一并兼容，不需要重设。
     * 用 `> 1` 而不是 `>= 1`：`1` 是合法值（= 100%），不能折成 0.01。
     */
    if (Number(decide.minRelevance) > 1)
        decide.minRelevance = Number(decide.minRelevance) / 100;
    const chance = chanceOf(ov.interruptChance === undefined
        ? group.interruptChance : ov.interruptChance);
    return { decide, chance, overridden: Object.keys(ov).length > 0 };
}
/** 短问：明确在叫人，刹车不该拦它 */
export function isShortAsk(text, on = false) {
    if (!on)
        return false;
    const t = String(text ?? '').trim();
    if (!t || [...t].length > 12)
        return false;
    if (/^[?？!！]{1,3}$/.test(t))
        return true;
    /** 去掉句尾语气标点后**整串**匹配：只写 `$` 会把「今天好热在吗」也算成叫人 */
    const core = t.replace(/[?？!！。.、,，~～\s]+$/g, '');
    return /^(在吗|在不在|人呢|还在吗|喂|醒醒|出来)$/i.test(core);
}
/** 静默时段：起止相同表示关闭。跨零点（22→7）也要对 */
export function inQuietHours(p, hour = new Date().getHours()) {
    const h = Number(hour);
    if (!Number.isFinite(h))
        return false;
    const a = Number(p?.quietStartHour) || 0;
    const b = Number(p?.quietEndHour) || 0;
    if (a === b)
        return false;
    return a < b ? h >= a && h < b : h >= a || h < b;
}
/**
 * 对外静默窗口是否生效：`[from, to)`，`HH:mm`，支持跨夜。
 *
 * 与 `quietStartHour/quietEndHour` **正交**：那个管「她别插话」（对主人），
 * 这个管「别人别叫醒她」。所以两套并存，不合并——合成一个键之后，
 * 「深夜别插嘴但主人喊我还在」这种最常见的配置就表达不出来了。
 *
 * 为什么用分钟比较而不是整点：`01:30–08:00` 这种半小时边界必须精确生效。
 * 解析不出来 / 起止相同，一律当「没设」（fail-open，宁可多回一句）。
 */
export function guestQuietActive(ts, from, to) {
    const parse = (v) => {
        const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim());
        if (!m)
            return null;
        const h = Number(m[1]);
        const mi = Number(m[2]);
        if (!Number.isFinite(h) || !Number.isFinite(mi))
            return null;
        if (h > 23 || mi > 59)
            return null;
        return h * 60 + mi;
    };
    const a = parse(from);
    const b = parse(to);
    if (a === null || b === null || a === b)
        return false;
    const d = new Date(Number(ts) || Date.now());
    const cur = d.getHours() * 60 + d.getMinutes();
    return a < b ? cur >= a && cur < b : cur >= a || cur < b;
}
/**
 * 这条消息要不要因为「对外静默」被拦下（不起轮次）。
 *
 * **为什么不在 `judge()` 里判**：那里是同步路径，拿不到 `bucket`——框架的
 * message 事件只带 `sender.openid`，档位要 `roles.resolve` 异步查。
 * 硬在 judge 里判就只剩两条路：要么一律当成「不是主人」（**把主人也关在门外**），
 * 要么 fail-open 放行（窗口对谁都失效）。两条都不能要。
 *
 * 所以判定放在宿主拿到 `payload` 之后：那里 `sender.bucket` 已经是
 * `roles.resolve` 的结果，判定同步、精确，而且仍在**起轮之前**。
 *
 * @param {number} now
 * @param {{guestQuietFrom?:string, guestQuietTo?:string}} decide 该群生效的接话配置
 * @param {string} bucket `owner` / `admin` / `member` / …
 * @param {string} kind 框架四态（`c2c`/`dm` 是一对一）
 */
export function guestQuietSkip(now, decide, bucket, kind = 'group') {
    /**
     * **只管群**。一对一里不存在「别人叫醒她」——那是用户专门点开来跟自己说话，
     * 深夜私聊自己的机器人却被拦一句，属于明显的坏体验。
     */
    if (kind === 'c2c' || kind === 'dm')
        return { skip: false, reason: '' };
    const from = decide?.guestQuietFrom;
    const to = decide?.guestQuietTo;
    if (!guestQuietActive(now, from, to))
        return { skip: false, reason: '' };
    if (bucket === 'owner')
        return { skip: false, reason: '' };
    return { skip: true, reason: `对外静默（${from}–${to}），只有主人叫得醒她` };
}
/** 这条消息的正文。纯语音要走 asrText（content 是空串） */
/**
 * 这条消息「说了什么」：正文优先，没有正文就取附件里的语音转写。
 *
 * 导出给 `roost-observe.js` 共用：旁听写日记的正文和判定用的正文必须是
 * 同一份，否则「判定说有内容、日记写空」——纯语音消息会被悄悄漏记。
 */
export function saidOf(evt) {
    const said = String(evt?.content ?? '').trim();
    if (said)
        return said;
    /** `?? []` 挡不住「attachments 是对象」——非数组直接 `.map` 会抛，判定这条路不能炸 */
    const atts = Array.isArray(evt?.attachments) ? evt.attachments : [];
    return atts.map((a) => String(a?.asrText ?? '').trim()).filter(Boolean).join(' ');
}
/**
 * @param {object} o
 * @param {() => object} o.cfg 现读配置（`roostHost.decide` + `group`）
 * @param {() => number} [o.now]
 * @param {() => number} [o.random] 0–1 的随机数，注入给单测用
 * @param {(chatId:string, msgId:string) => boolean} [o.isOwnMessage]
 *   「这条被引用的消息是不是她自己发的」。不传 = 引用判定永远不成立，
 *   与加这个参数之前的行为完全一致（老测试与 `simulate.ts` 都不用改）。
 */
export function createDecider({ cfg, now = () => Date.now(), random = Math.random, 
/** 主人 openid（含 ownerAliases）——不回应名单的豁免用；不传就只按配置豁免不了 */
ownerIds = () => [], isOwnMessage = null, } = {}) {
    /** chatId → 每会话运行时状态 */
    const state = new Map();
    /**
     * 最近判定（决策链可视化，2.2b）。只存结构化数据，时间格式化交给面板。
     * 环形上限 40 条：这是给人看的排障记录，不是账本，不该无限长。
     */
    const recent = [];
    /** 现读 + 按群覆写：面板改了覆写，下一句就生效，不用重启 */
    const conf = (chatId) => resolveGroupPolicy(cfg(), chatId);
    function stOf(chatId) {
        let s = state.get(chatId);
        if (!s) {
            s = {
                windowUntil: 0,
                lastReplyAt: 0,
                replyTimes: [],
                policyTimes: [],
                /**
                 * 这一轮「连聊」已经连着接了几条。
                 *
                 * **锚点是她最后一次真发消息**（`lastReplyAt`），不是「上一次判定」：
                 * 旧代码用 `engagedAt !== lastReplyAt` 判断重置，而她每发一句
                 * `lastReplyAt` 就变，于是每接一句计数就清零、上限永远触发不了。
                 * 现在由 `check()` 按判定结果维护：`mode === 'engaged'` 就 +1，
                 * 其它一律归零；窗口过期时 judge 不可能返回 engaged，所以「过期清零」
                 * 自动成立，不需要另写一处。
                 */
                engagedRun: 0,
                /**
                 * 最近入站群消息（时间戳 / 截断正文），只给「群冷清」和「话题相关度」用。
                 * 只存内存、不落盘：重启后为空，冷清闸按「不知道就放行」处理。
                 */
                msgTimes: [],
                msgTexts: [],
                /** 这个群第一条被记录的消息时间：观察窗口没走满之前不下「冷清」结论 */
                msgFirstAt: 0,
            };
            state.set(chatId, s);
        }
        return s;
    }
    /**
     * 记一条入站群消息，供「群冷清」和「话题相关度」判据使用。
     *
     * **在判定之前记**：当前这条也算「群里在聊」的一条，否则群里刚好第 3 条
     * 触发门槛时会永远差一条。只记有正文的群消息——纯图/纯表情不算话题，
     * 也不该把冷清计数灌满。
     */
    function noteInbound(evt) {
        const chatId = String(evt?.chat?.chatId ?? '');
        const k = evt?.chat?.kind;
        if (!chatId || k === 'c2c' || k === 'dm')
            return;
        const text = saidOf(evt).slice(0, 80);
        if (!text)
            return;
        const s = stOf(chatId);
        const t = now();
        if (!s.msgFirstAt)
            s.msgFirstAt = t;
        s.msgTimes.push(t);
        s.msgTexts.push(text);
        if (s.msgTimes.length > 200)
            s.msgTimes = s.msgTimes.slice(-200);
        if (s.msgTexts.length > 40)
            s.msgTexts = s.msgTexts.slice(-40);
    }
    /**
     * 真正的判定收在 `impl.judge` 里，外面再包一层 `check` 只为记
     * 「这条为什么回 / 不回」——这里有二十多个 return，挨个插日志必漏一处。
     *
     * **只拦 `message` 事件**。`onNotice` 那条路上的框架事件
     * （`capabilities.changed` / `ext.call.request` / 审核结果通知 / 按钮回调）
     * 不受总开关影响：那些是宿主内部的通知与对账，不是她说话；拦了会让待确认
     * 的提案卡死、能力表停止刷新。以后别把这条当漏洞「补」上。
     *
     * @param {object} evt roost 的 message 事件 data
     * @returns {{go:boolean, force?:boolean, cooling?:boolean, delayMs?:number, reason:string}}
     */
    const impl = {
        judge(evt) {
            /**
             * 总开关排第一：关着时**连判定都不做**——不占配额、不动冷却状态、
             * 不给 runtime 记一笔「刚回过」。私聊也在这里被挡住（下面那条
             * 「私聊一律理」在它后面）。
             */
            if (isOff(cfg()?.enabled))
                return { go: false, reason: '总开关关着', mode: 'none' };
            const chatId = String(evt?.chat?.chatId ?? '');
            /** 按群覆写在这里生效；chance 是这一层的插话概率 */
            const { decide: c, chance } = conf(chatId);
            /** 四态投影：频道私信（dm）和普通单聊一样是「专门点开来跟你说话」 */
            const k = evt?.chat?.kind;
            const kind = (k === 'c2c' || k === 'dm') ? 'c2c' : 'group';
            /**
             * 不回应名单排在最前：被屏蔽的人 @、引用、喊名字都不该起一轮。
             * 主人豁免在 memberFiltered 里做；私聊完全不参与。
             */
            if (kind === 'group' && memberFiltered(cfg(), chatId, evt?.sender, ownerIds())) {
                return { go: false, reason: '不回应名单', mode: 'none' };
            }
            /**
             * 群响应模式：off 不接也不旁听；observe 只旁听（由宿主写日记）。
             * `chat` 继续往下走原有策略，一行行为都不改。
             */
            if (kind === 'group') {
                const mode = responseModeOf(cfg(), chatId);
                if (mode === 'off')
                    return { go: false, reason: '这个群设为不接话', mode: 'none' };
                if (mode === 'observe')
                    return { go: false, reason: '这个群只旁听', observe: true, mode: 'none' };
            }
            const s = stOf(chatId);
            const t = now();
            /**
             * 正文**提前算**：必回四触发（引用 / 唤醒词 / 追问）都要用它。
             * 旧代码把它放在忽略词之后，于是「叫名字」「追问」这两条根本没法排到
             * 模式收敛之前。
             */
            const text = saidOf(evt);
            /** 私聊一律理：用户专门点开来跟你说话，没有「打扰」的问题 */
            if (kind === 'c2c')
                return { go: true, force: true, reason: '私聊', mode: 'must' };
            const atts = Array.isArray(evt?.attachments) ? evt.attachments : [];
            /** 纯图片 / 纯语音：文本空但附件有东西，不能算空消息 */
            if (!text && !atts.length)
                return { go: false, reason: '空消息', mode: 'none' };
            const winMs = Math.max(1, Number(c.windowMin) || 3) * 60_000;
            /**
             * ---- 必回四触发（calling）----
             *
             * 这四条排在**所有「她主动」的闸之前**，也不受接话方式限制：被点名、
             * 被引用、被叫到名字、被追问，都是「明确在跟她说话」。旧代码只认 `@`，
             * `mention` 模式下引用她 / 叫名字 / 追问一律不回——语义太硬。
             */
            /**
             * a) 真 @：任何模式都直接接，`window` 模式顺手续窗。
             * **窗口只由真 @ 打开，不由命令打开**——否则发一条 `/roll` 也能让她
             * 接下来三分钟句句接话。
             */
            if (evt?.mentioned) {
                if (c.mode === 'window')
                    s.windowUntil = t + winMs;
                return { go: true, force: true, reason: '被 @', mode: 'must' };
            }
            /**
             * b) 引用她的消息：`replyTo` 指向她最近发出去的一条。
             *
             * 只有 `replyToMe === true` 才走这段（默认关，升级零变化），
             * 且 `isOwnMessage` 没注入时整段跳过——老调用方（`simulate.ts`、老测试）
             * 行为一字不变。`replyTo` 多数消息是 `null`，先判空再查。
             */
            if (c.replyToMe === true && evt?.replyTo && typeof isOwnMessage === 'function') {
                let own = false;
                try {
                    own = isOwnMessage(chatId, evt.replyTo) === true;
                }
                catch {
                    own = false;
                }
                if (own)
                    return { go: true, force: true, reason: '引用了她的消息', mode: 'must' };
            }
            /** c) 叫到唤醒词：子串命中、不区分大小写（见 `wakeHitOf`） */
            const wakeWord = wakeHitOf(text, c.wakeWords);
            if (wakeWord)
                return { go: true, force: true, reason: `叫到了「${wakeWord}」`, mode: 'must' };
            /**
             * d) 刚说完被追问（「在吗」「人呢」）：明确在叫人，刹车不该拦它。
             * 以前这一步在模式收敛**之后**，`mention` 模式下永远走不到。
             */
            if (isShortAsk(text, c.shortAskMustReply === true)) {
                return { go: true, force: true, reason: '被追问（在吗 / 人呢）', mode: 'must' };
            }
            /**
             * ---- 5 忽略词 ----
             *
             * **排在必回四触发之后**（任务书把它写在前面，这里刻意保留旧顺序）：
             * 既有断言 `simulate.test.js`「忽略词」那条钉死了「被 @ 的优先级高于
             * 忽略词」，而「默认配置零行为变化」是更硬的一条。忽略词管的是
             * 「别抢别的插件的指令」，没人叫她的时候才成立；有人 @ 她 / 引用她 /
             * 叫到她名字时，这句话就是对她说的。
             */
            const ignore = Array.isArray(c.ignoreWords) ? c.ignoreWords : DEFAULT_IGNORE;
            for (const w of ignore) {
                if (w && text.startsWith(w)) {
                    return { go: false, reason: `以「${w}」开头，像是别的插件的指令`, mode: 'none' };
                }
            }
            /**
             * ---- 7 静默 ----
             *
             * 只拦「她主动」：calling 四触发与私聊都在上面返回了。静默时段与
             * 「一键静默」是同一类闸（她别主动说话），所以并排放在这里；
             * 以前「一键静默」埋在刹车层，连聊抢在它前面就会被绕过。
             */
            const hour = new Date().getHours();
            if (inQuietHours(c, hour))
                return { go: false, reason: '静默时段', mode: 'none' };
            if (c.silent === true)
                return { go: false, reason: '主人设了静默', mode: 'none' };
            /**
             * 话题与冷清**只算一份**：第 8 层（连聊）与第 14 层（话题闸）必须用
             * 同一份判据，否则会出现「连聊说相关、插话说不相关」的自相矛盾。
             * 纯函数、无副作用，提前算不改变任何行为。
             */
            const minRecent = Math.max(0, Math.round(Number(c.minRecentMessages) || 0));
            const topicWords = Array.isArray(c.interests)
                ? c.interests.filter((w) => w && String(w).trim()) : [];
            const minRel = Math.min(1, Math.max(0, Number(c.minRelevance) || 0));
            /** 话题闸只有在「门槛 > 0 且词表非空」时才启用：只调门槛不填词会整片沉默 */
            const topicGate = minRel > 0 && topicWords.length > 0;
            const relevance = topicGate ? topicRelevance(s.msgTexts, topicWords) : null;
            /**
             * ---- 8 连聊 ----
             *
             * 「她刚说过话 → 接着聊」必须在冷却与每分钟配额**之前**：那两道是为
             * 「她主动插话」设的，已经聊开了还随机丢一句很怪。上限由
             * `engagedMaxTurns` 单独管（它比突发上限更精确，所以连聊也不进
             * `policyTimes` 计数）。
             */
            if (engagedEnabledOf(c) && s.lastReplyAt > 0 && t - s.lastReplyAt < engageMsOf(c)) {
                /**
                 * **别用 `|| 6`**：那会把 `engagedMaxTurns: 0` 吃成 6，用户「关掉连聊」
                 * 就永远关不掉。0 = 关。
                 *
                 * 「关」= **这一层整个不生效**（继续往下走常规判定），不是「连聊窗口内
                 * 一律不接」。早先这里直接返回 `连聊已关闭`，结果「连聊开 + 上限 0」比
                 * 「连聊开关关掉」还安静——与面板上写的「填 0 = 关掉连聊」正好相反。
                 */
                const max = Number.isFinite(Number(c.engagedMaxTurns)) ? Number(c.engagedMaxTurns) : 6;
                if (max > 0) {
                    /** 话题闸启用时，相关度不够就不算「在聊」（与第 14 层同一份判据） */
                    const related = !topicGate || (relevance !== null && relevance >= minRel);
                    if (related) {
                        if (s.engagedRun < max) {
                            return { go: true, reason: `连聊中（第 ${s.engagedRun + 1} 次）`, mode: 'engaged' };
                        }
                        /**
                         * 超限**不清零**（`mode` 仍记 `engaged`，计数由 `check()` 维护）：
                         * 清了就会变成「停一条又接」。
                         */
                        return { go: false, reason: `已经连着接了 ${max} 次没人接，先停一下`, mode: 'engaged' };
                    }
                }
            }
            /** ---- 9 模式收敛 ---- */
            if (c.mode === 'mention')
                return { go: false, reason: '当前是「只在被 @ 时回复」模式', mode: 'none' };
            if (c.mode === 'window') {
                if (s.windowUntil && t < s.windowUntil)
                    return { go: true, reason: '在 @ 之后的窗口内', mode: 'none' };
                return { go: false, reason: '不在 @ 之后的窗口内', mode: 'none' };
            }
            /** `ai` 模式：框架的「免@窗口 / 命令」仍算在叫她 */
            if (evt?.addressed)
                return { go: true, force: true, reason: '在免@窗口内 / 命令', mode: 'must' };
            /**
             * ---- 11 冷却 ----
             * 刚回过就别急着再回。
             *
             * **不丢消息**——冷却期内说的话要攒着，等冷却结束一起交出去。
             * 以前这里直接不接，用户在这 20 秒里说的三句全凭空消失，体感极差。
             */
            const cooldownSec = Number(c.cooldownSec) || 0;
            if (cooldownSec > 0 && s.lastReplyAt && t - s.lastReplyAt < cooldownSec * 1000) {
                const left = cooldownSec * 1000 - (t - s.lastReplyAt);
                return {
                    go: true,
                    cooling: true,
                    delayMs: Math.max(0, left),
                    reason: `冷却中（还剩 ${Math.ceil(left / 1000)} 秒，攒着）`,
                    mode: 'interject',
                };
            }
            /** ---- 12 每分钟配额：群里聊得热火朝天时别跟着狂刷 ---- */
            const perMin = Number(c.maxRepliesPerMin) || 0;
            if (perMin > 0) {
                s.replyTimes = s.replyTimes.filter((x) => t - x < 60_000);
                if (s.replyTimes.length >= perMin) {
                    return { go: false, reason: `每分钟最多 ${perMin} 条，已经用满`, mode: 'none' };
                }
            }
            /**
             * ---- 13 突发上限 / 每小时上限 ----
             *
             * **位置与计数器都不动**（`policyTimes`）：这是给「她主动插话」设的护栏。
             * 连聊不受它约束（第 8 层已经 return），`engagedMaxTurns` 是更精确的上限。
             */
            s.policyTimes = s.policyTimes.filter((x) => t - x < 3_600_000);
            const burstMax = Number(c.burstMax) || 0;
            if (burstMax > 0) {
                /** 窗口可调（默认 120 秒 = 以前写死的值），夹在 30–600 秒 */
                const burstWinSec = Math.min(600, Math.max(30, Number(c.burstWindowSec) || 120));
                if (s.policyTimes.filter((x) => t - x < burstWinSec * 1000).length >= burstMax) {
                    return { go: false, reason: `${burstWinSec} 秒内最多接 ${burstMax} 次`, mode: 'none' };
                }
            }
            const perHour = Number(c.maxPerHour) || 0;
            if (perHour > 0 && s.policyTimes.length >= perHour) {
                return { go: false, reason: `每小时最多接 ${perHour} 次`, mode: 'none' };
            }
            /**
             * 插话概率也算「策略开着」：不加这一项，`chance < 100` 时会在下面
             * 提前 return「交给模型判断」，概率永远轮不到判（面板上改了没反应）。
             *
             * 位置放在第 15 层之前、且**在每分钟配额之后**：配额不在 `policyOn`
             * 里，提到它前面会让默认配置（冷却 20 秒 / 每分钟 3 条）彻底失效。
             */
            const policyOn = burstMax > 0 || perHour > 0
                || Boolean(c.quietStartHour) || Boolean(c.quietEndHour)
                || c.shortAskMustReply === true || c.silent === true || chance < 100
                || minRecent > 0 || topicGate;
            if (!policyOn)
                return { go: true, reason: '交给模型判断', mode: 'interject' };
            /** 纯图 / 纯语音没有正文，相关度没法算，直接放行 */
            if (atts.length && !text) {
                s.policyTimes.push(t);
                return { go: true, reason: '有附件，交给模型看', mode: 'interject' };
            }
            /**
             * ---- 14 群冷清 / 话题闸 ----
             *
             * 群冷清时不插话：最近 `activeWindowSec` 秒内群消息条数不够就不插。
             *
             * 只拦「主动插话」——被 @、引用、唤醒词、短问、连聊、纯附件都在上面
             * return 了。**观察窗口没走满时放行**：刚启动 / 新群时环里没有历史，
             * 「不知道」不能当成「冷清」，否则每次重启都会哑上几分钟；等窗口攒满
             * （这时群里真有话也早该有记录了）再开始判。
             */
            if (minRecent > 0) {
                const winMs = Math.min(3600, Math.max(30, Number(c.activeWindowSec) || 300)) * 1000;
                if (s.msgFirstAt && t - s.msgFirstAt >= winMs) {
                    const count = s.msgTimes.filter((x) => t - x < winMs).length;
                    if (count < minRecent) {
                        return {
                            go: false,
                            reason: `群里没在聊（近 ${Math.round(winMs / 1000)} 秒 ${count} 条 < ${minRecent} 条）`,
                            mode: 'none',
                        };
                    }
                }
            }
            /**
             * 话题相关度门槛：和她感兴趣的话题关系不大就不插嘴。
             *
             * 是**硬闸**（低于门槛直接不接），过了闸才走概率；概率为 100 时仍然
             * 100（「100 = 不筛」是既有语义）。概率 < 100 时相关度会把概率放大
             * 到 `chance × (1 + 4 × 相关度)`，最多 100。
             */
            let chanceEff = chance;
            if (topicGate) {
                if (relevance === null || relevance < minRel) {
                    return {
                        go: false,
                        reason: `话题和她关系不大（相关度 ${Number(relevance ?? 0).toFixed(2)} < ${minRel}）`,
                        mode: 'none',
                    };
                }
                chanceEff = Math.min(100, chance * (1 + 4 * relevance));
            }
            /**
             * ---- 15 插话概率 ----
             *
             * 走到这里的是「群里普普通通一句、没人叫她、也不在连聊中」。
             *
             * 私聊、@、引用、唤醒词、短问、纯附件、engaged 连聊都在上面各自
             * return 了——那些是明确在叫她 / 已经聊开了，随机丢掉一句会很怪。
             * 概率只管「她要不要主动插这句嘴」，这也是 aurabot 那个「插话」旋钮的本意。
             *
             * 没中时**不** push policyTimes：没接的话不该占掉刹车额度。
             */
            if (chanceEff < 100 && random() * 100 >= chanceEff) {
                return {
                    go: false,
                    reason: relevance === null
                        ? `插话概率 ${chance}%，这次没中`
                        : `插话概率 ${Math.round(chanceEff)}%（相关度 ${relevance.toFixed(2)} 放大），这次没中`,
                    mode: 'none',
                };
            }
            s.policyTimes.push(t);
            return {
                go: true,
                reason: relevance === null ? '交给模型判断' : `话题相关（${relevance.toFixed(2)}）`,
                mode: 'interject',
            };
        },
    };
    return {
        /**
         * @param {object} evt roost 的 message 事件 data
         * @returns {{go:boolean, force?:boolean, cooling?:boolean, delayMs?:number, reason:string}}
         */
        check(evt) {
            /** 先记账再判：话题/冷清看的是「含当前这条」的最近一段 */
            if (!isOff(cfg()?.enabled))
                noteInbound(evt);
            const v = impl.judge(evt);
            /**
             * 连聊计数**只在这里维护**：judge 是纯判定，单测里手动调它不该改状态。
             * `mode === 'engaged'` 就 +1（超限那次也算「还在连聊里」，否则会变成
             * 「停一条又接」）；其它一律归零——窗口过期时 judge 不可能返回 engaged，
             * 所以「过期清零」自动成立，不需要另写一处。
             */
            const s = stOf(String(evt?.chat?.chatId ?? ''));
            if (v.mode === 'engaged')
                s.engagedRun += 1;
            else
                s.engagedRun = 0;
            /** 决策链：每条都记，包括不接的那些（排障最想看的恰恰是「为什么没回」） */
            recent.push({
                at: now(),
                chatId: String(evt?.chat?.chatId ?? ''),
                kind: (evt?.chat?.kind === 'c2c' || evt?.chat?.kind === 'dm') ? 'c2c' : 'group',
                text: saidOf(evt).slice(0, 40),
                go: v.go === true,
                observe: v.observe === true,
                /** `must` / `engaged` / `interject` / `none`：排障时一眼看出走了哪一层 */
                mode: String(v.mode ?? 'none'),
                reason: String(v.reason ?? ''),
            });
            if (recent.length > 40)
                recent.shift();
            return v;
        },
        /** 最近判定（决策链可视化）：新的在前，只在内存里，不落盘 */
        recent(limit = 20) {
            const n = Number(limit);
            const take = Number.isFinite(n) ? Math.min(Math.max(n, 1), 40) : 20;
            return recent.slice(-take).reverse();
        },
        /** 真的发出去了才记——没发出去就记，冷却会白白吃掉下一句 */
        noteReplied(chatId) {
            const s = stOf(String(chatId ?? ''));
            const t = now();
            s.lastReplyAt = t;
            s.replyTimes.push(t);
            if (s.replyTimes.length > 60)
                s.replyTimes = s.replyTimes.slice(-60);
        },
        /** 面板/测试用：当前攒着的会话数与状态快照 */
        snapshot() {
            const out = {};
            for (const [id, s] of state)
                out[id] = { ...s };
            return out;
        },
    };
}
