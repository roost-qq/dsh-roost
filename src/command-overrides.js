/**
 * 聊天指令覆盖（U56）
 * ==================
 *
 * 宿主内置指令（`chat-commands.ts`）与扩展 `ui.commands` 的**纯逻辑**覆盖层：
 * 别名、禁用触发名、冷却秒数、0–5 权限刻度。**零 IO**，配置读写由
 * `config.ts` 注入、运行时判定由 `host.ts` / `chat-commands.ts` 接线。
 *
 * 几条不可动摇的口径：
 *   · 组合键只认 `host:<命令名>` 与 `ext:<扩展 id>:<命令名>`（见 `OVERRIDE_KEY_RE`），
 *     来源不同同名命令互不覆盖；`__proto__` / `constructor` / `prototype` 一律拒。
 *   · 自定义别名与声明别名合并时**声明在前**，总数 ≤ 4（框架 `ext-bridge.js`
 *     对别名 `.slice(0, 4)`，超出的自定义会被静默截掉，保存前必须挡住）。
 *   · 0–5 刻度：5 主人 / 4 管理员 / 3 群管 / 2 助手 / 1 普通成员 / 0 未知·永不满足。
 *     映射到本框架 bucket（`permissions.ts` `BUCKETS` / `bucketOfLevel`）；
 *     权限只能**收紧**，声明门仍由框架先判。
 *   · 冷却按「命令 + 会话 + 用户」：`cooldownKeyOf()` 拼内存键，缺会话或用户
 *     时不冷却（无法隔离）；重启清零，不落盘。
 *   · 框架内核 17 条命令名是保留名（`RESERVED_COMMAND_NAMES`），不得被别名占用。
 */
/** 各字段的硬上限（与子方案 §4.1 对齐，保存前校验与归一化共用） */
export const COMMAND_LIMITS = Object.freeze({
    /** 单份配置最多保存多少条覆盖 */
    maxOverrides: 256,
    /** 单条命令的别名总数（声明 + 自定义） */
    maxAliases: 4,
    /** 单条命令的自定义别名上限（独立校验用；实际还受声明别名占用约束） */
    maxCustomAliases: 4,
    /** 单条命令可禁用的触发名上限 */
    maxDisabledNames: 16,
    /** 冷却秒数上限（24 小时） */
    maxCooldownSec: 86400,
    /** 权限刻度上限（5 = 主人） */
    maxAuthorities: 5,
    /** 单个别名 / 触发名最大长度 */
    maxNameLen: 16,
});
/**
 * 框架内核命令（`douluo/bot/src/main.js`）的 17 个保留名。
 * 宿主看不到框架插件命令清单，这 17 个是唯一能静态列出的「不可占用」名字。
 */
export const RESERVED_COMMAND_NAMES = Object.freeze([
    'help', 'menu', 'ping', '绑定群号', '绑定成员', '绑定qq', 'qq验证码',
    'whoami', 'claim', 'status', 'stats', 'admin', 'plugins', 'enable',
    'disable', '群插件', 'reload',
]);
const RESERVED_LOWER = new Set(RESERVED_COMMAND_NAMES.map((n) => n.toLowerCase()));
/** 会被当成对象键的入参必须挡掉的三个名字（原型污染） */
export const BAD_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);
const BAD_KEY_SET = new Set(BAD_KEYS);
/**
 * 组合键形状：`host:<命令名>` 或 `ext:<扩展 id>:<命令名>`。
 * 命令名与 `ext-ui` / 框架 `CMD_NAME_RE` 同口径：小写字母开头、字母数字 `_ -`、最多 16。
 * 扩展 id 与 `ext-registry` 的 `EXT_ID_RE` 同口径：小写字母开头、字母数字 `-`、2–32。
 */
export const OVERRIDE_KEY_RE = /^(?:host:[a-z][a-z0-9_-]{0,15}|ext:[a-z][a-z0-9-]{1,31}:[a-z][a-z0-9_-]{0,15})$/;
/** 触发名 / 别名：Unicode 字母、数字、下划线、连字符，1–16；不含空格与斜杠前缀 */
export const NAME_RE = /^[\p{L}\p{N}_-]{1,16}$/u;
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** 原型污染三键（大小写敏感，与 `ext-config-hooks.ts` 同口径） */
export function isBadKey(k) {
    return BAD_KEY_SET.has(String(k ?? ''));
}
/** 归一单个名字：trim + lowercase；非法或命中原型键返回空串 */
export function normalizeName(raw) {
    const s = String(raw ?? '').trim().toLowerCase();
    if (!s || isBadKey(s) || !NAME_RE.test(s))
        return '';
    return s;
}
/** 是否框架内核保留名（忽略大小写） */
export function isReservedName(name) {
    const s = String(name ?? '').trim().toLowerCase();
    return !!s && RESERVED_LOWER.has(s);
}
/** 是否为合法的覆盖组合键 */
export function isValidOverrideKey(key) {
    const s = String(key ?? '');
    if (!s || isBadKey(s))
        return false;
    return OVERRIDE_KEY_RE.test(s);
}
/**
 * 解析组合键。
 * @returns {{key:string, source:'host'|'ext', ownerId:string, name:string}|null}
 */
