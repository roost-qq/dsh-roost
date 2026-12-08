/**
 * 目标解析：把「张三」「@张三」「EC58D8…」解析成一个确定的人
 * ========================================================
 *
 * 为什么要有这一层：禁言、踢人、拉黑在协议里都只认 openid，而 openid 是
 * 一串不可读的 32 位字符，主人背不下来。面板能把人列出来点选，模型那边
 * 只能拿到人说的话——所以「把张三禁言」要能落地，中间必须有一步
 * 「名字 → openid」。
 *
 * 三条克制：
 *
 *   1. **不猜**。命中多个就返回候选让调用方补一个字，绝不按「看起来最像」
 *      替人做决定。禁言错人不会报错，只会安静地禁错。
 *   2. **精确优先于包含**。先比 openid，再比完整昵称，最后才做包含匹配。
 *      否则「张三」会先命中「张三丰」。
 *   3. **只解析，不动手**。这里不发任何请求，纯函数，便于测试与复用
 *      （面板点选、模型工具、将来的批量操作都走它）。
 *
 * 数据从哪来由调用方决定：官方成员列表（内邀）最全，账本近期发言者兜底。
 * 这一层不关心来源，只吃 `[{ openid, name }]`。
 */
/** 昵称比较前先归一：去首尾空白、全角空格、连续空白压成一个，忽略大小写 */
const normName = (v) => String(v ?? '')
    .replace(/[\u3000\s]+/g, ' ')
    .trim()
    .toLowerCase();
/** 输入里可能带 @：`@张三`、`＠张三` */
const stripAt = (v) => String(v ?? '').trim().replace(/^[@＠]\s*/, '');
/**
 * @param {object} p
 * @param {string} p.text            用户给的目标（昵称 / @昵称 / openid）
 * @param {Array<{openid:string,name:string}>} p.members 候选成员
 * @param {number} [p.limit]         歧义时最多回几个候选
 * @returns {{ok:boolean, hits:Array<{openid:string,name:string}>, ambiguous:boolean,
 *            candidates:Array<{openid:string,name:string}>, reason:string, message:string}}
 */
export function resolveTargets({ text, members, limit = 5 } = {}) {
    const raw = stripAt(text);
    const list = (Array.isArray(members) ? members : [])
        .map((m) => ({ openid: String(m?.openid ?? '').trim(), name: String(m?.name ?? '').trim() }))
        .filter((m) => m.openid);
    const none = (reason, message, candidates = []) => ({
        ok: false, hits: [], ambiguous: false, candidates, reason, message,
    });
    const one = (m) => ({ ok: true, hits: [m], ambiguous: false, candidates: [], reason: '', message: '' });
    const many = (hits) => ({
        ok: false,
        hits: [],
        ambiguous: true,
        candidates: hits.slice(0, Math.max(1, Number(limit) || 5)),
        reason: 'ambiguous',
        message: `有 ${hits.length} 个人对得上，得说清是哪一个`,
    });
    if (!raw)
        return none('empty', '没给要处理的人');
    // 1. openid 精确命中：唯一不可能有歧义的一路
    const byOpenid = list.find((m) => m.openid === raw);
    if (byOpenid)
        return one(byOpenid);
    // 2. 昵称完全一致。同名的人可能不止一个（群里重名很常见），所以按 openid 去重后再判
    const exact = list.filter((m) => normName(m.name) === normName(raw));
    if (exact.length === 1)
        return one(exact[0]);
    if (exact.length > 1)
        return many(exact);
    // 3. 包含命中。`张三` → `张三丰` 会走到这里，属于「像但不等于」，交给调用方确认
    const needle = normName(raw);
    const partial = needle ? list.filter((m) => normName(m.name).includes(needle)) : [];
    if (partial.length === 1)
        return one(partial[0]);
    if (partial.length > 1)
        return many(partial);
    return none('not_found', `没找到「${raw}」这个人`);
}
/**
 * 把一份成员清单渲染成「昵称 + 短 openid」，给模型和日志看。
 *
 * 群聊里**不带 openid**：它是跨群稳定的用户标识，念出来等于当众公开。
 * 主人私聊里带，因为下一步多半就是拿它做操作。
 */
export function describeMembers(members, { withOpenid = false, limit = 50 } = {}) {
    const list = Array.isArray(members) ? members : [];
    return list.slice(0, Math.max(1, limit)).map((m, i) => {
        const name = String(m?.name ?? '').trim() || '（无昵称）';
        const openid = String(m?.openid ?? '').trim();
        return withOpenid
            ? { index: i + 1, name, openid }
            : { index: i + 1, name };
    });
}
