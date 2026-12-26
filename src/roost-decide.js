/**
 * 接话判定内核（028：整体换成 aurabot V2 形态）。
 * ================================================
 *
 * 两阶段：
 *   1. 场景归属 `group-scene.ts`（移植自 aurabot V2，MIT）：5 类场景
 *      direct / continue / candidate / ambiguous / background + 并行对话 + 期望 + 自适应等待；
 *   2. 策略裁决 `decideGroupReply()`（照 V2 `src/chat/policy/rules/group.ts` 的分支与顺序）：
 *      对外静默 → 机器人降权 → direct(mustMaxPerHour，主人豁免) → ambiguous/background →
 *      continuing(engaged，**在静默时段之前**) → quietHours → directFollowup →
 *      burst → continue(engagedEnabled/engagedMax) → joined → proactiveEnabled/chance →
 *      interject 预算/冷却 → 概率抽签 → interject。
 *
 * 判定顺序（同步 `check(evt)`，返回 verdict）：
 *   总开关/私聊开关/静音 → ignoreWords（**我方扩展，V2 无**）→ responseMode(off/modules 旁听)
 *   → triggers(@ / 引用 / 唤醒词 / 戳一戳 20s 去抖) → 场景归属 → decideGroupReply
 *   → 排队中的 interject 计入冷却/小时配额 → hooks.groupDecide（fail-open）→ verdict。
 *
 * 与 V2 的差异只有 `ignoreWords`（QQ 插件指令前缀安全边界）；其余顺序照搬。
 */
import { isOff } from './features.js';
import { createGroupScenes } from './group-scene.js';
/** 默认忽略词：别的插件靠这些前缀干活，别抢（我方保留项，V2 无） */
export const DEFAULT_IGNORE = ['/'];
/**
 * `/active` 加入话题后的有效期：3 分钟。
 * 对齐 aurabot V2 `packages/modules/chat/hub.ts:1160-1185` 的 `ENGAGE_MS = 3 * 60_000`
 * （`joinTopic` 写 `groupEngaged.set(room, now + ENGAGE_MS)`，`leaveTopic` 删掉它并
 * `scenes.forgetRoom(room)`；`events/message.ts:439` 用 `now < groupEngaged` 判 `joined`）。
 */