export function parseOverrideKey(key) {
    const k = String(key ?? '');
    if (!isValidOverrideKey(k))
        return null;
    if (k.startsWith('host:')) {
        return { key: k, source: 'host', ownerId: '', name: k.slice('host:'.length) };
    }
    const parts = k.split(':');
    if (parts.length !== 3 || parts[0] !== 'ext')
        return null;
    return { key: k, source: 'ext', ownerId: parts[1], name: parts[2] };
}
/** 合成组合键（不校验，调用方自己已校验过分组字段时有意义） */
export function overrideKeyOf(source, ownerId, name) {
    if (source === 'host')
        return `host:${String(name ?? '')}`;
    if (source === 'ext')
        return `ext:${String(ownerId ?? '')}:${String(name ?? '')}`;
    return '';
}
/**
 * 归一单条覆盖对象。非对象或含原型键返回 `null`（调用方丢弃该条）。
 *
 * 字段规则见子方案 §4.1：
 *   · aliases / disabledNames：数组、trim+lowercase、正则校验、去重、截断上限；
 *   · cooldownSec：四舍五入并夹到 0..86400，非有限数记 0；
 *   · authorities：只留 1..5 的整数、升序去重；传入 `allowedAuthorities` 时
 *     额外裁到声明门允许档位之外（只收紧）。
 */
export function normalizeCommandOverride(raw, allowedAuthorities) {
    if (!isPlainObject(raw))
        return null;
    for (const k of Object.keys(raw)) {
        if (isBadKey(k))
            return null;
    }
    const aliases = [];
    for (const x of Array.isArray(raw.aliases) ? raw.aliases : []) {
        const n = normalizeName(x);
        if (!n || aliases.includes(n))
            continue;
        aliases.push(n);
        if (aliases.length >= COMMAND_LIMITS.maxAliases)
            break;
    }
    const disabledNames = [];
    for (const x of Array.isArray(raw.disabledNames) ? raw.disabledNames : []) {
        const n = normalizeName(x);
        if (!n || disabledNames.includes(n))
            continue;
        disabledNames.push(n);
        if (disabledNames.length >= COMMAND_LIMITS.maxDisabledNames)
            break;
    }
    let cooldownSec = 0;
    const c = Number(raw.cooldownSec);
    if (Number.isFinite(c)) {
        cooldownSec = Math.max(0, Math.min(COMMAND_LIMITS.maxCooldownSec, Math.round(c)));
    }
    let allowed = null;
    if (Array.isArray(allowedAuthorities) || allowedAuthorities instanceof Set) {
        allowed = new Set([...allowedAuthorities].map((x) => Number(x)).filter((x) => Number.isInteger(x)));
    }
    const authSet = new Set();
    for (const x of Array.isArray(raw.authorities) ? raw.authorities : []) {
        if (typeof x !== 'number' || !Number.isInteger(x))
            continue;
        if (x < 1 || x > COMMAND_LIMITS.maxAuthorities)
            continue;
        if (allowed && !allowed.has(x))
            continue;
        authSet.add(x);
    }
    const authorities = [...authSet].sort((a, b) => a - b);
    return { aliases, disabledNames, cooldownSec, authorities };
}
/**
 * 归一 `commands.overrides` 整张表：只留合法组合键与可归一的对象，最多 256 条。
 * 读盘 / 存盘两处都跑（`config.ts` 的 `normalizeChatCommandsCfg`）。
 */
export function normalizeOverrides(raw) {
    const out = {};
    if (!isPlainObject(raw))
        return out;
    let n = 0;
    for (const k of Object.keys(raw)) {
        if (n >= COMMAND_LIMITS.maxOverrides)
            break;
        if (isBadKey(k) || !isValidOverrideKey(k))
            continue;
        const v = normalizeCommandOverride(raw[k]);
        if (!v)
            continue;
        out[k] = v;
        n++;
    }
    return out;
}
/**
 * 从覆盖表里安全取一条（只认自有键，不继承原型）。
 * 返回归一化后的对象；没有或非法返回 `null`。
 */
