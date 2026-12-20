/**
 * 群管工具（给模型用的那一层）
 * ============================
 *
 * 和面板共用 `src/group-admin.js`（参数收窄、原因翻译、审计、日上限都一样），
 * 差别只在**谁在调**：面板是主人亲手点，这里是模型自己在群里说话时决定用。
 *
 * 五条克制：
 *   1. 只读工具（`qq_group_info` / `qq_group_members` / `qq_mute_status`）
 *      谁都能问——她得能回答「我在这个群算不算管理员」「谁被禁了」。
 *   2. `qq_mute` / `qq_join_request` / `qq_retract_other` **只有主人**能用，
 *      且都是可逆动作。
 *   3. **踢人不给模型**。不可逆、错一次就是事故，面板里有人看着才做。
 *      模型真需要踢人时，让它说一句「这个得你去面板点一下」——比给它权限安全。
 *   4. `qq_group_brief`（2.2b / C5-1）**只在主人私聊里**能查，且目标只能是群。
 *      它读的是消息账本（全量入站，含没叫她的那些话），所以「主人不在群里
 *      也知道发生了什么」——正因如此，群里的回复是所有人看得见的，
 *      群里一律不给，连「主人在群里问」也不给，避免把别群的话当众说出来。
 *   5. **openid 不在群里念**。它是跨群稳定的用户标识，念出来等于当众公开；
 *      群里只给昵称与序号，主人私聊里才带 openid。
 *
 * 为什么不在这里做「QQ 里回确认」：那套流程是给不可逆动作准备的。
 * 全员禁言属于「影响全群但可逆」，用的是工具参数里的 `confirm` 一句话确认；
 * 真正不可逆的踢人则根本不给模型。
 *
 * U64 聚合（方案 B，默认关）：
 *   · legacy（默认）：旧 8 个独立工具，逐字段/逐行为不变；
 *   · aggregate：`qq_group`（只读 4 动作）+ `qq_group_admin`（主人写 4 动作），
 *     内部走同一批 handler，返回值形状与旧工具逐字段一致；
 *     非主人调 `qq_group` 只允许 `action=info`（members/mute_status 仅主人，
 *     brief 仍走 owner + c2c 双判）；`qq_group_admin` 写动作先判 owner，
 *     `join_request` 的 `joinAction=list` 保持非主人可看。
 */
