/**
 * 群管（面板半边）
 * ================
 *
 * 协议侧是 bot 的 `group.info` / `group.mute` / `group.kick` / `group.join`
 * （scope 是 `message`，装了就能用，不需要开 `host.allowManage` 总闸）。
 *
 * 这一层只做三件事，别在这里重写业务：
 *   1. **收窄参数**：面板传来的是字符串和手填的数字，脏数据不往下丢；
 *   2. **翻译结果**：协议已经给了 `reason`（need_invite / not_admin / rate_limited…），
 *      原样带出去，面板据此给不同指引——混成一句「失败」等于没报错；
 *   3. **留痕**：每次写操作落审计，并按天计数（防手滑、防被拿去刷）。
 *
 * 为什么日上限放内存：面板操作是人在点，一天几十次；重启清零的代价远小于
 * 为此再维护一个落盘文件。真需要跨重启记账时，把它并进 `quota` 那一套。
 */
/** 官方硬限，和协议侧保持一致；这里是双保险，别只靠一边 */
export const MAX_MUTE_SEC = 30 * 24 * 3600;
export const MAX_BATCH = 20;
/** 每天每种动作的上限。改这里就是改全局面板口径 */
export const DAILY_LIMITS = Object.freeze({
    mute: 50,
    kick: 10,
    join: 100,
    /** 全员禁言：一次压住全群发言，10 次足够应急，也足够防手滑 */
    banAll: 10,
    /** 撤回他人消息：不可恢复，但单条影响小，给宽一点 */
    retract: 100,
});
const REASON_TEXT = Object.freeze({
    need_invite: '踢人/成员列表要「群管内邀」白名单，去开放平台申请；禁言不需要',
    not_admin: '机器人得先是这个群的管理员（群设置 → 群机器人 → 管理员）',
    protected: '对方是群主或管理员，官方不允许动',
    protected_owner: '主人（或机器人自己）不能被这个面板禁言 / 踢出',
    rate_limited: '太频繁了，等一会儿再试',
    too_many: `一次最多 ${MAX_BATCH} 人`,
    too_long: '禁言最长 30 天',
    daily_limit: '今天这个动作的次数用完了（防手滑，明天再来）',
    /** 灰区写接口：请求通了但状态没变 */
    unsupported: '这条写入官方还没开放，请去 QQ 群设置里操作',
    /** 写请求本身报错（权限 / 网络 / 参数），和「请求通了但没生效」要分开说 */
    write_failed: '写入请求本身失败了（权限、网络或参数问题），原因见详情',
    /** 框架版本太旧，协议层还没有这个方法 */
    need_framework: '框架版本太旧，缺这条群管出口；升级框架后可用',
    no_msg_id: '这条撤回不了：账本里没有记下官方消息 ID',
    need_confirm: '这个动作影响全群，得先确认一次',
});
/** 面板文案：把 reason 摊成人话，认不出的原样返回 */
export const reasonText = (reason, fallback = '') => REASON_TEXT[reason] ?? fallback;
/** 目标 openid 归一化：去空、去重、保序；也接受单个字符串 */
export function normalizeTargets(v) {
    const src = Array.isArray(v) ? v : v ? [v] : [];
    const out = [];
    for (const x of src) {
        const s = String(x ?? '').trim();
        if (s && !out.includes(s))
            out.push(s);
    }
    return out;
}
/**
 * @param {object} p
 * @param {(m:string,p?:object)=>Promise<any>} p.rpc  外接协议调用
 * @param {(e:object)=>void} [p.audit]                审计（失败不影响操作）
 * @param {(m:string)=>void} [p.log]
 * @param {()=>number} [p.now]                        注入时钟，测试用
 * @param {()=>Array<{openid:string,name:string}>} [p.fallbackMembers]
 *   官方成员列表拿不到时的退路（通常是账本近期发言者）。不注入就只报 need_invite。
 */
