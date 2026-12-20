/**
 * 扩展「固定版本（pin）/ 跟随（follow）」纯逻辑（B1）。
 *
 * 设计约束（见 handoff/104-u53-dev-experience/子方案.md §3 Q2 / §4）：
 *   · 不新增分发格式、不改索引 `versions[]` / `archive/`；pin 只是已装侧的一份锁记录；
 *   · 存储落在 `<dataDir>/ext-pins.json`，由调用方（host）读写，本模块零 IO；
 *   · `revoked` 永远压过 pin —— pin 不能成为绕过撤回的口子；
 *   · 无 pin 文件 = 全部 follow，行为与现状完全一致；
 *   · 非法项 / 未知字段静默丢弃，不抛（坏文件按未固定处理，别让一个坏字段把市场页整页打崩）。
 *
 * 本模块不 import 任何带副作用的模块：只做纯计算，方便单测全矩阵覆盖。
 */
/** `<dataDir>` 下的固定版本文件名（host 读写与测试共用同一常量，别各写一份字面量）。 */
export const EXT_PINS_FILE = 'ext-pins.json';
/** 与 `ext-registry.ts` 的 `EXT_ID_RE` 同值（这里不 import 那边，保持本模块零依赖）。 */
const EXT_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SHA_RE = /^[0-9a-f]{64}$/i;
/** 原型链相关键一律拒收，防止 `Object.prototype` 被污染或把 `__proto__` 当扩展 id。 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/**
 * 版本号规范化：非字符串 / 空白 / 含路径符 / `..` / 盘符 / 控制字符 → 空串（非法）。
 * 口径与 `ext-versions.ts` 的 `validVersionString` 一致。
 * @param {any} v
 * @returns {string}
 */
export function validPinVersion(v) {
    if (typeof v !== 'string')
        return '';
    const s = v.trim();
    if (!s)
        return '';
    if (/[\\/]/.test(s) || s.includes('..') || /^[a-zA-Z]:/.test(s) || /[\x00-\x1f]/.test(s))
        return '';
    return s;
}
function normSha(v) {
    if (typeof v !== 'string')
        return '';
    const s = v.trim();
    return SHA_RE.test(s) ? s.toLowerCase() : '';
}
/**
 * 规范化 `ext-pins.json` 的原始对象。
 *
 * 入口形状：`{ [extId]: { version, sha256?, pinnedAt?, note? } }`。
 * 规则：
 *   · 非对象 / 数组 / null → `{}`；
 *   · 键必须是合法扩展 id，且不能是原型链键；
 *   · `version` 必填且合法，否则整条丢弃；
 *   · `sha256` 给了但不合法（非 64hex）→ 整条丢弃（来源可疑，宁可当没固定）；
 *   · `pinnedAt` 仅保留有限正数（取整）；`note` 仅保留非空字符串（trim、≤200 字）；
 *   · 其它未知字段全部丢弃。
 * 不抛错，不修改入参。
 *
 * @param {any} raw
 * @returns {Record<string, {version:string, sha256?:string, pinnedAt?:number, note?:string}>}
 */
export function normalizePins(raw) {
    /** @type {any} */
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return out;
    for (const key of Object.keys(raw)) {
        if (FORBIDDEN_KEYS.has(key) || !EXT_ID_RE.test(key))
            continue;
        const item = raw[key];
        if (!item || typeof item !== 'object' || Array.isArray(item))
            continue;
        const version = validPinVersion(item.version);
        if (!version)
            continue;
        /** @type {any} */
        const entry = { version };
        if (item.sha256 !== undefined && item.sha256 !== null && item.sha256 !== '') {
            const sha = normSha(item.sha256);
            if (!sha)
                continue;
            entry.sha256 = sha;
        }
        if (typeof item.pinnedAt === 'number' && Number.isFinite(item.pinnedAt) && item.pinnedAt > 0) {
            entry.pinnedAt = Math.floor(item.pinnedAt);
        }
        if (typeof item.note === 'string' && item.note.trim()) {
            entry.note = item.note.trim().slice(0, 200);
        }
        out[key] = entry;
    }
    return out;
}
/**
 * 删除一条 pin 记录（G1-08 卸载清孤儿用；纯函数，不修改入参、不抛）。
 * 其它扩展的记录原样保留；无该 id / 非法 id / 坏表按未固定处理。
 */