import { resolveTargets } from './member-resolve.js';
/** 主人档：其余档位直接拒，不往下走 */
const OWNER_ONLY = '只有主人能让你做这个。别人问起就说不方便。';
/** U64：非主人调 qq_group 的 members / mute_status 时的拒绝口径（对齐能力页默认只放 info） */
const READ_OWNER_ONLY = '这个得主人问：只有主人能查成员名单和禁言状态。';
/** 旧 8 名（legacy 默认注册顺序；也是聚合 + legacyAlias 时薄壳的顺序） */
export const GROUP_TOOL_LEGACY = [
    'qq_group_info', 'qq_mute', 'qq_join_request', 'qq_group_brief',
    'qq_group_members', 'qq_mute_status', 'qq_retract_other', 'qq_ban_all',
];
/** U64 聚合两名（只读 + 主人写） */
export const GROUP_TOOL_AGGREGATE = ['qq_group', 'qq_group_admin'];
/** 只读聚合动作 / 主人写聚合动作 / join_request 二级动作 */
export const GROUP_READ_ACTIONS = ['info', 'members', 'mute_status', 'brief'];
export const GROUP_ADMIN_ACTIONS = ['mute', 'retract_other', 'ban_all', 'join_request'];
export const GROUP_JOIN_ACTIONS = ['list', 'approve', 'decline'];
/** 参数里的「多人」：逗号 / 顿号 / 分号 / 空白都算分隔 */
const splitList = (v) => String(v ?? '')
    .split(/[\s,，、;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
const READ_KEYS = ['action', 'groupId', 'limit'];
const ADMIN_KEYS = [
    'action', 'joinAction', 'groupId', 'who', 'seconds', 'memberOpenids',
    'memberOpenid', 'joinRequestId', 'reason', 'index', 'why', 'mode', 'confirm',
];
const READ_KEYS_BY_ACTION = {
    info: ['action', 'groupId'],
    members: ['action', 'groupId', 'limit'],
    mute_status: ['action', 'groupId'],
    brief: ['action', 'groupId', 'limit'],
};
const ADMIN_KEYS_BY_ACTION = {
    mute: ['action', 'groupId', 'who', 'seconds', 'memberOpenids'],
    retract_other: ['action', 'groupId', 'index', 'why'],
    ban_all: ['action', 'groupId', 'mode', 'confirm'],
    join_request: ['action', 'groupId', 'joinAction', 'memberOpenid', 'joinRequestId', 'reason'],
};
const isPlainArgs = (v) => v && typeof v === 'object' && !Array.isArray(v);
/**
 * 参数校验小工具：列出「多传的键」（值为 undefined 的不算，JSON 里也不会出现）。
 * `allowed` 是该动作真正需要的键；其余一律拒绝，防模型把上一个动作的参数带过来。
 */
function extraKeys(args, allowed, globalAllowed) {
    const out = [];
    for (const k of Object.keys(args)) {
        if (args[k] === undefined)
            continue;
        if (!globalAllowed.includes(k) || !allowed.includes(k))
            out.push(k);
    }
    return out;
}
function unknownKeys(args, globalAllowed) {
    return Object.keys(args).filter((k) => args[k] !== undefined && !globalAllowed.includes(k));
}
function isValidLimit(v) {
    if (v === undefined)
        return true;
    if (typeof v === 'boolean' || v === null || v === '' || typeof v === 'object')
        return false;
    const n = Number(v);
    return Number.isFinite(n) && Number.isInteger(n) && n >= 1 && n <= 50;
}
function isNumberLike(v) {
    if (typeof v === 'boolean' || v === null || v === '' || typeof v === 'object')
        return false;
    return Number.isFinite(Number(v));
}
/** 可选字段：值为 undefined 时连键都不写（lossless JSON 要求，见 mute 的 targets 注释） */
const opt = (key, value) => (value !== undefined ? { [key]: value } : {});
/**
 * 内部 handler 表：legacy 8 工具与聚合 2 工具共用同一批实现。
 * 返回值形状保持与旧实现逐字段一致（不再写值为 undefined 的属性）。
 */
function createGroupHandlers({ groupOf, callerOf, ledgerOf = null, sessionOf = null, cfgOf = null, mode = 'legacy' }) {
    const caller = () => callerOf?.() || {};
    const admin = () => groupOf?.() || null;
    /**
     * 主人判定要两道：`bucket === 'owner'` **且**这一轮有真实发送者。
     *
     * 只看 bucket 会放行主动搭话轮——宿主给那些轮次硬塞了 `bucket:'owner'`
     * （`host.js` 里 `profile-tool` 也因此改用 `senderId`）。群管是权限动作，
     * 不能靠「概率上不会发生」。
     */
    const isOwner = () => {
        const c = caller();
        if (!String(c.senderId || '').trim())
            return false;
        return String(c.bucket || '') === 'owner';
    };
    /** 群聊里回话是所有人看得见的：默认不回 openid，只有主人私聊才带 */
    const canShowOpenid = () => {
        const c = caller();
        return isOwner() && String(c.kind || '') !== 'group';
    };
    /**
     * 目标群：只有**群聊**才拿当前会话兜底。
     * 私聊的 `chatId` 是用户的 openid，当成群号会打到完全不相干的地方，
     * 所以私聊必须显式给 `groupId`，否则一律拒。
     */
    const gidOf = (v) => {
        const explicit = String(v || '').trim();
        if (explicit)
            return explicit;
        const c = caller();
        return String(c.kind || '') === 'group' ? String(c.chatId || '').trim() : '';
    };
    /** 聚合模式下错误提示要指向真实注册的读工具名 */
    const membersHint = mode === 'aggregate' ? 'qq_group（action=members）' : 'qq_group_members';
    /**
     * @ 优先：平台在 `payload.mentions` 里直接给了被 @ 的人的 openid。
     * 拿昵称去名单里猜会碰上同名、改名、以及「不在前 30 人里」三种情况；
     * mention 是当轮消息自带的，能直取就别猜。
     */
    const mentionOpenid = (one) => {
        const mentions = caller()?.payload?.mentions;
        if (!Array.isArray(mentions) || !mentions.length)
            return '';
        const want = String(one ?? '').replace(/^[@＠]/, '').trim();
        if (!want)
            return '';
        const hit = mentions.find((m) => {
            const name = String(m?.username ?? m?.name ?? '').trim();
            const id = String(m?.member_openid ?? m?.id ?? '').trim();
            return (name && name === want) || (id && id === want);
        });
        return String(hit?.member_openid ?? hit?.id ?? '').trim();
    };
    /**
     * 目标解析的小工具：把「张三 / @张三 / EC58…」换成 openid。
     *
     * 数据先走官方成员列表（内邀）；没开就由 `group-admin` 退回账本里说过话的人。
     * 官方每页 30 人，这里最多翻 3 页（90 人）：只查第一页的话，大群里
     * 「把张三禁言」会因为人名单里没有他而答「查不到」，比多打两次接口更糟。
     * 命中多个时**不猜**，把候选交回去让模型问一句——禁错人不会报错。
     */
    const memberPool = async (gid) => {
        const adm = admin();
        const pool = [];
        let startIndex = 0;
        for (let page = 0; page < 3; page += 1) {
            const r = await adm.members({ groupId: gid, startIndex, limit: 30 });
            if (r?.ok === false)
                return { ok: false, failure: r, pool };
            const rows = (Array.isArray(r?.members) ? r.members : []).filter((m) => m?.openid);
            pool.push(...rows);
            if (r?.from === 'ledger')
                break;
            const next = Number(r?.nextIndex) || 0;
            if (!next || next <= startIndex || !rows.length)
                break;
            startIndex = next;
        }
        return { ok: true, pool };
    };
    const resolveWho = async (gid, who) => {
        const list = splitList(who);
        if (!list.length)
            return { ok: true, targets: [] };
        const { ok, failure, pool } = await memberPool(gid);
        if (!ok)
            return { ok: false, message: failure?.message || '成员名单读不到', reason: failure?.reason };
        const targets = [];
        for (const one of list) {
            /** @ 的人不问名单，直接用当轮 mention 里的 openid */
            const mentioned = mentionOpenid(one);
            if (mentioned) {
                targets.push(mentioned);
                continue;
            }
            const r = resolveTargets({ text: one, members: pool });
            if (!r.ok) {
                const names = r.candidates.map((m) => m.name).filter(Boolean);
                return {
                    ok: false,
                    ambiguous: r.ambiguous === true,
                    message: r.ambiguous
                        ? `「${one}」对得上好几个人：${names.join('、')}。说清是哪一个。`
                        : `${r.message}。${pool.length ? `这个群里查到 ${pool.length} 个人，可以先用 ${membersHint} 看一眼。` : '先查一次这个群有哪些人。'}`,
                };
            }
            targets.push(r.hits[0].openid);
        }
        return { ok: true, targets };
    };
    /** 只读：群信息 */
    const info = async ({ groupId } = {}) => {
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，查不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const r = await adm.info(gid);
        if (!r.ok)
            return { ok: false, message: r.message || '查不到这个群' };
        return {
            ok: true,
            groupId: gid,
            name: r.name || '',
            /** 2026-11-16 群信息接口新增的三个字段（以前的实现里人数还是恒 0，见框架 group.info 的修订） */
            memberCount: r.memberCount || 0,
            memo: r.memo || '',
            classText: r.classText || '',
            tags: Array.isArray(r.tags) ? r.tags : [],
            role: r.role || 'unknown',
            canManage: r.canManage === true,
            invited: r.invited === true,
            note: r.canManage ? '你是管理员，能禁言/踢人' : (r.manageReason || '你不是管理员，只能看不能管'),
        };
    };
    /** 只读：群成员名单。群里只给昵称与序号；主人私聊才带 openid */
    const members = async ({ groupId, limit } = {}) => {
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，查不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const r = await adm.members({ groupId: gid, limit: Math.min(Number(limit) || 30, 30) });
        if (!r.ok)
            return { ok: false, message: r.message || '查不到成员名单', ...opt('reason', r.reason) };
        const show = canShowOpenid();
        return {
            ok: true,
            from: r.from,
            count: r.members.length,
            members: r.members.map((m, i) => (show
                ? { index: i + 1, name: m.name || '（无昵称）', openid: m.openid }
                : { index: i + 1, name: m.name || '（无昵称）' })),
            note: r.from === 'ledger'
                ? '只有最近说过话的人，不是全部成员：官方成员列表要「群管内邀」白名单。'
                : (show ? '' : '群里不回 openid；主人在私聊里问才给。'),
        };
    };
    /** 只读：禁言状态（全员禁言规则 + 在禁名单） */
    const muteStatus = async ({ groupId } = {}) => {
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，查不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const r = await adm.muteStatus(gid);
        if (!r.ok)
            return { ok: false, message: r.message || '查不到禁言状态', ...opt('reason', r.reason) };
        const show = canShowOpenid();
        const mode = r.globalRule?.mode || 'none';
        return {
            ok: true,
            supported: r.supported,
            globalRule: {
                mode,
                text: mode === 'always' ? '全员禁言中'
                    : mode === 'schedule' ? '按定时规则禁言'
                        : '未开启全员禁言',
                scheduleRules: r.globalRule?.scheduleRules ?? [],
                recurringRules: r.globalRule?.recurringRules ?? [],
            },
            mutedCount: r.members.length,
            muted: r.members.map((m) => (show
                ? { name: m.username || '（无昵称）', openid: m.memberOpenid, expireAt: m.expireAt }
                : { name: m.username || '（无昵称）', expireAt: m.expireAt })),
            note: r.supported ? '' : '官方这次没返回全员禁言规则，只能确认在禁名单。',
        };
    };
    /**
     * 只读：C5-1 主人私聊·群聊摘要（aurabot 叫 ownerBrief）。
     *
     * 数据来源复用 `chat_look` 那一套账本，不新开文件、不新造缓冲：
     * `ledger-read.js` 的 `recent()` 是正序（老在前）的全量入站记录，
     * 群里没叫她的那些话也在里面——这正是「主人不在群里也想知道」的关键。
     *
     * 和 `chat_look` 的分工：它给逐条时间线（要翻页、要精确原文），
     * 这里给「一眼看完」的摘要（谁在说、说了几句、各自最后一句）。
     * 列会话仍交给 `chat_look what=chats`，不在这里再抄一份清单。
     *
     * 描述用正面写法：真机实测过，权限条件写进描述会让模型连主人私聊里
     * 都不敢调（chat_look 那次踩过）。能不能查一律由 execute 说明。
     */
    const brief = async ({ groupId, limit } = {}) => {
        const me = caller();
        /**
         * 两道门缺一不可：`bucket === 'owner'` 在主人所在的群里也成立，
         * 只判它的话，主人在 A 群问一句就能把 B 群的话拉进 A 群。
         * 非主人 / 群里一律给同一句中性话，不解释开关、不暴露存在性。
         */
        if (String(me.bucket || '') !== 'owner' || String(me.kind || '') !== 'c2c') {
            return { ok: false, message: '这个只能主人在私聊里查，别处不方便说。' };
        }
        const gid = String(groupId || '').trim();
        if (!gid) {
            return { ok: false, message: '要给出群 openid：先用 chat_look 的 what=chats 列一遍能看的会话。' };
        }
        /** 目标是不是群查会话映射，不靠 openid 长相猜（和 chat_look 同一口径） */
        const ent = sessionOf?.(gid);
        if (!ent)
            return { ok: false, message: '找不到这个会话，先列一遍能看的会话再挑 chatId。' };
        if (String(ent.kind ?? '') !== 'group') {
            return { ok: false, message: '只能查群聊。别人的私聊任何情况下都不查。' };
        }
        const src = ledgerOf?.();
        if (!src?.available?.())
            return { ok: false, message: '账本没开（或没找到库），暂时看不了。' };
        const cap = Math.min(Math.max(Number(cfgOf?.()?.group?.briefMaxItems) || 20, 1), 50);
        const lim = Math.min(Math.max(Number(limit) || cap, 1), 50);
        try {
            const rows = src.recent({ chatId: gid, limit: lim });
            const items = rows.map((x) => ({
                time: x.time,
                /** C-07：本号自己发的行显示「你」（对齐 chat_look），不再落成「（未知）」 */
                who: x.self ? '你' : x.who,
                text: String(x.text).slice(0, 120),
            }));
            /** 按人聚合，顺序按第一次出现排（时间线是正序的）；本号行不并入 people */
            const byWho = new Map();
            for (const x of rows) {
                if (x.self)
                    continue;
                const who = x.who;
                const text = String(x.text).slice(0, 120);
                const e = byWho.get(who) || { who, count: 0, last: '' };
                e.count += 1;
                e.last = text;
                byWho.set(who, e);
            }
            const title = String(ent.title ?? '').replace(/^QQ · /, '').trim();
            return {
                ok: true,
                groupId: gid,
                name: title || `${gid.slice(0, 8)}…`,
                count: items.length,
                from: items.length ? items[0].time : '',
                to: items.length ? items[items.length - 1].time : '',
                people: [...byWho.values()],
                items,
                audience: '只给主人',
                hint: items.length
                    ? '只是最近这些条，更早的没带进来；要逐条原文用 chat_look。'
                    : '这个群在这段账本里没有记录。',
            };
        }
        catch (e) {
            return { ok: false, message: `群聊摘要读取失败：${e.message}` };
        }
    };
    /** 主人写：禁言或解禁 */
    const mute = async ({ memberOpenids, who, seconds, groupId } = {}) => {
        if (!isOwner())
            return { ok: false, message: OWNER_ONLY };
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，做不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const byId = splitList(memberOpenids);
        const byName = splitList(who);
        let list = [...byId];
        if (byName.length) {
            const r = await resolveWho(gid, byName.join(','));
            if (!r.ok)
                return { ok: false, message: r.message, ambiguous: r.ambiguous === true };
            list = list.concat(r.targets);
        }
        list = [...new Set(list)];
        if (!list.length)
            return { ok: false, message: '没说清是谁：给昵称、@ 或 openid' };
        const r = await adm.mute({ groupId: gid, targets: list, seconds });
        if (!r.ok)
            return { ok: false, message: r.message || '没成功', ...opt('reason', r.reason) };
        const sec = Number(r.seconds) || 0;
        return {
            ok: true,
            note: sec ? `已禁言 ${r.targets.length} 人，${sec} 秒` : `已解禁 ${r.targets.length} 人`,
            seconds: sec,
            /**
             * **不能写成 `targets: canShowOpenid() ? r.targets : undefined`**。
             * 那样在群里（`canShowOpenid()` 为 false）会留下一个**键存在、值是
             * undefined** 的字段，DSH 宿主逐属性校验时直接判
             * `value is not lossless JSON`，整个工具调用失败。
             * 条件不满足时**连键都不写**。
             */
            ...(canShowOpenid() ? { targets: r.targets } : {}),
        };
    };
    /** 主人写：撤回他人消息 */
    const retractOther = async ({ index, groupId, why } = {}) => {
        if (!isOwner())
            return { ok: false, message: OWNER_ONLY };
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，做不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const src = ledgerOf?.();
        if (!src?.available?.())
            return { ok: false, message: '账本没开（或没找到库），定位不到那条消息' };
        const idx = Math.min(Math.max(Number(index) || 1, 1), 10);
        let rows = [];
        try {
            rows = src.recent({ chatId: gid, limit: 20 }) || [];
        }
        catch (e) {
            return { ok: false, message: `读账本失败：${e?.message ?? e}` };
        }
        /** 只撤别人的：`self` 是她自己发的，走 qq_retract 那条路 */
        const usable = rows.filter((r) => !r.self && r.msgId);
        if (!usable.length) {
            return {
                ok: false,
                message: rows.length
                    ? '账本里这些消息没有官方消息 ID（老库没记），撤不了。'
                    : '这个群最近没有可撤的消息。',
            };
        }
        const target = usable[usable.length - idx];
        if (!target)
            return { ok: false, message: `最近只有 ${usable.length} 条别人的消息，没有第 ${idx} 条。` };
        /**
         * 官方只允许撤「两分钟内」的消息。先在本地拦一次：
         * 超时的话再打接口也只会回错误码，白烧一次调用，还让模型以为可以重试。
         * `at` 是毫秒；为 0 表示账本没记时间，这时不拦，交给官方判。
         */
        const at = Number(target.at) || 0;
        const ageSec = at ? Math.round((Date.now() - at) / 1000) : 0;
        if (at && ageSec > 120) {
            return {
                ok: false,
                message: `这条是 ${ageSec} 秒前发的，超过官方的两分钟上限，撤不了。`,
                tooLate: true,
            };
        }
        const r = await adm.retract({ groupId: gid, msgId: target.msgId, note: String(why ?? '').trim() });
        if (!r.ok)
            return { ok: false, message: r.message || '撤回失败', ...opt('reason', r.reason) };
        return {
            ok: true,
            note: `撤回了 ${target.who} 的一条消息（${target.time}）`,
            who: target.who,
            text: String(target.text ?? '').slice(0, 60),
        };
    };
    /** 主人写：全员禁言开关 */
    const banAll = async ({ mode, confirm, groupId } = {}) => {
        if (!isOwner())
            return { ok: false, message: OWNER_ONLY };
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，做不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const r = await adm.banAll({ groupId: gid, mode, confirm: confirm === true });
        if (!r.ok) {
            const why = r.reason === 'unsupported'
                ? '请求被接受但状态没变：官方没开放全员禁言写入，得你在 QQ 群设置里操作。'
                : r.reason === 'need_confirm'
                    ? '要开启全员禁言，得先确认一次（confirm: true）。'
                    : (r.detail || r.message || '没成功');
            return {
                ok: false,
                message: why,
                ...opt('reason', r.reason),
                ...opt('before', r.before),
                ...opt('after', r.after),
            };
        }
        return {
            ok: true,
            note: r.mode === 'always' ? '已打开全员禁言' : '已关闭全员禁言',
            mode: r.mode,
            ...opt('before', r.before),
            verified: r.verified === true,
        };
    };
    /** 入群申请：list 任何人可看；approve/decline 仅主人 */
    const join = async ({ joinAction = 'list', memberOpenid = '', joinRequestId = '', reason = '', groupId } = {}) => {
        const act = joinAction === 'approve' || joinAction === 'decline' ? joinAction : 'list';
        if (act !== 'list' && !isOwner())
            return { ok: false, message: OWNER_ONLY };
        const adm = admin();
        if (!adm)
            return { ok: false, message: '还没连上 Roost 框架，做不了' };
        const gid = gidOf(groupId);
        if (!gid)
            return { ok: false, message: '不知道是哪个群：这个会话不是群聊，也没给 groupId' };
        const r = await adm.join({ groupId: gid, action: act, memberOpenid, joinRequestId, reason });
        if (!r.ok)
            return { ok: false, message: r.message || '没成功', ...opt('reason', r.reason) };
        if (act === 'list') {
            const list = Array.isArray(r.requests) ? r.requests : Array.isArray(r.items) ? r.items : [];
            return { ok: true, count: list.length, requests: list.slice(0, 20) };
        }
        return { ok: true, note: act === 'approve' ? '已通过' : '已拒绝' };
    };
    return {
        isOwner,
        actions: { info, members, muteStatus, brief, mute, retractOther, banAll, join },
    };
}
export function buildGroupToolDefs({ groupOf, callerOf, ledgerOf = null, sessionOf = null, cfgOf = null }) {
    const { actions } = createGroupHandlers({ groupOf, callerOf, ledgerOf, sessionOf, cfgOf, mode: 'legacy' });
    const info = {
        name: 'qq_group_info',
        description: '查当前这个群的情况：群名、群人数、群简介、分类和标签，你在群里的角色（群主/管理员/普通成员）、'
            + '能不能管理（禁言/踢人需要你是管理员）、有没有开通「群管内邀」。'
            + '被问到「这个群是干嘛的」「群里有多少人」「你能不能管这个群」时用它，不要凭感觉答。',
        parameters: {
            groupId: { type: 'string', description: '群 openid；不填就是当前会话所在的群' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ groupId } = {}) {
            return actions.info({ groupId });
        },
    };
    const mute = {
        name: 'qq_mute',
        description: '禁言或解禁群里的人（需要你是群管理员）。'
            + '`seconds` 是时长秒数，0 表示解禁；单个最多 30 天。'
            + '**只在主人明确要求时用**，别自己决定去禁言谁。'
            + '`who` 可以填昵称、@某人，或者 openid；拿不准就先调 qq_group_members 看名单，别猜。',
        parameters: {
            who: { type: 'string', description: '要处理的昵称 / @某人 / openid，多个用逗号分开（一次最多 20 人）' },
            seconds: { type: 'number', required: true, description: '禁言多少秒；0 = 解禁；上限 2592000（30 天）' },
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
            memberOpenids: { type: 'string', description: '（旧参数）直接给 openid，多个用逗号分开' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ memberOpenids, who, seconds, groupId } = {}) {
            return actions.mute({ memberOpenids, who, seconds, groupId });
        },
    };
    /** 群成员名单。群里只给昵称与序号；主人私聊才带 openid */
    const membersTool = {
        name: 'qq_group_members',
        description: '列出群里的人（昵称、序号、最近说过话的时间）。'
            + '被问到「群里都有谁」「张三的 openid 是什么」，或者要禁言 / 踢人前先确认是谁时用它。'
            + '官方成员列表需要「群管内邀」白名单；没开时只能列出最近说过话的人，会明确说明。',
        parameters: {
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
            limit: { type: 'number', description: '最多列几个，默认 30' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ groupId, limit } = {}) {
            return actions.members({ groupId, limit });
        },
    };
    /** 禁言状态：全员禁言规则 + 在禁名单 */
    const muteStatusTool = {
        name: 'qq_mute_status',
        description: '查这个群的禁言状态：是不是全员禁言（含定时规则）、当前谁被禁言、各自什么时候解禁。'
            + '被问到「怎么没人说话」「是不是被禁言了」「谁被我禁了」时用它。',
        parameters: {
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ groupId } = {}) {
            return actions.muteStatus({ groupId });
        },
    };
    /** 撤回他人消息 */
    const retractOther = {
        name: 'qq_retract_other',
        description: '撤回**别人**刚发的一条消息（你是群管理员才做得到）。'
            + '官方限 2 分钟内、且不能撤群主与管理员的消息。'
            + '`index` 是「最近第几条别人的消息」，1 = 最近一条（默认）。'
            + '撤不掉时原样说明原因，别反复重试。',
        parameters: {
            index: { type: 'number', description: '最近第几条别人的消息，默认 1' },
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
            why: { type: 'string', description: '为什么撤，一句话（只记日志，不会发出去）' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ index, groupId, why } = {}) {
            return actions.retractOther({ index, groupId, why });
        },
    };
    /** 全员禁言开关 */
    const banAll = {
        name: 'qq_ban_all',
        description: '打开或关闭全员禁言（需要你是群管理员）。打开会让全群暂时不能发言。'
            + '只在主人明确说要「全体禁言」「先让大家安静一下」时用，且必须带 `confirm: true`。'
            + '官方可能没开放这条写入：那种情况下会如实说「请求没生效，得去 QQ 群设置里操作」，不要反复重试。',
        parameters: {
            mode: { type: 'string', enum: ['always', 'none'], required: true, description: 'always 开启 / none 关闭' },
            confirm: { type: 'boolean', description: '开启时必须为 true：这是你知道它会影响全群的确认' },
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ mode, confirm, groupId } = {}) {
            return actions.banAll({ mode, confirm, groupId });
        },
    };
    const join = {
        name: 'qq_join_request',
        description: '看 / 审批入群申请（需要你是群管理员）。'
            + 'action=list 列出现有申请（含 memberOpenid 和 joinRequestId，审批时要用这两个）；'
            + 'action=approve 通过；action=decline 拒绝（可带理由）。'
            + '**只有主人能让你审批**；列出来给主人看是可以的。',
        parameters: {
            action: { type: 'string', enum: ['list', 'approve', 'decline'], description: '默认 list' },
            memberOpenid: { type: 'string', description: 'approve/decline 时必填' },
            joinRequestId: { type: 'string', description: 'approve/decline 时必填，list 里能看到' },
            reason: { type: 'string', description: '拒绝理由（可空）' },
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ action = 'list', memberOpenid = '', joinRequestId = '', reason = '', groupId } = {}) {
            const act = action === 'approve' || action === 'decline' ? action : 'list';
            return actions.join({ joinAction: act, memberOpenid, joinRequestId, reason, groupId });
        },
    };
    const brief = {
        name: 'qq_group_brief',
        description: '某个群最近聊了什么：时间段、谁在说话、各自说了哪几句，一眼能看完的摘要。'
            + '主人在私聊里问「XX 群刚才聊啥了」「我不在的时候群里说了什么」时先调它，别凭印象说不知道。'
            + '群 openid 不知道就先用 chat_look 的 what=chats 列一遍。'
            + '想要逐条原文 / 翻更早的用 chat_look；这个只读账本，不会发消息也不会记任何东西。',
        parameters: {
            groupId: { type: 'string', required: true, description: '群 openid，也就是会话清单里的 chatId' },
            limit: { type: 'number', description: '最多看最近几条，默认跟随设置、上限 50' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute({ groupId, limit } = {}) {
            return actions.brief({ groupId, limit });
        },
    };
    return [info, mute, join, brief, membersTool, muteStatusTool, retractOther, banAll];
}
/**
 * U64 聚合工具（方案 B）：`qq_group` 只读 4 动作 + `qq_group_admin` 主人写 4 动作。
 *
 * 权限与旧 8 工具一致但集中到两个入口：
 *   · `qq_group` 内部档位闸：非 owner 只允许 `action=info`；`members` / `mute_status`
 *     仅 owner（拒绝用「这个得主人问」口径）；`brief` 仍由 handler 做 owner + c2c 双判；
 *   · `qq_group_admin`：除 `join_request` 的 `joinAction=list`（保持现状非主人可看）外，
 *     所有动作先 `isOwner()`，再校验参数；
 *   · 缺/未知 action、缺参、不适用参数一律在调后端前返回 `{ok:false, message}`。
 */
export function buildGroupAggregateToolDefs({ groupOf, callerOf, ledgerOf = null, sessionOf = null, cfgOf = null }) {
    const { isOwner, actions } = createGroupHandlers({
        groupOf, callerOf, ledgerOf, sessionOf, cfgOf, mode: 'aggregate',
    });
    const readDef = {
        name: 'qq_group',
        description: '群管只读，按 action：info 查当前群（群名/人数/简介/你的角色与能否管理）；'
            + 'members 列成员（群里只给昵称与序号，主人私聊才带 openid；limit 1..50）；'
            + 'mute_status 查全员禁言规则与在禁名单；'
            + 'brief 主人在私聊里查某群最近聊了什么（只读账本，groupId 必填，limit 1..50）。'
            + 'members/mute_status 仅主人，非主人只能 info；brief 仅主人私聊。只传该动作需要的参数。',
        parameters: {
            action: {
                type: 'string',
                enum: [...GROUP_READ_ACTIONS],
                required: true,
                description: '要做的只读动作：info / members / mute_status / brief',
            },
            groupId: { type: 'string', description: '群 openid；不填就是当前群（brief 必填）' },
            limit: { type: 'number', description: 'members / brief 最多几条，1..50' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute(args = {}) {
            if (!isPlainArgs(args))
                return { ok: false, message: '参数要是对象：至少给 action（info/members/mute_status/brief）' };
            const rawAction = args.action;
            if (typeof rawAction !== 'string' || !rawAction.trim()) {
                return { ok: false, message: '缺少 action：可选 info、members、mute_status、brief' };
            }
            const action = rawAction.trim();
            if (!GROUP_READ_ACTIONS.includes(action)) {
                return { ok: false, message: `未知 action：${action}（可选 info、members、mute_status、brief）` };
            }
            const unk = unknownKeys(args, READ_KEYS);
            if (unk.length)
                return { ok: false, message: `qq_group 不认识参数：${unk.join('、')}` };
            const extra = extraKeys(args, READ_KEYS_BY_ACTION[action] || [], READ_KEYS);
            if (extra.length)
                return { ok: false, message: `action=${action} 不需要参数：${extra.join('、')}` };
            if ((action === 'members' || action === 'brief') && !isValidLimit(args.limit)) {
                return { ok: false, message: `${action} 的 limit 要是 1..50 的整数` };
            }
            if (action === 'brief')
                return actions.brief({ groupId: args.groupId, limit: args.limit });
            if (action !== 'info' && !isOwner())
                return { ok: false, message: READ_OWNER_ONLY };
            if (action === 'members')
                return actions.members({ groupId: args.groupId, limit: args.limit });
            if (action === 'mute_status')
                return actions.muteStatus({ groupId: args.groupId });
            return actions.info({ groupId: args.groupId });
        },
    };
    const adminDef = {
        name: 'qq_group_admin',
        description: '群管写操作（除 join_request 的 joinAction=list 外仅主人）。按 action：'
            + 'mute 禁言/解禁（seconds 必填，0=解禁，最多 30 天；who 可填昵称/@/openid，拿不准先用 qq_group 的 members 看名单；memberOpenids 为旧参数）；'
            + 'retract_other 撤回别人 2 分钟内的消息（index=最近第几条别人的消息，默认 1；why 只记日志）；'
            + 'ban_all 全员禁言（mode=always/none 必填，开启须 confirm:true；官方未开放写入时如实说明）；'
            + 'join_request 入群申请（joinAction=list/approve/decline，默认 list；approve/decline 须 memberOpenid 与 joinRequestId 且仅主人）。'
            + '只传该动作需要的参数；撤不掉别重试。',
        parameters: {
            action: {
                type: 'string',
                enum: [...GROUP_ADMIN_ACTIONS],
                required: true,
                description: '要做的写动作：mute / retract_other / ban_all / join_request',
            },
            joinAction: {
                type: 'string',
                enum: [...GROUP_JOIN_ACTIONS],
                description: 'join_request 的二级动作：list / approve / decline，默认 list',
            },
            groupId: { type: 'string', description: '群 openid；不填就是当前群' },
            who: { type: 'string', description: 'mute：要处理的昵称 / @某人 / openid，多个用逗号分开' },
            seconds: { type: 'number', description: 'mute 必填：禁言秒数，0 = 解禁，上限 2592000（30 天）' },
            memberOpenids: { type: 'string', description: 'mute（旧参数）：直接给 openid，多个用逗号分开' },
            memberOpenid: { type: 'string', description: 'join_request 的 approve/decline 必填' },
            joinRequestId: { type: 'string', description: 'join_request 的 approve/decline 必填，list 里能看到' },
            reason: { type: 'string', description: 'join_request 的拒绝理由（可空）' },
            index: { type: 'number', description: 'retract_other：最近第几条别人的消息，默认 1' },
            why: { type: 'string', description: 'retract_other：为什么撤，一句话（只记日志）' },
            mode: { type: 'string', enum: ['always', 'none'], description: 'ban_all 必填：always 开启 / none 关闭' },
            confirm: { type: 'boolean', description: 'ban_all 开启时必须为 true：影响全群的确认' },
        },
        output: {
            schema: { type: 'object', additionalProperties: true },
            render: (_a, v) => [{ type: 'text', text: JSON.stringify(v ?? null) }],
        },
        async execute(args = {}) {
            if (!isPlainArgs(args))
                return { ok: false, message: '参数要是对象：至少给 action（mute/retract_other/ban_all/join_request）' };
            const rawAction = args.action;
            if (typeof rawAction !== 'string' || !rawAction.trim()) {
                return { ok: false, message: '缺少 action：可选 mute、retract_other、ban_all、join_request' };
            }
            const action = rawAction.trim();
            if (!GROUP_ADMIN_ACTIONS.includes(action)) {
                return { ok: false, message: `未知 action：${action}（可选 mute、retract_other、ban_all、join_request）` };
            }
            const unk = unknownKeys(args, ADMIN_KEYS);
            if (unk.length)
                return { ok: false, message: `qq_group_admin 不认识参数：${unk.join('、')}` };
            let joinAction = 'list';
            if (action === 'join_request') {
                const rawJa = args.joinAction;
                if (rawJa !== undefined && rawJa !== null && rawJa !== '') {
                    if (typeof rawJa !== 'string' || !GROUP_JOIN_ACTIONS.includes(rawJa.trim())) {
                        return { ok: false, message: 'joinAction 只能是 list、approve 或 decline' };
                    }
                    joinAction = rawJa.trim();
                }
            }
            /** 写动作先判主人（join_request 的 list 保持非主人可用） */
            const ownerFree = action === 'join_request' && joinAction === 'list';
            if (!ownerFree && !isOwner())
                return { ok: false, message: OWNER_ONLY };
            const extra = extraKeys(args, ADMIN_KEYS_BY_ACTION[action] || [], ADMIN_KEYS);
            if (extra.length)
                return { ok: false, message: `action=${action} 不需要参数：${extra.join('、')}` };
            if (action === 'mute') {
                if (args.seconds === undefined || args.seconds === null) {
                    return { ok: false, message: 'mute 缺少 seconds（禁言秒数，0 表示解禁）' };
                }
                if (!isNumberLike(args.seconds)) {
                    return { ok: false, message: 'mute 的 seconds 要是数字（0 表示解禁）' };
                }
                return actions.mute({
                    memberOpenids: args.memberOpenids,
                    who: args.who,
                    seconds: args.seconds,
                    groupId: args.groupId,
                });
            }
            if (action === 'retract_other') {
                if (args.index !== undefined && !isNumberLike(args.index)) {
                    return { ok: false, message: 'retract_other 的 index 要是数字（默认 1）' };
                }
                return actions.retractOther({ index: args.index, groupId: args.groupId, why: args.why });
            }
            if (action === 'ban_all') {
                if (args.mode === undefined || args.mode === null || args.mode === '') {
                    return { ok: false, message: 'ban_all 缺少 mode（always 开启 / none 关闭）' };
                }
                if (args.mode !== 'always' && args.mode !== 'none') {
                    return { ok: false, message: 'ban_all 的 mode 只能是 always 或 none' };
                }
                if (args.confirm !== undefined && typeof args.confirm !== 'boolean') {
                    return { ok: false, message: 'ban_all 的 confirm 要是布尔值（true/false）' };
                }
                return actions.banAll({ mode: args.mode, confirm: args.confirm, groupId: args.groupId });
            }
            if (action === 'join_request') {
                if (joinAction === 'list') {
                    const extraList = extraKeys(args, ['action', 'groupId', 'joinAction'], ADMIN_KEYS);
                    if (extraList.length) {
                        return { ok: false, message: `action=join_request 的 list 不需要参数：${extraList.join('、')}` };
                    }
                    return actions.join({ joinAction: 'list', groupId: args.groupId });
                }
                const mo = typeof args.memberOpenid === 'string' ? args.memberOpenid.trim() : '';
                const jr = typeof args.joinRequestId === 'string' ? args.joinRequestId.trim() : '';
                if (!mo || !jr) {
                    return { ok: false, message: `join_request 的 ${joinAction} 需要 memberOpenid 和 joinRequestId` };
                }
                return actions.join({
                    joinAction,
                    memberOpenid: args.memberOpenid,
                    joinRequestId: args.joinRequestId,
                    reason: args.reason === undefined ? '' : args.reason,
                    groupId: args.groupId,
                });
            }
            return { ok: false, message: `未知 action：${action}` };
        },
    };
    return [readDef, adminDef];
}