export function createGroupAdmin({ rpc, audit = () => { }, log = () => { }, now = () => Date.now(), 
/** 本地保护名单（主人 / 机器人自己）；不注入就不启用，测试与协议侧不受影响 */
protectedTargets = () => [], fallbackMembers = null, } = {}) {
    if (typeof rpc !== 'function')
        throw new Error('群管需要 rpc 函数');
    /**
     * 清单 P3-1：`REASON_TEXT.protected` 以前只是一句文案，真要动主人只能等
     * 官方回错。面板本身没有理由允许这种操作，本地先挡一道。
     */
    const protectedHit = (list) => {
        const raw = typeof protectedTargets === 'function' ? protectedTargets() : protectedTargets;
        const set = new Set((Array.isArray(raw) ? raw : []).map((x) => String(x ?? '').trim()).filter(Boolean));
        return set.size ? list.find((x) => set.has(String(x))) : '';
    };
    /** `${YYYY-MM-DD}:${action}` → 次数 */
    const used = new Map();
    const day = () => new Date(now()).toISOString().slice(0, 10);
    const usedOf = (action) => used.get(`${day()}:${action}`) ?? 0;
    const bump = (action) => {
        const k = `${day()}:${action}`;
        used.set(k, (used.get(k) ?? 0) + 1);
        // 只留今天的键，别让 Map 无限长
        for (const key of used.keys())
            if (!key.startsWith(`${day()}:`))
                used.delete(key);
    };
    const fail = (reason, extra = {}) => ({ ok: false, reason, message: reasonText(reason), ...extra });
    /**
     * 框架版本比本模块旧时，协议层没有这个方法，回的是 `NOT_FOUND` +
     * 「没有这个方法：group.xxx」。翻译成 `need_framework`，别让面板把它
     * 当成「群不支持」——两者要用户做的事完全不同（一个升级框架，一个去申请内邀）。
     */
    const isMissingMethod = (e) => String(e?.code ?? '') === 'NOT_FOUND' || /没有这个方法/.test(String(e?.message ?? ''));
    /** 统一收口：把协议抛错翻译成 {ok:false, reason, message} */
    const fromError = (e, label) => {
        if (isMissingMethod(e)) {
            log(`${label}：框架缺协议方法（${String(e?.message ?? e)}）`);
            return fail('need_framework', { detail: String(e?.message ?? e) });
        }
        log(`${label}：${e?.message ?? e}`);
        return { ok: false, reason: e?.code || 'unknown', message: String(e?.message ?? e) };
    };
    /**
     * 群状态。`group.info` 是 read scope：没内邀、不是管理员都能看到
     * 公开信息与「能不能管」，所以这一屏永远有内容，不会白。
     */
    async function info(groupId) {
        const gid = String(groupId ?? '').trim();
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        try {
            const r = await rpc('group.info', { groupOpenid: gid });
            return {
                ok: true,
                ...(r ?? {}),
                used: {
                    mute: usedOf('mute'),
                    kick: usedOf('kick'),
                    join: usedOf('join'),
                    banAll: usedOf('banAll'),
                    retract: usedOf('retract'),
                },
            };
        }
        catch (e) {
            log(`群状态读不到：${e?.message ?? e}`);
            return { ok: false, reason: e?.code || 'unknown', message: String(e?.message ?? e) };
        }
    }
    /** 禁言 / 解禁。seconds=0 是解禁 */
    async function mute({ groupId, targets, seconds } = {}) {
        const gid = String(groupId ?? '').trim();
        const list = normalizeTargets(targets);
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        if (!list.length)
            return { ok: false, reason: 'bad_params', message: '先选一个要禁言的人' };
        if (list.length > MAX_BATCH)
            return fail('too_many');
        if (protectedHit(list))
            return fail('protected_owner');
        const sec = Math.max(0, Math.floor(Number(seconds) || 0));
        if (sec > MAX_MUTE_SEC)
            return fail('too_long');
        if (usedOf('mute') >= DAILY_LIMITS.mute)
            return fail('daily_limit');
        try {
            const r = await rpc('group.mute', { groupOpenid: gid, memberOpenids: list, seconds: sec });
            if (r?.ok === false) {
                audit({ op: 'group.mute', chatId: gid, note: `失败：${r.reason || 'unknown'}` });
                return fail(r.reason || 'unknown', { raw: r });
            }
            bump('mute');
            audit({ op: 'group.mute', chatId: gid, note: `${sec ? `禁言 ${sec}s` : '解禁'} · ${list.length} 人` });
            return { ok: true, seconds: sec, targets: list };
        }
        catch (e) {
            log(`禁言失败：${e?.message ?? e}`);
            return { ok: false, reason: e?.code || 'unknown', message: String(e?.message ?? e) };
        }
    }
    /** 踢人（需要群管内邀）。`addToBlacklist` 勾了才拉黑 */
    async function kick({ groupId, targets, addToBlacklist = false } = {}) {
        const gid = String(groupId ?? '').trim();
        const list = normalizeTargets(targets);
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        if (!list.length)
            return { ok: false, reason: 'bad_params', message: '先选一个要踢的人' };
        if (list.length > MAX_BATCH)
            return fail('too_many');
        if (protectedHit(list))
            return fail('protected_owner');
        if (usedOf('kick') >= DAILY_LIMITS.kick)
            return fail('daily_limit');
        try {
            const r = await rpc('group.kick', {
                groupOpenid: gid,
                memberOpenids: list,
                addToBlacklist: addToBlacklist === true,
            });
            if (r?.ok === false) {
                audit({ op: 'group.kick', chatId: gid, note: `失败：${r.reason || 'unknown'}` });
                return fail(r.reason || 'unknown', { raw: r });
            }
            bump('kick');
            audit({ op: 'group.kick', chatId: gid, note: `${list.length} 人${addToBlacklist ? '（并拉黑）' : ''}` });
            return { ok: true, targets: list };
        }
        catch (e) {
            log(`踢人失败：${e?.message ?? e}`);
            return { ok: false, reason: e?.code || 'unknown', message: String(e?.message ?? e) };
        }
    }
    /**
     * 入群申请：`action` 只有 list / approve / decline。
     * list 不计次数（只读），审批才算。
     */
    async function join({ groupId, action = 'list', memberOpenid = '', joinRequestId = '', reason = '', addToBlacklist = false } = {}) {
        const gid = String(groupId ?? '').trim();
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        const act = action === 'approve' || action === 'decline' ? action : 'list';
        if (act === 'list') {
            try {
                const r = await rpc('group.join', { groupOpenid: gid, action: 'list' });
                return { ok: true, ...(r ?? {}) };
            }
            catch (e) {
                log(`读入群申请失败：${e?.message ?? e}`);
                return { ok: false, reason: e?.code || 'unknown', message: String(e?.message ?? e) };
            }
        }
        const who = String(memberOpenid ?? '').trim();
        const rid = String(joinRequestId ?? '').trim();
        if (!who || !rid)
            return { ok: false, reason: 'bad_params', message: '要通过或拒绝，得先选中一条申请' };
        if (usedOf('join') >= DAILY_LIMITS.join)
            return fail('daily_limit');
        try {
            const r = await rpc('group.join', {
                groupOpenid: gid,
                action: act,
                memberOpenid: who,
                joinRequestId: rid,
                reason: String(reason ?? ''),
                addToBlacklist: addToBlacklist === true,
            });
            if (r?.ok === false) {
                audit({ op: 'group.join', chatId: gid, note: `${act} 失败：${r.reason || 'unknown'}` });
                return fail(r.reason || 'unknown', { raw: r });
            }
            bump('join');
            audit({ op: 'group.join', chatId: gid, peerId: who, note: act === 'approve' ? '通过入群申请' : '拒绝入群申请' });
            return { ok: true, action: act, memberOpenid: who };
        }
        catch (e) {
            log(`审批失败：${e?.message ?? e}`);
            return { ok: false, reason: e?.code || 'unknown', message: String(e?.message ?? e) };
        }
    }
    /**
     * 禁言状态：全员禁言规则 + 当前在禁名单。
     *
     * 只读，不计次数也不审计。`supported:false` 表示官方没返回 `global_rule`，
     * 面板要显示「查不到规则」，不能显示成「未开启」。
     */
    async function muteStatus(groupId) {
        const gid = String(groupId ?? '').trim();
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        try {
            const r = await rpc('group.mute_status', { groupOpenid: gid });
            if (r?.ok === false)
                return fail(r.reason || 'unknown', { raw: r });
            return {
                ok: true,
                supported: r?.supported !== false,
                globalRule: r?.globalRule ?? { mode: 'none', scheduleRules: [], recurringRules: [] },
                members: Array.isArray(r?.members) ? r.members : [],
            };
        }
        catch (e) {
            return fromError(e, '禁言状态读不到');
        }
    }
    /**
     * 成员列表。官方接口要内邀，没开时回退到账本里「最近说过话的人」。
     *
     * 回退时必须把来源标出来（`from:'ledger'`）：账本只有说过话的人，
     * 当成「全群名单」会让主人以为群里就这么几个人。
     */
    async function members({ groupId, startIndex = 0, limit = 30 } = {}) {
        const gid = String(groupId ?? '').trim();
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        try {
            const r = await rpc('group.members', {
                groupOpenid: gid,
                startIndex: Math.max(0, Math.floor(Number(startIndex) || 0)),
                limit: Math.min(30, Math.max(1, Number(limit) || 30)),
            });
            if (r?.ok === false) {
                if (r.reason === 'need_invite')
                    return withFallback(gid, r);
                return fail(r.reason || 'unknown', { raw: r });
            }
            return {
                ok: true,
                from: 'official',
                members: (Array.isArray(r?.members) ? r.members : []).map((m) => ({
                    openid: String(m?.memberOpenid ?? ''),
                    name: String(m?.username ?? ''),
                })),
                nextIndex: Number(r?.nextIndex ?? 0) || 0,
            };
        }
        catch (e) {
            const failure = fromError(e, '成员列表读不到');
            if (failure.reason === 'need_invite')
                return withFallback(gid, failure);
            return failure;
        }
    }
    /** 官方列表拿不到时的账本退路；没有退路就把原错误说清楚 */
    function withFallback(gid, raw) {
        if (typeof fallbackMembers !== 'function') {
            return { ...raw, ok: false, reason: raw.reason || 'need_invite', message: reasonText(raw.reason || 'need_invite') };
        }
        let rows = [];
        try {
            rows = fallbackMembers(gid) || [];
        }
        catch (e) {
            log(`账本成员退路失败：${e?.message ?? e}`);
            rows = [];
        }
        return {
            ok: true,
            from: 'ledger',
            members: (Array.isArray(rows) ? rows : []).map((m) => ({
                openid: String(m?.openid ?? ''),
                name: String(m?.name ?? ''),
                /** 账本才有「最近说话时间」与条数：面板要显示它，别在这里丢掉 */
                lastAt: Number(m?.lastAt) || 0,
                count: Number(m?.count) || 0,
            })),
            nextIndex: 0,
            note: '官方成员列表要「群管内邀」白名单；这里是最近在群里说过话的人，不是全部成员',
        };
    }
    /**
     * 撤回他人消息。
     *
     * 和 `qq_retract`（撤自己那几条）的分界：那条按「倒数第几条」定位，
     * 这条要**具体某条消息的官方 ID**。ID 只有账本里有，所以拿不到就直说
     * `no_msg_id`，不要给一个点了没反应的按钮。
     *
     * 官方约束：普通成员的消息限 2 分钟内，且机器人须是群管理员。
     */
    async function retract({ groupId, msgId, note = '' } = {}) {
        const gid = String(groupId ?? '').trim();
        const mid = String(msgId ?? '').trim();
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        if (!mid)
            return fail('no_msg_id');
        if (usedOf('retract') >= DAILY_LIMITS.retract)
            return fail('daily_limit');
        try {
            await rpc('msg.retract', { chatId: gid, msgId: mid, kind: 'group' });
            bump('retract');
            audit({ op: 'group.retract', chatId: gid, note: `撤回消息 ${mid}${note ? ` · ${note}` : ''}` });
            return { ok: true, msgId: mid };
        }
        catch (e) {
            return fromError(e, '撤回失败');
        }
    }
    /**
     * 全员禁言开关。
     *
     * 写入是灰区（官方文档只声明了成员禁言），所以协议层做完会回读复核，
     * 三种结果原样透出：`verified`（真生效）、`unsupported`（状态没变）、
     * `write_failed`（请求本身报错）。面板按这三种给不同文案，别合并成「成功/失败」。
     *
     * 打开要 `confirm: true`：一次误触会让全群不能发言。
     */
    async function banAll({ groupId, mode, confirm = false } = {}) {
        const gid = String(groupId ?? '').trim();
        const m = mode === 'always' || mode === 'none' ? mode : '';
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        if (!m)
            return { ok: false, reason: 'bad_params', message: 'mode 只能是 always 或 none' };
        if (m === 'always' && confirm !== true)
            return fail('need_confirm');
        if (usedOf('banAll') >= DAILY_LIMITS.banAll)
            return fail('daily_limit');
        try {
            const r = await rpc('group.ban_all', { groupOpenid: gid, mode: m });
            const before = String(r?.before ?? '');
            const after = String(r?.after ?? '');
            if (r?.ok === false) {
                audit({
                    op: 'group.ban_all',
                    chatId: gid,
                    note: `未生效（${r.reason || 'unknown'}）· 目标 ${m} · 基线 ${before || '?'} → ${after || '?'}`,
                });
                return {
                    ...fail(r.reason || 'unsupported', { raw: r }),
                    before,
                    after,
                    detail: String(r?.msg ?? ''),
                };
            }
            bump('banAll');
            /** 基线必须进审计：事后要能回答「我刚才是从哪个状态改的」 */
            audit({ op: 'group.ban_all', chatId: gid, note: `全员禁言 ${before || '?'} → ${m}` });
            return { ok: true, mode: m, before, after, verified: r?.verified !== false };
        }
        catch (e) {
            return fromError(e, '全员禁言失败');
        }
    }
    /** 群黑名单：list 只读；add / del 要审计但不计次数（可逆、影响面小） */
    async function blacklist({ groupId, action = 'list', targets = [] } = {}) {
        const gid = String(groupId ?? '').trim();
        if (!gid)
            return { ok: false, reason: 'bad_params', message: '缺群号（groupId）' };
        const act = action === 'add' || action === 'del' ? action : 'list';
        const list = normalizeTargets(targets);
        if (act !== 'list') {
            if (!list.length)
                return { ok: false, reason: 'bad_params', message: '先选一个人' };
            if (list.length > MAX_BATCH)
                return fail('too_many');
        }
        try {
            const r = await rpc('group.blacklist', {
                groupOpenid: gid,
                action: act,
                memberOpenids: act === 'list' ? undefined : list,
            });
            if (r?.ok === false)
                return fail(r.reason || 'unknown', { raw: r });
            if (act === 'list') {
                return {
                    ok: true,
                    members: (Array.isArray(r?.members) ? r.members : []).map((m) => ({
                        openid: String(m?.memberOpenid ?? ''),
                        name: String(m?.username ?? ''),
                    })),
                };
            }
            audit({ op: 'group.blacklist', chatId: gid, note: `${act === 'add' ? '加入' : '移出'}黑名单 · ${list.length} 人` });
            return { ok: true, action: act, targets: list };
        }
        catch (e) {
            return fromError(e, '群黑名单操作失败');
        }
    }
    /** 入群自动审批策略（只读）。官方没有按群查询的参数，协议层已在服务端筛过 */
    async function strategies({ groupId } = {}) {
        const gid = String(groupId ?? '').trim();
        try {
            const r = await rpc('group.strategy', gid ? { groupOpenid: gid } : {});
            if (r?.ok === false)
                return fail(r.reason || 'unknown', { raw: r });
            return {
                ok: true,
                strategies: Array.isArray(r?.strategies) ? r.strategies : [],
                total: Number(r?.total ?? 0) || 0,
            };
        }
        catch (e) {
            return fromError(e, '自动审批策略读不到');
        }
    }
    /**
     * 自动审批策略的写操作。会作用于此后的**每一条**入群申请，所以要审计，
     * 但不必像全员禁言那样强确认——它可随时改回，且不会立刻影响现有成员。
     */
    async function strategyAdmin({ action = '', strategyId = '', patch = {} } = {}) {
        const act = ['create', 'update', 'delete', 'execute', 'whitelist'].includes(action) ? action : '';
        if (!act)
            return { ok: false, reason: 'bad_params', message: 'action 不认识' };
        try {
            const r = await rpc('group.strategy_admin', { action: act, strategyId, ...patch });
            if (r?.ok === false)
                return fail(r.reason || 'unknown', { raw: r });
            const id = String(r?.strategyId ?? strategyId ?? '');
            audit({ op: 'group.strategy', chatId: '', note: `${act} ${id}${r?.async ? '（异步执行）' : ''}` });
            return { ok: true, action: act, strategyId: id, async: r?.async === true, count: r?.count };
        }
        catch (e) {
            return fromError(e, '自动审批策略写入失败');
        }
    }
    return {
        info, mute, kick, join,
        muteStatus, members, retract, banAll, blacklist, strategies, strategyAdmin,
        usedOf, dailyLimits: DAILY_LIMITS,
    };
}
