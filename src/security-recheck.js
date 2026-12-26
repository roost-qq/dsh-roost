/**
 * U62 确认票据复核（纯逻辑，无 I/O）。
 *
 * 为什么独立成模块：
 *   · `confirmGate.consume` / `profileConfirm` 结算前要按同一套顺序复核
 *     「票据 → 指纹 → 当前配置 → 开关 → 主人 → 机器人实例」；
 *   · 纯函数便于单测各种失败码，不依赖磁盘/网络/当前时间（now 可注入）。
 *
 * 失败一律返回 `{ ok: false, code, message }`，调用方 fail-closed 并写审计
 * `approval.deny`。不把配置内容或密钥拼进 message（只报错误码与固定中文）。
 */
export const RECHECK_MESSAGES = {
    E_CONFIRM_OFF: '对应的确认开关已关闭，旧的确认不再放行，请重新发起。',
    E_APPROVAL_OFF: '敏感操作批准开关已关闭，旧的批准不再放行，请重新发起。',
    E_OWNER_CHANGED: '主人身份在执行前发生了变化，旧的确认已失效，请重新发起。',
    E_OWNER_MISSING: '当前没有可用的主人私聊地址，确认无法生效，请重新发起。',
    E_EXPIRED: '确认已过期，请重新发起。',
    E_FINGERPRINT: '这条确认不是给当前命令的（指纹不一致），已作废，请重新发起。',
    E_SETTLED: '确认票据不存在或已结算，请重新发起。',
    E_BOT_MISMATCH: '这条确认属于另一只机器人实例，不能跨实例使用，请重新发起。',
    E_CONFIG_UNREADABLE: '安全配置读不出来，已按失败关闭拒绝，请检查配置文件后重新发起。',
};
function fail(code) {
    return { ok: false, code, message: RECHECK_MESSAGES[code] };
}
/** 按票据类型核对各自确认开关：admin-file 只看 adminFileConfirm，其余看 dangerousConfirm */
function confirmSwitchAllowed(nowCfg, kind) {
    if (kind === 'adminFile')
        return nowCfg.security?.adminFileConfirm?.enabled === true;
    return nowCfg.security?.dangerousConfirm !== false;
}
/** 当前配置快照是否可读（null/undefined/Error/非对象一律按不可读处理） */
function cfgReadable(cfg) {
    if (cfg instanceof Error)
        return false;
    if (!cfg || typeof cfg !== 'object')
        return false;
    return !Array.isArray(cfg);
}
/**
 * 校验顺序（固定，测试 T62-13 钉死）：
 *   1. 票据存在 / TTL
 *   2. key / fingerprint
 *   3. 配置可读
 *   4. 安全开关：adminFile 票据核对 `adminFileConfirm.enabled === true`；
 *      其余票据核对 `security.dangerousConfirm !== false`（approval 另看 approval.enabled）
 *   5. 当前 owner 非空且等于 ask 时 owner
 *   6. botId 一致
 */
export function recheckConfirm(input = {}) {
    const { ask, approvedNow, nowCfg, key, fingerprint, kind = 'danger', now = Date.now(), ttlMs = 5 * 60_000, requireOwner = true, requireBot = true, } = input;
    /** 1. 票据存在 / TTL */
    if (approvedNow === false || approvedNow === null)
        return fail('E_SETTLED');
    const ticket = ask && typeof ask === 'object'
        ? ask
        : (approvedNow && typeof approvedNow === 'object' ? approvedNow : null);
    if (!ticket)
        return fail('E_SETTLED');
    const at = Number(ticket.at);
    if (Number.isFinite(at) && now - at > ttlMs)
        return fail('E_EXPIRED');
    /** 2. key / fingerprint / 类型 / 来源会话（绑定命令目标与来源，不同群/类型不能串） */
    const ticketKey = String(ticket.key ?? '');
    const wantKey = String(key ?? '');
    if (!ticketKey || ticketKey !== wantKey)
        return fail('E_FINGERPRINT');
    const ticketFp = String(ticket.fp ?? ticket.fingerprint ?? '');
    const wantFp = String(fingerprint ?? input.fp ?? '');
    if (ticketFp && wantFp) {
        if (ticketFp !== wantFp)
            return fail('E_FINGERPRINT');
    }
    /** 票据类型与来源会话绑定（老票据/老夹具缺字段时不额外拦，保持兼容） */
    const ticketKind = String(ticket.kind ?? '').trim();
    if (ticketKind && ticketKind !== String(kind))
        return fail('E_FINGERPRINT');
    const ticketSrc = String(ticket.sourceChatId ?? '').trim();
    const wantSrc = String(input.sourceChatId ?? '').trim();
    if (ticketSrc && wantSrc) {
        if (ticketSrc !== wantSrc)
            return fail('E_FINGERPRINT');
    }
    /** 3. 配置可读（读盘失败/损坏必须是这个码，不能回落默认配置放行） */
    if (!cfgReadable(nowCfg))
        return fail('E_CONFIG_UNREADABLE');
    /** 4. 安全开关（按票据类型核对各自开关，互不误伤；缺省 dangerousConfirm=开、adminFile=关） */
    if (!confirmSwitchAllowed(nowCfg, kind))
        return fail('E_CONFIRM_OFF');
    if (kind === 'approval' && nowCfg.security?.approval?.enabled === false)
        return fail('E_APPROVAL_OFF');
    /** 5. 当前 owner 非空且等于 ask 时 owner */
    const ownerNow = String(input.ownerNow ?? input.owner ?? '').trim();
    const ownerAtAsk = String(ticket.ownerAtAsk ?? ticket.owner ?? '').trim();
    if (requireOwner) {
        if (!ownerNow || !ownerAtAsk)
            return fail('E_OWNER_MISSING');
        if (ownerNow !== ownerAtAsk)
            return fail('E_OWNER_CHANGED');
    }
    /** 6. botId 一致（per-bot 作用域：票据不跨机器人复用） */
    const botNow = String(input.botId ?? input.botIdNow ?? '').trim();
    const botAtAsk = String(ticket.botId ?? ticket.botIdAtAsk ?? '').trim();
    if (requireBot && botNow !== botAtAsk)
        return fail('E_BOT_MISMATCH');
    const snapshot = {
        botId: botNow,
        dangerousConfirm: nowCfg.security?.dangerousConfirm !== false,
        approvalEnabled: nowCfg.security?.approval?.enabled !== false,
        revision: String(input.revision ?? ''),
        owner: ownerNow,
    };
    return { ok: true, snapshot };
}