export const ENGAGE_MS = 3 * 60_000;
/** 按会话覆写只接受这 4 个键（与 config.ts `DECIDE_OVERRIDE_KEYS`、029 面板共用） */
export const OVERRIDE_KEYS = Object.freeze([
    'proactiveEnabled', 'engagedEnabled', 'interjectChance', 'responseMode',
]);
/** 响应模式三档：chat 正常 / modules 仅扩展模块 / off 不回复（消息仍进旁听） */
export const GROUP_RESPONSE_MODES = Object.freeze(['chat', 'modules', 'off']);
/** V2 `DEFAULT_GROUP_POLICY` 的有效 12 键 + 对外静默两键（已删的话题/冷清四键不在此） */
export const DEFAULT_POLICY = Object.freeze({
    proactiveEnabled: true,
    engagedEnabled: null,
    interjectChance: 0.22,
    cooldownSec: 60,
    maxPerHour: 10,
    quietHours: Object.freeze([1, 8]),
    engagedMax: 4,
    burstMax: 8,
    burstWindowSec: 120,
    mustMaxPerHour: 100,
    ignoreAtOthers: false,
    guestQuietFrom: null,
    guestQuietTo: null,
});
const THROTTLED_REASONS = new Set([
    '静默时段', '对外静默窗口', '机器人普通发言降权', '本小时被叫次数已达上限',
    '旁听预算或间隔', '短时间发言已达上限', '群聊续接关闭或已达连续次数上限',
    '本次旁听', '戳一戳太频繁',
]);
const SKIP_REASONS = new Set([
    '对方也收到了另一段对话的请求', '同一人有多个未完成的回应', '主动旁听关闭',
]);
function plainObj(v) {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
/** 全局 policy + 该 chatId 覆写（群/频道共用白名单；频道键 `guild:<id>` 优先 guild.overrides） */
function overrideFor(cfg, chatId) {
    const id = String(chatId ?? '');
    if (!id)
        return {};
    const decideOv = plainObj(cfg?.roostHost?.decide?.overrides)[id];
    const base = decideOv && typeof decideOv === 'object' && !Array.isArray(decideOv) ? decideOv : {};
    if (id.startsWith('guild:')) {
        const guildOv = plainObj(cfg?.guild?.overrides)[id];
        if (guildOv && typeof guildOv === 'object' && !Array.isArray(guildOv))
            return guildOv;
    }
    return base;
}
/**
 * 解析某个会话真正生效的策略：`{ ...policy, responseMode, overridden }`。
 * 只读新结构 `roostHost.decide.policy` / `overrides`，旧键不再作为读取路径。
 */
export function resolvePolicy(cfg, chatId = '') {
    const decide = plainObj(cfg?.roostHost?.decide);
    const policy = { ...DEFAULT_POLICY, ...plainObj(decide.policy) };
    const ov = overrideFor(cfg, chatId);
    if (typeof ov.proactiveEnabled === 'boolean')
        policy.proactiveEnabled = ov.proactiveEnabled;
    if (typeof ov.engagedEnabled === 'boolean')
        policy.engagedEnabled = ov.engagedEnabled;
    if (ov.interjectChance !== undefined && ov.interjectChance !== null && ov.interjectChance !== '') {
        const n = Number(ov.interjectChance);
        if (Number.isFinite(n))
            policy.interjectChance = Math.min(1, Math.max(0, n));
    }
    const globalMode = GROUP_RESPONSE_MODES.includes(decide.responseMode) ? decide.responseMode : 'chat';
    const responseMode = GROUP_RESPONSE_MODES.includes(ov.responseMode) ? ov.responseMode : globalMode;
    return { ...policy, responseMode, overridden: Object.keys(ov).length > 0 };
}
/** 兼容旧调用名：返回 `{ decide, policy, chance, overridden }`（chance 为百分数，仅供展示） */
export function resolveGroupPolicy(cfg, chatId = '') {
    const merged = resolvePolicy(cfg, chatId);
    const { responseMode, overridden, ...policy } = merged;
    return {
        decide: { ...policy, responseMode },
        policy,
        chance: Math.round((Number(policy.interjectChance) || 0) * 100),
        overridden,
    };
}
/** 某个会话当前响应模式：`chat / modules / off`（缺省 chat） */
export function responseModeOf(cfg, chatId = '') {
    return resolvePolicy(cfg, chatId).responseMode;
}
/** 静默时段：`quietHours = [起, 止)`，整点；两值相等 / 非法 = 关；跨零点也要对 */
export function inQuietHours(quiet, hour = new Date().getHours()) {
    const arr = Array.isArray(quiet) ? quiet : Array.isArray(quiet?.quietHours) ? quiet.quietHours : null;
    if (!arr || arr.length !== 2)
        return false;
    const a = Number(arr[0]);
    const b = Number(arr[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b) || a === b)
        return false;
    const h = Number(hour);
    if (!Number.isFinite(h))
        return false;
    return a < b ? h >= a && h < b : h >= a || h < b;
}
/**
 * 对外静默窗口是否生效：`[from, to)`，`HH:mm`，支持跨夜。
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
 * 放在宿主拿到 payload（roles.resolve 之后）调用：同步判定拿不到 bucket。
 */
export function guestQuietSkip(now, decide, bucket, kind = 'group') {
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
/** 这条消息「说了什么」：正文优先，没有正文就取附件里的语音转写（与旁听共用） */
export function saidOf(evt) {
    const said = String(evt?.content ?? '').trim();
    if (said)
        return said;
    const atts = Array.isArray(evt?.attachments) ? evt.attachments : [];
    return atts.map((a) => String(a?.asrText ?? '').trim()).filter(Boolean).join(' ');
}
/** 正文里有没有叫到唤醒词（子串、不区分大小写） */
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
 * 解析模型输出里的 `<await-reply user kind>` 期望标记（照 V2 `deliver.ts` 的
 * `requestedFollowup`）。只认结尾（`</message>` 之后或全文末尾），`kind` 为
 * `image` / `message`，`user` 必须是本轮参与者。
 */
export function parseAwaitReply(raw, participants = []) {
    const text = String(raw ?? '');
    const end = text.toLowerCase().lastIndexOf('</message>');
    const trailer = end >= 0 ? text.slice(end + '</message>'.length) : text;
    const tag = trailer.match(/<await-reply\b[^<>]*\/>/i)?.[0];
    if (!tag)
        return undefined;
    const uid = tag.match(/\buser=["']([^"'<>]+)["']/i)?.[1];
    const kind = tag.match(/\bkind=["'](image|message)["']/i)?.[1];
    if (!uid || !participants.map(String).includes(uid) || (kind !== 'image' && kind !== 'message')) {
        return undefined;
    }
    return { uid: String(uid), kind };
}
/** 必回每小时上限（主人豁免） / 主动插话的每小时与冷却预算 */
export function groupBudgetReason(mode, policy, times, now, exempt = false) {
    if (mode === 'must') {
        return !exempt && policy.mustMaxPerHour > 0 && times.length >= policy.mustMaxPerHour
            ? '本小时被叫次数已达上限'
            : '';
    }
    if (mode === 'interject' &&
        (times.length >= policy.maxPerHour
            || times.some((at) => now - at < policy.cooldownSec * 1000)))
        return '旁听预算或间隔';
    return '';
}
/** 短时间发言上限（burstWindowSec 内达到 burstMax 次） */
export function groupBurstReached(policy, times, now) {
    return times.filter((at) => now - at < policy.burstWindowSec * 1000).length >= policy.burstMax;
}
/**
 * 策略裁决（照 V2 `decideGroupReply` 的顺序与分支）。
 * 入参 `p`：policy / scene / continuing / now / hour / fromOwner / engagedRun /
 * joined / rand / interjectTimes / botReplyTimes / mustTimes / botSender / addressed。
 * 输出 `{ reply, mode, reason }`。
 */
export function decideGroupReply(p) {
    const pol = p.policy || DEFAULT_POLICY;
    const scene = p.scene;
    const quiet = (reason) => ({ reply: false, mode: 'none', reason });
    const accept = (mode) => ({ reply: true, mode, reason: scene.reason });
    if (!p.fromOwner && guestQuietActive(p.now, pol.guestQuietFrom, pol.guestQuietTo)) {
        return quiet('对外静默窗口');
    }
    const weight = p.botSender && !p.addressed && !p.fromOwner ? 0.1 : 1;
    if (weight < 1 && (p.rand || Math.random)() >= weight)
        return quiet('机器人普通发言降权');
    const called = scene.kind === 'direct';
    if (called) {
        const times = (p.mustTimes || []).filter((t) => p.now - t < 3600_000);
        const reason = groupBudgetReason('must', pol, times, p.now, p.fromOwner);
        if (reason)
            return quiet(reason);
        return accept('must');
    }
    if (scene.kind === 'ambiguous' || scene.kind === 'background')
        return quiet(scene.reason);
    if (p.continuing)
        return accept('engaged');
    if (inQuietHours(pol.quietHours, p.hour))
        return quiet('静默时段');
    if (scene.directFollowup && pol.engagedEnabled !== false && pol.engagedMax > 0) {
        return accept('engaged');
    }
    if (groupBurstReached(pol, p.botReplyTimes || [], p.now))
        return quiet('短时间发言已达上限');
    if (scene.kind === 'continue') {
        if (!(pol.engagedEnabled ?? pol.interjectChance > 0)
            || (scene.engagedRun || 0) >= pol.engagedMax)
            return quiet('群聊续接关闭或已达连续次数上限');
        return accept('engaged');
    }
    if (p.joined && (pol.engagedEnabled ?? true) && p.engagedRun < pol.engagedMax) {
        return accept('engaged');
    }
    if (!pol.proactiveEnabled || pol.interjectChance <= 0)
        return quiet('主动旁听关闭');
    const times = (p.interjectTimes || []).filter((t) => p.now - t < 3600_000);
    const reason = groupBudgetReason('interject', pol, times, p.now);
    if (reason)
        return quiet(reason);
    if (!scene.anchored && (p.rand || Math.random)() >= pol.interjectChance)
        return quiet('本次旁听');
    return accept('interject');
}
/**
 * @param {object} o
 * @param {() => object} o.cfg 现读配置（`roostHost.decide`）
 * @param {() => number} [o.now]
 * @param {() => number} [o.random] 0–1 随机数，注入给单测
 * @param {() => string[]} [o.ownerIds] 主人 openid（主人豁免 mustMaxPerHour / 对外静默）
 * @param {(chatId:string, msgId:string) => boolean} [o.isOwnMessage] 引用判定
 * @param {() => number} [o.moodChatty] mood.chatty（0.4–1.5），无状态返回 1.0
 * @param {(chatId:string) => boolean} [o.isMuted] 时长静音查询
 * @param {(chatId:string) => string|undefined} [o.paceOf] pace 临时档（quiet / chatty）
 * @param {(evt:object) => string[]} [o.wakeWordsOf] 人格级唤醒词（优先于 decide.wakeWords）
 * @param {(decision:object, info:object) => object|void} [o.groupDecide] 扩展钩子（fail-open）
 * @param {(evt:object) => boolean} [o.isBotSender] 机器人自己发的消息（V2 降权 0.1）
 * @param {(msg:string) => void} [o.log]
 */
export function createDecider({ cfg, now = () => Date.now(), random = Math.random, ownerIds = () => [], isOwnMessage = null, moodChatty = () => 1, isMuted = () => false, paceOf = () => undefined, wakeWordsOf = () => [], groupDecide = null, isBotSender = () => false, log = () => { }, } = {}) {
    const state = new Map();
    const scenes = createGroupScenes();
    const recent = [];
    function stOf(chatId) {
        let s = state.get(chatId);
        if (!s) {
            s = {
                botReplyTimes: [],
                interjectTimes: [],
                mustTimes: [],
                engagedRun: 0,
                engagedUntil: 0,
                pending: [],
                lastPokeAt: 0,
            };
            state.set(chatId, s);
        }
        return s;
    }
    function pushRecent(chatId, entry) {
        recent.push({ at: now(), chatId, ...entry });
        if (recent.length > 40)
            recent.shift();
    }
    function decisionTypeOf(verdict) {
        if (verdict.go === true)
            return 'reply';
        if (verdict.observe === true)
            return 'observe';
        const r = String(verdict.reason ?? '');
        if (THROTTLED_REASONS.has(r))
            return 'throttled';
        if (SKIP_REASONS.has(r))
            return 'skip';
        return 'blocked';
    }
    /**
     * 判定一条消息。同步（保持 `createDecider().check(evt)` 调用形态），返回 verdict：
     * `{ go, force?, cooling?, delayMs?, reason, observe?, mode, kind, tier, chance, waitMs? }`。
     */
    function check(evt) {
        const t = now();
        const chatId = String(evt?.chat?.chatId ?? '');
        const rawKind = evt?.chat?.kind;
        const isPrivate = rawKind === 'c2c' || rawKind === 'dm';
        const isPoke = evt?.trigger === 'poke' || evt?.kind === 'poke';
        const cfgNow = cfg() ?? {};
        const decideCfg = plainObj(cfgNow.roostHost?.decide);
        const triggers = {
            private: true, mention: true, quote: true, name: true, poke: false,
            ...plainObj(decideCfg.triggers),
        };
        const merged = resolvePolicy(cfgNow, chatId);
        const responseMode = merged.responseMode;
        const basePolicy = { ...merged };
        delete basePolicy.responseMode;
        delete basePolicy.overridden;
        const finish = (verdict, kind, tier, chance, observeOverride) => {
            const v = {
                ...verdict,
                kind,
                tier,
                chance: Number.isFinite(chance) ? chance : 0,
            };
            if (observeOverride !== undefined)
                v.observe = observeOverride;
            pushRecent(chatId, {
                kind,
                tier,
                decision: decisionTypeOf(v),
                reason: String(v.reason ?? ''),
                chance: Number.isFinite(chance) ? chance : 0,
            });
            return v;
        };
        const blocked = (reason, kind, tier, chance) => finish({ go: false, reason, mode: 'none' }, kind, tier, chance);
        /* 1. 总开关 / 私聊开关 / 静音 */
        if (isOff(cfgNow?.enabled))
            return blocked('总开关关着', 'none', 'direct', 0);
        if (!isPoke && isPrivate && triggers.private === false) {
            return blocked('私聊已关闭', 'direct', 'direct', 0);
        }
        if (isMuted(chatId))
            return blocked('静音中', 'none', isPrivate ? 'direct' : 'interject', 0);
        const text = saidOf(evt);
        const s = stOf(chatId);
        /* 2. ignoreWords（我方扩展，V2 无；必须在必回判定之前） */
        if (!isPrivate) {
            const ignore = Array.isArray(decideCfg.ignoreWords) ? decideCfg.ignoreWords : DEFAULT_IGNORE;
            for (const w of ignore) {
                if (w && text.startsWith(String(w))) {
                    return blocked(`以「${w}」开头，像是别的插件的指令`, 'none', 'interject', 0);
                }
            }
        }
        /* 3. 响应模式（off / modules 都只旁听，消息仍进旁听记录） */
        if (!isPrivate) {
            if (responseMode === 'off') {
                return finish({ go: false, observe: true, reason: '这个群设为不接话', mode: 'none' }, 'none', 'interject', 0);
            }
            if (responseMode === 'modules') {
                return finish({ go: false, observe: true, reason: '这个群只交给扩展模块', mode: 'none' }, 'none', 'interject', 0);
            }
        }
        /* 4. 触发：私聊 / 戳一戳 / @ / 引用 / 唤醒词 */
        let poke = false;
        if (isPoke) {
            if (triggers.poke !== true)
                return blocked('戳一戳触发已关闭', 'direct', 'direct', 0);
            if (t - (s.lastPokeAt || 0) < 20_000)
                return blocked('戳一戳太频繁', 'direct', 'direct', 0);
            s.lastPokeAt = t;
            poke = true;
        }
        if (isPrivate) {
            const chance = Math.min(1, Math.max(0, Number(basePolicy.interjectChance) || 0));
            return finish({ go: true, force: true, reason: '私聊', mode: 'must' }, 'direct', 'direct', chance);
        }
        const mentioned = evt?.mentioned === true;
        const replyTo = String(evt?.replyTo ?? '').trim();
        let quotedBot = false;
        if (!isPoke && replyTo && typeof isOwnMessage === 'function') {
            try {
                quotedBot = isOwnMessage(chatId, replyTo) === true;
            }
            catch {
                quotedBot = false;
            }
        }
        const personaWake = typeof wakeWordsOf === 'function' ? wakeWordsOf(evt) : [];
        const wakeList = Array.isArray(personaWake) && personaWake.length ? personaWake : decideCfg.wakeWords;
        const wakeWord = wakeHitOf(text, wakeList);
        const atOthers = evt?.atOthers === true
            || (Array.isArray(evt?.atTargets) && evt.atTargets.length > 0);
        const wake = Boolean(wakeWord) && !(basePolicy.ignoreAtOthers && atOthers && !mentioned);
        const called = mentioned || quotedBot || wake;
        const enabledCall = (mentioned && triggers.mention !== false)
            || (quotedBot && triggers.quote !== false)
            || (wake && triggers.name !== false);
        if (!poke && called && !enabledCall) {
            const reason = mentioned && triggers.mention === false
                ? '「被 @」触发已关闭'
                : quotedBot && triggers.quote === false
                    ? '「引用」触发已关闭'
                    : '「唤醒词」触发已关闭';
            return blocked(reason, 'direct', 'direct', 0);
        }
        /* pace 临时档（V2 数值语义） + mood.chatty 乘进 interjectChance */
        const pace = typeof paceOf === 'function' ? paceOf(chatId) : undefined;
        let policy = { ...basePolicy };
        if (pace === 'quiet') {
            policy = { ...policy, interjectChance: 0, proactiveEnabled: false, engagedEnabled: false };
        }
        else if (pace === 'chatty') {
            policy = { ...policy, interjectChance: 0.4, proactiveEnabled: true, engagedEnabled: true };
        }
        let chatty = 1;
        try {
            chatty = Number(moodChatty());
        }
        catch {
            chatty = 1;
        }
        if (!Number.isFinite(chatty) || chatty <= 0)
            chatty = 1;
        chatty = Math.min(1.5, Math.max(0.4, chatty));
        const chance = Math.min(1, Math.max(0, (Number(policy.interjectChance) || 0) * chatty));
        policy = { ...policy, interjectChance: chance };
        /* 5. 场景归属 */
        const atts = Array.isArray(evt?.attachments) ? evt.attachments : [];
        const hasImage = atts.some((a) => a?.type === 'image' || String(a?.contentType ?? '').startsWith('image/'));
        const uid = String(evt?.sender?.openid ?? evt?.sender?.id ?? '');
        const mid = String(evt?.msgId ?? evt?.messageId ?? evt?.id ?? evt?.eventId ?? '');
        const atIds = Array.isArray(evt?.atTargets)
            ? evt.atTargets.map((x) => String(x?.id ?? x ?? '')).filter(Boolean)
            : (evt?.atOthers === true ? ['other'] : []);
        const scope = chatId || 'group';
        const pendingSceneIds = s.pending.map((p) => p.sceneId).filter(Boolean);
        const scene = scenes.observe(scope, {
            mid,
            uid,
            at: t,
            text,
            replyId: replyTo,
            atIds,
            called: Boolean(enabledCall || poke),
            quotedBot,
            hasImage,
            mediaOnly: !text && hasImage,
            pendingSceneIds,
            activeSceneId: undefined,
            retrySceneId: undefined,
        });
        if (scene.duplicate)
            return blocked('重复消息', scene.kind, 'interject', chance);
        const kind = scene.kind;
        const tierOf = () => (kind === 'direct' ? 'direct' : kind === 'continue' ? 'continue' : 'interject');
        const continuing = s.pending.some((p) => p.sceneId && p.sceneId === scene.sceneId);
        /* 6. 策略裁决（V2 顺序） */
        const owners = (Array.isArray(ownerIds()) ? ownerIds() : [ownerIds()]).map(String);
        const fromOwner = owners.includes(uid) || evt?.sender?.bucket === 'owner';
        const interjectTimes = [
            ...(s.interjectTimes || []),
            ...s.pending.filter((p) => p.mode === 'interject').map((p) => p.firstAt),
        ];
        const decision = decideGroupReply({
            policy,
            botSender: Boolean(isBotSender(evt)),
            addressed: Boolean(mentioned || quotedBot),
            scene,
            continuing,
            now: t,
            hour: new Date(t).getHours(),
            fromOwner,
            engagedRun: s.engagedRun || 0,
            joined: t < (s.engagedUntil || 0),
            recentCount: 0,
            rand: random,
            interjectTimes,
            botReplyTimes: s.botReplyTimes || [],
            mustTimes: s.mustTimes || [],
        });
        /* 7. 扩展钩子 hooks.groupDecide（fail-open：异常不改变原判定） */
        if (typeof groupDecide === 'function') {
            try {
                const next = groupDecide(decision, {
                    evt, policy, scene, chatId, now: t, kind, tier: tierOf(), chance,
                });
                if (next && typeof next.then === 'function') {
                    log('groupDecide 钩子返回了 Promise（同步判定链无法等待），按不改变原判定处理');
                }
                else if (next && typeof next === 'object') {
                    Object.assign(decision, next);
                }
            }
            catch (e) {
                log(`groupDecide 钩子出错（保持原判定）：${e?.message ?? e}`);
            }
        }
        /* 8. 输出 verdict */
        if (!decision.reply) {
            return finish({
                go: false,
                reason: String(decision.reason ?? ''),
                mode: 'none',
                observe: kind === 'background',
            }, kind, tierOf(), chance);
        }
        const mode = decision.mode === 'must' || decision.mode === 'engaged' ? decision.mode : 'interject';
        const tier = mode === 'must' ? 'direct' : mode === 'engaged' ? 'continue' : 'interject';
        s.pending.push({
            sceneId: scene.sceneId || '',
            mode,
            firstAt: t,
            at: t,
            uid,
            mid,
            text,
        });
        if (s.pending.length > 20)
            s.pending.shift();
        return finish({
            go: true,
            force: mode === 'must',
            reason: String(decision.reason ?? ''),
            mode,
            delayMs: 0,
            waitMs: Number(scene.waitMs) || 0,
            sceneId: scene.sceneId || '',
        }, kind, tier, chance);
    }
    return {
        check,
        /**
         * V2 `joinTopic(room)`：加入话题，3 分钟内 `joined = true`（普通群消息按 engaged 接话）。
         * 仅群聊生效：`kind` 显式传入且不是 `group` 时为空操作（默认按群聊调用）。
         * `/active` 成功后由宿主调用。
         */
        joinTopic(chatId, kind = 'group') {
            const id = String(chatId ?? '');
            if (!id)
                return;
            if (kind && kind !== 'group')
                return;
            stOf(id).engagedUntil = now() + ENGAGE_MS;
        },
        /**
         * V2 `leaveTopic(room)`：退出话题（清 `engagedUntil`、`scenes.forgetRoom(id)`，
         * 并清掉该会话的最近判定记录，场景状态不残留）。非群聊为空操作。
         * `/silent` 成功后由宿主调用。
         */
        leaveTopic(chatId, kind = 'group') {
            const id = String(chatId ?? '');
            if (!id)
                return;
            if (kind && kind !== 'group')
                return;
            stOf(id).engagedUntil = 0;
            scenes.forgetRoom(id);
            for (let i = recent.length - 1; i >= 0; i -= 1) {
                if (recent[i].chatId === id)
                    recent.splice(i, 1);
            }
        },
        /** 最近判定（决策链可视化）：新的在前，只在内存里，不落盘 */
        recent(limit = 20) {
            const n = Number(limit);
            const take = Number.isFinite(n) ? Math.min(Math.max(n, 1), 40) : 20;
            return recent.slice(-take).reverse();
        },
        /**
         * 真的发出去了才记（`onSent` 回调）——没发出去就记，冷却/配额会白白吃掉下一句。
         * 同时回填场景引擎（deliver）与 `<await-reply>` 期望标记。
         */
        noteReplied(chatId, info = {}) {
            const id = String(chatId ?? '');
            const s = stOf(id);
            const t = now();
            const oneHourAgo = t - 3_600_000;
            s.botReplyTimes = [...(s.botReplyTimes || []), t].filter((x) => x >= oneHourAgo);
            const pending = s.pending.find((p) => p.at <= t && (!info?.sceneId || p.sceneId === info.sceneId))
                || s.pending[s.pending.length - 1];
            const mode = String(info?.mode ?? pending?.mode ?? '');
            if (mode === 'must') {
                s.mustTimes = [...(s.mustTimes || []), t].filter((x) => x >= oneHourAgo);
                s.engagedRun = 0;
            }
            else if (mode === 'interject') {
                s.interjectTimes = [...(s.interjectTimes || []), t].filter((x) => x >= oneHourAgo);
                s.engagedRun = 0;
            }
            else if (mode === 'engaged') {
                s.engagedRun = (s.engagedRun || 0) + 1;
            }
            else {
                s.engagedRun = 0;
            }
            if (pending) {
                /** 这一批攒着的多条消息合成一次回复：所有 ≤ 当前时刻的 pending 一并消费 */
                s.pending = s.pending.filter((p) => p.at > t);
                const scope = id || 'group';
                const participants = pending.uid ? [pending.uid] : [];
                const text = String(info?.text ?? '');
                scenes.deliver(scope, {
                    at: t,
                    text,
                    participants,
                    sceneId: info?.sceneId || pending.sceneId,
                    sourceIds: pending.mid ? [pending.mid] : [],
                    mode,
                    expect: info?.expect ?? parseAwaitReply(text, participants),
                });
            }
        },
        /** 面板/测试用：当前状态快照 */
        snapshot() {
            const out = {};
            for (const [id, s] of state)
                out[id] = { ...s };
            return out;
        },
        /** 场景引擎透出（测试/扩展用） */
        scenes,
    };
}