export function deletePin(raw, id) {
    const pins = normalizePins(raw);
    const key = String(id ?? '').trim();
    if (!key || FORBIDDEN_KEYS.has(key) || !Object.prototype.hasOwnProperty.call(pins, key))
        return pins;
    const next = { ...pins };
    delete next[key];
    return next;
}
/** `deletePin` 的别名（语义同：按扩展 id 删除 pin 记录） */
export const removePin = deletePin;
/**
 * 更新判决矩阵（纯函数；优先级从左到右）：
 *
 *   1. `revoked`：索引撤回（或 pin 版本本身被撤回）→ **压过 pin**，必须照撤；
 *   2. `blocked-host`：宿主版本不满足要求 → 不动（不自动更新）；
 *   3. `pinned-hold`：有 pin 且已装版本 == pin 版本 → 钉住，不自动更新；
 *   4. `pinned-drift`：有 pin 但已装版本 ≠ pin 版本 → 提示不一致，同样不自动改；
 *   5. `follow`：无 pin（或 pin 记录非法被规范化掉）→ 跟随最新，与现状一致。
 *
 * @param {object} o
 * @param {{version?:string}|null} [o.pin]
 * @param {string} [o.installedVersion]
 * @param {string} [o.latestVersion]
 * @param {boolean} [o.indexRevoked]
 * @param {boolean} [o.pinRevoked]   pin 的那一版在索引里被撤回
 * @param {boolean} [o.hostOk]       false = 宿主版本不满足最新版要求
 * @returns {'revoked'|'blocked-host'|'pinned-hold'|'pinned-drift'|'follow'}
 */
export function decideUpdate({ pin = null, installedVersion = '', latestVersion = '', indexRevoked = false, pinRevoked = false, hostOk = true, } = {}) {
    /** 撤回无条件优先：pin 绝不能变成「被撤回的旧版继续留着」的后门 */
    if (indexRevoked === true || pinRevoked === true)
        return 'revoked';
    if (hostOk === false)
        return 'blocked-host';
    const pv = pin && typeof pin === 'object' ? validPinVersion(pin.version) : '';
    if (!pv)
        return 'follow';
    const inst = String(installedVersion ?? '').trim();
    if (inst && inst === pv)
        return 'pinned-hold';
    return 'pinned-drift';
}
/**
 * 生成列表 / 已装行的 pin 相关字段（§4.5，只增不改旧字段）：
 *   · `pinned`        是否有有效 pin；
 *   · `pinnedVersion` 固定的版本号（无 pin 为空串）；
 *   · `pinDrift`      pin 版本 ≠ 当前已装版本；
 *   · `canUpdate`     `updateAvailable && !pinned`（面板「更新 / 全部更新」用）；
 *   · `sourceKind`    `'market' | 'git' | 'manual'`（manual = 手写目录，无 `.source.json`）。
 *
 * @param {object} o
 * @param {string} [o.id]
 * @param {{version?:string}|null} [o.pin]
 * @param {string} [o.installedVersion]
 * @param {boolean} [o.updateAvailable]
 * @param {string} [o.sourceKind]  调用方已算好时直接传
 * @param {boolean} [o.foreign]    手写目录
 * @returns {{pinned:boolean, pinnedVersion:string, pinDrift:boolean, canUpdate:boolean, sourceKind:'market'|'git'|'manual'}}
 */
export function pinnedRow({ id = '', pin = null, installedVersion = '', updateAvailable = false, sourceKind = '', foreign = false, } = {}) {
    void id;
    const pv = pin && typeof pin === 'object' ? validPinVersion(pin.version) : '';
    const pinned = Boolean(pv);
    const installed = String(installedVersion ?? '').trim();
    const kind = sourceKind === 'git' || sourceKind === 'market' || sourceKind === 'manual'
        ? sourceKind
        : (foreign ? 'manual' : 'market');
    return {
        pinned,
        pinnedVersion: pinned ? pv : '',
        pinDrift: Boolean(pinned && installed && installed !== pv),
        canUpdate: Boolean(updateAvailable && !pinned),
        sourceKind: kind,
    };
}