export function getOverride(overrides, key) {
    const k = String(key ?? '');
    if (!isValidOverrideKey(k) || !isPlainObject(overrides))
        return null;
    if (!Object.prototype.hasOwnProperty.call(overrides, k))
        return null;
    return normalizeCommandOverride(overrides[k]);
}
/**
 * 合并声明别名与自定义别名：声明在前、去重、最多 `max` 个。
 * 保存时还须校验「声明 + 自定义 ≤ 4」，这里只保证上报不会被框架截断。
 */
export function mergeAliases(declared, custom, max = COMMAND_LIMITS.maxAliases) {
    const out = [];
    for (const list of [declared, custom]) {
        for (const x of Array.isArray(list) ? list : []) {
            const n = normalizeName(x);
            if (!n || out.includes(n))
                continue;
            if (out.length >= max)
                break;
            out.push(n);
        }
    }
    return out;
}
/**
 * 一条命令「实际可用」的触发名：主名 + 声明别名 + 自定义别名，去掉被禁用的。
 * 顺序即优先级展示顺序（主名在最前，声明在前、自定义在后）。
 */
export function effectiveTriggerNames({ name = '', declaredAliases = [], customAliases = [], disabledNames = [], } = {}) {
    const disabled = new Set((Array.isArray(disabledNames) ? disabledNames : [])
        .map((x) => String(x ?? '').trim().toLowerCase())
        .filter(Boolean));
    const out = [];
    const push = (raw) => {
        const n = normalizeName(raw);
        if (!n || out.includes(n) || disabled.has(n))
            return;
        out.push(n);
    };
    push(name);
    for (const a of Array.isArray(declaredAliases) ? declaredAliases : [])
        push(a);
    for (const a of Array.isArray(customAliases) ? customAliases : [])
        push(a);
    return out;
}
/** bucket → 0–5 权限刻度（见文件头表；未知/空串/负数/非数值一律 0） */
const BUCKET_TO_LEVEL = Object.freeze({
    owner: 5,
    admin: 4,
    manager: 3,
    helper: 2,
    member: 1,
});
/**
 * 把发送者档位（bucket 字符串或框架数字等级）映射成 0–5 刻度。
 *
 * 数字等级与 `permissions.ts` 的 `bucketOfLevel` 对齐：
 *   0 → owner(5)、1 → admin(4)、2 → manager(3)、3 → helper(2)、≥4（含 10+ 插件等级
 *   与 9999 无权限）→ member(1)；负数 / 空 / 非有限 → 0（永不满足）。
 */
export function resolveAuthorityLevel(bucket) {
    let v = bucket;
    if (typeof v === 'string') {
        const s = v.trim().toLowerCase();
        if (!s)
            return 0;
        if (Object.prototype.hasOwnProperty.call(BUCKET_TO_LEVEL, s))
            return BUCKET_TO_LEVEL[s];
        if (!/^-?\d+(?:\.\d+)?$/.test(s))
            return 0;
        v = Number(s);
    }
    if (typeof v !== 'number' || !Number.isFinite(v))
        return 0;
    if (v < 0)
        return 0;
    if (v <= 0)
        return 5;
    if (v <= 1)
        return 4;
    if (v <= 2)
        return 3;
    if (v <= 3)
        return 2;
    return 1;
}
/**
 * 覆盖 authorities 是否放行该档位。
 * `authorities` 为空/非数组 = 不额外限制（返回 true）；未知/无权限刻度 0 永不满足。
 */
export function authorityAllowed(authorities, bucket) {
    const list = Array.isArray(authorities) ? authorities : [];
    if (!list.length)
        return true;
    const lv = resolveAuthorityLevel(bucket);
    if (lv <= 0)
        return false;
    return list.includes(lv);
}
/**
 * 命令声明门（框架 `admin` / `ownerOnly`）允许的刻度全集。
 * 保存时 authorities 只允许是这个集合的子集（只收紧，不能放宽）。
 */
export function authorityLevelsForGate(gate = {}) {
    if (gate?.ownerOnly === true)
        return [5];
    if (gate?.admin === true)
        return [4, 5];
    return [1, 2, 3, 4, 5];
}
/**
 * 冷却键：命令组合键 + 会话 + 用户。任一缺失返回空串（调用方据此不冷却）。
 */
export function cooldownKeyOf(key, chatId, userId) {
    const k = String(key ?? '').trim();
    const c = String(chatId ?? '').trim();
    const u = String(userId ?? '').trim();
    if (!k || !c || !u)
        return '';
    return `${k}\0${c}\0${u}`;
}
