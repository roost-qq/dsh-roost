/**
 * U43 批 A · 人格稳定度（只读观测层）
 * ==================================
 *
 * 本模块只做三件事：
 *   1. **纯函数度量**：二元 shingle Jaccard（`Jaccard2`）、行集合 Jaccard
 *      （`JaccardLines`）、档案切句（`splitProfileSentences`）、0~100 稳定度分数
 *      （`scoreOf` / `bandOf`）与报告拼装（`buildReport`）；
 *   2. **旁路存储**：`<dataDir>/persona-stability.json`（锚点快照 + 环形事件账本），
 *      原子写复用 `atomic.js` 的 `writeJsonAtomic`；损坏容错（当空 + log，不抛）；
 *      `read()` 绝不写盘；
 *   3. **锚点生命周期**：`setAnchor` 覆盖旧快照并记 `anchor` 事件；内容相同重复
 *      set 不写盘不重复事件；`clearAnchor` 只删锚点保留事件；人格锚点文本截
 *      20000 字符并标 `truncated:true`。
 *
 * 不进提示词、不读全局配置、零第三方依赖；事件 `detail` / `delta` 只放数字与枚举，
 * 不放任何人格/补全/档案正文。
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from './atomic.js';
import { dayKey, accumulate, IMPRESSION_MAX, TIPS_MAX, DISLIKES_MAX, STYLE_MAX, PERSONA_MAX, } from './profiles.js';
export { writeJsonAtomic };
export const STABILITY_ANCHOR_TEXT_MAX = 20000;
export const STABILITY_MAX_EVENTS = 500;
export const STABILITY_WEIGHTS = Object.freeze({ body: 0.5, supplement: 0.3, profiles: 0.2 });
export const STABILITY_PROFILE_FIELDS = Object.freeze(['impression', 'tips', 'dislikes', 'style', 'persona']);
export const STABILITY_BAND_LABELS = Object.freeze({
    stable: '稳定',
    mild: '轻度漂移',
    notable: '明显漂移',
    large: '大幅漂移',
    unknown: '尚未建立锚点',
});
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
/** 空白归一：连续空白折成一个空格、去首尾（emoji 等按码点处理） */
export function normalizeStabilityText(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
}
/**
 * 连续 2 字 shingle 集合（按 `Array.from` 码点，不会把 emoji 切半）。
 * 空白先归一；空串→空集；不足 2 字符按单字符集合。
 */
export function shingleSet(text) {
    const norm = normalizeStabilityText(text);
    const chars = Array.from(norm);
    const out = new Set();
    if (!chars.length)
        return out;
    if (chars.length < 2) {
        out.add(chars[0]);
        return out;
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
        out.add(chars[i] + chars[i + 1]);
    }
    return out;
}
/** 二元 shingle Jaccard 相似度：两边空→1；一方空→0；否则交/并 */
export function Jaccard2(a, b) {
    const A = shingleSet(a);
    const B = shingleSet(b);
    if (!A.size && !B.size)
        return 1;
    if (!A.size || !B.size)
        return 0;
    let inter = 0;
    for (const x of A)
        if (B.has(x))
            inter += 1;
    const union = A.size + B.size - inter;
    return union > 0 ? inter / union : 1;
}
function linesOf(value) {
    if (Array.isArray(value)) {
        return value.map((x) => String(x ?? '').trim()).filter(Boolean);
    }
    return String(value ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean);
}
/** 行集合 Jaccard 相似度：忽略顺序与重复行；都空→1；一方空→0 */
export function JaccardLines(a, b) {
    const A = new Set(linesOf(a));
    const B = new Set(linesOf(b));
    if (!A.size && !B.size)
        return 1;
    if (!A.size || !B.size)
        return 0;
    let inter = 0;
    for (const x of A)
        if (B.has(x))
            inter += 1;
    const union = A.size + B.size - inter;
    return union > 0 ? inter / union : 1;
}
/** 人物档案按句切分：与 `profiles.ts` 的 `accumulate` 同口径（`[;；|｜]`、trim、去空） */
export function splitProfileSentences(s) {
    return String(s ?? '')
        .split(/[;；|｜]/)
        .map((x) => x.trim())
        .filter(Boolean);
}
/** 0~100 分档：90–100 stable / 70–89 mild / 50–69 notable / 0–49 large */
export function bandOf(score) {
    if (score === null || score === undefined)
        return 'unknown';
    const n = Number(score);
    if (!Number.isFinite(n))
        return 'unknown';
    if (n >= 90)
        return 'stable';
    if (n >= 70)
        return 'mild';
    if (n >= 50)
        return 'notable';
    return 'large';
}
/**
 * 加权漂移分数。
 *
 * 入参可以是 `{ body: 0.1, supplement: null, profiles: 0 }`，也可以是
 * `{ body: { drift: 0.1 }, ... }`。缺失/非数字分量跳过，权重按剩余分量归一；
 * 全部缺失 → `{ score: null, band: 'unknown', drift: null }`（不伪造 100）。
 */
export function scoreOf(input = {}) {
    const box = obj(input);
    let weighted = 0;
    let weightSum = 0;
    for (const [key, weight] of Object.entries(STABILITY_WEIGHTS)) {
        const raw = box[key];
        const d = raw && typeof raw === 'object' ? raw.drift : raw;
        if (typeof d === 'number' && Number.isFinite(d)) {
            weighted += weight * Math.min(1, Math.max(0, d));
            weightSum += weight;
        }
    }
    if (!(weightSum > 0))
        return { score: null, band: 'unknown', drift: null };
    const drift = weighted / weightSum;
    const score = Math.min(100, Math.max(0, Math.round(100 * (1 - drift))));
    return { score, band: bandOf(score), drift };
}
export function chatHashOf(chatId) {
    return createHash('sha256').update(String(chatId ?? ''), 'utf8').digest('hex');
}
function fieldsOfProfile(x) {
    const src = obj(x);
    const inner = src.fields && typeof src.fields === 'object' ? obj(src.fields) : src;
    const out = {};
    for (const f of STABILITY_PROFILE_FIELDS)
        out[f] = String(inner[f] ?? '');
    return out;
}
/**
 * 拼装漂移报告（纯函数，不读盘）。
 *
 * @param {object} o
 * @param {string} o.personaId
 * @param {object} [o.anchor]          该人格锚点 `{ body, supplement, groupSupplements }`；
 *                                      也兼容传整份 `{ personas:{...}, profiles:{...} }`
 * @param {object} [o.profilesAnchor]  `anchors.profiles`（key → `{at,source,fields}`）
 * @param {object} [o.current]         `{ body, supplement, groupSupplement, profiles }`
 * @param {string} [o.chatId]          传了就额外给 `groupD_sup`（不混总分）
 * @param {object[]} [o.events]        事件账本
 * @param {number} [o.now]
 */
export function buildReport({ personaId = '', anchor = null, profilesAnchor = null, current = {}, chatId = '', events = [], now = Date.now(), } = {}) {
    let a = obj(anchor);
    let profA = profilesAnchor;
    if (a.personas && typeof a.personas === 'object') {
        profA = profA || a.profiles || {};
        a = obj(a.personas[personaId]);
    }
    else if (profA == null && a.profiles && typeof a.profiles === 'object' && !a.body && !a.supplement) {
        profA = a.profiles;
    }
    profA = obj(profA);
    const cur = obj(current);
    const bodyAnchor = a.body && typeof a.body === 'object' ? a.body : null;
    const supAnchor = a.supplement && typeof a.supplement === 'object' ? a.supplement : null;
    const bodyDrift = bodyAnchor && typeof bodyAnchor.text === 'string'
        ? 1 - Jaccard2(bodyAnchor.text, String(cur.body ?? ''))
        : null;
    const supDrift = supAnchor && (Array.isArray(supAnchor.lines) || typeof supAnchor.lines === 'string')
        ? 1 - JaccardLines(linesOf(supAnchor.lines), linesOf(cur.supplement))
        : null;
    const curProfiles = obj(cur.profiles);
    const profKeys = [...new Set([...Object.keys(profA), ...Object.keys(curProfiles)])]
        .filter((k) => k && k !== 'fields');
    const perPerson = [];
    for (const key of profKeys) {
        const af = fieldsOfProfile(profA[key]);
        const cf = fieldsOfProfile(curProfiles[key]);
        let sum = 0;
        let n = 0;
        for (const f of STABILITY_PROFILE_FIELDS) {
            const av = String(af[f] ?? '');
            const cv = String(cf[f] ?? '');
            if (!av.trim() && !cv.trim())
                continue;
            sum += 1 - Jaccard2(av, cv);
            n += 1;
        }
        if (n > 0)
            perPerson.push(sum / n);
    }
    const profDrift = perPerson.length
        ? perPerson.reduce((x, y) => x + y, 0) / perPerson.length
        : null;
    const scored = scoreOf({ body: bodyDrift, supplement: supDrift, profiles: profDrift });
    const profList = Object.values(profA).filter((x) => x && typeof x === 'object');
    const profilesAt = profList.reduce((m, x) => Math.max(m, Number(x.at) || 0), 0);
    const profSource = profList
        .slice()
        .sort((x, y) => (Number(y.at) || 0) - (Number(x.at) || 0))[0]?.source || '';
    const bodyAt = Number(bodyAnchor?.at) || 0;
    const supplementAt = Number(supAnchor?.at) || 0;
    const source = String(bodyAnchor?.source || supAnchor?.source || profSource || '');
    const evs = Array.isArray(events) ? events.filter((e) => e && typeof e === 'object') : [];
    const mine = evs.filter((e) => String(e.target ?? '') === String(personaId));
    const cutoff = Number(now) - 7 * 24 * 3600 * 1000;
    const last7 = mine.filter((e) => (Number(e.at) || 0) >= cutoff);
    const last7d = last7.length;
    const clamped7d = last7.filter((e) => e.clamped === true || e.kind === 'clamp').length;
    const latestAt = mine.reduce((m, e) => Math.max(m, Number(e.at) || 0), 0);
    let note = '';
    if (scored.score === null)
        note = '尚未建立锚点';
    else if (bodyAnchor?.truncated === true)
        note = '人格锚点已截断，超出部分不参与比较';
    const report = {
        ok: true,
        personaId: String(personaId || ''),
        score: scored.score,
        band: scored.band,
        components: {
            body: { drift: bodyDrift, weight: STABILITY_WEIGHTS.body },
            supplement: { drift: supDrift, weight: STABILITY_WEIGHTS.supplement },
            profiles: { drift: profDrift, weight: STABILITY_WEIGHTS.profiles },
        },
        anchor: { bodyAt, supplementAt, profilesAt, source },
        events: { last7d, clamped7d, latestAt },
        computedAt: Number(now) || Date.now(),
        note,
    };
    if (chatId) {
        const hash = chatHashOf(chatId);
        const gs = obj(a.groupSupplements);
        const ga = gs[hash] && typeof gs[hash] === 'object' ? gs[hash] : null;
        const curGroup = linesOf(cur.groupSupplement ?? cur.group ?? []);
        report.groupD_sup = ga ? 1 - JaccardLines(linesOf(ga.lines), curGroup) : null;
    }
    return report;
}
/**
 * 创建旁路存储。
 *
 * @param {object} o
 * @param {string|(() => string)} o.dataDir 数据目录（与 `config.dataDir` 同口径）
 * @param {() => number} [o.now]
 * @param {(msg:string)=>void} [o.log]
 * @param {number|(() => number)} [o.maxEvents]
 */
export function createStabilityStore({ dataDir, now = () => Date.now(), log = () => { }, maxEvents = STABILITY_MAX_EVENTS, } = {}) {
    const dataRoot = typeof dataDir === 'function' ? dataDir : () => String(dataDir ?? '');
    const maxEventsOf = typeof maxEvents === 'function'
        ? maxEvents
        : () => Number(maxEvents) || STABILITY_MAX_EVENTS;
    const filePath = () => join(dataRoot(), 'persona-stability.json');
    const emptyState = () => ({ version: 1, anchors: { personas: {}, profiles: {} }, events: [] });
    function normalizeState(raw) {
        const s = obj(raw);
        const anchors = obj(s.anchors);
        return {
            version: 1,
            anchors: {
                personas: obj(anchors.personas),
                profiles: obj(anchors.profiles),
            },
            events: Array.isArray(s.events) ? s.events.filter((e) => e && typeof e === 'object') : [],
        };
    }
    /** 只读：损坏/缺失一律当空（损坏时 log），绝不写盘 */
    function read() {
        let text;
        try {
            text = fs.readFileSync(filePath(), 'utf8');
        }
        catch (e) {
            if (e?.code !== 'ENOENT')
                log(`读取人格稳定度失败：${e?.message ?? e}`);
            return emptyState();
        }
        if (!text.trim())
            return emptyState();
        try {
            return normalizeState(JSON.parse(text));
        }
        catch (e) {
            log(`人格稳定度文件损坏，按空处理：${e?.message ?? e}`);
            return emptyState();
        }
    }
    const load = read;
    function save(state) {
        writeJsonAtomic(filePath(), state, { indent: 2, newline: true });
    }
    function truncateText(text) {
        const full = String(text ?? '');
        const chars = Array.from(full);
        const truncated = chars.length > STABILITY_ANCHOR_TEXT_MAX;
        return {
            text: truncated ? chars.slice(0, STABILITY_ANCHOR_TEXT_MAX).join('') : full,
            truncated,
            full,
        };
    }
    function normalizeBodyAnchor(value, at, source) {
        const raw = typeof value === 'string' ? { text: value } : obj(value);
        const text = raw.text === undefined || raw.text === null ? '' : String(raw.text);
        const t = truncateText(text);
        const out = {
            at: Number(raw.at ?? at) || at,
            source: String(raw.source ?? source),
            sha256: createHash('sha256').update(t.full, 'utf8').digest('hex'),
            text: t.text,
        };
        if (t.truncated)
            out.truncated = true;
        return out;
    }
    function normalizeSupplementAnchor(value, at, source) {
        const raw = typeof value === 'string' || Array.isArray(value)
            ? { lines: value }
            : obj(value);
        return {
            at: Number(raw.at ?? at) || at,
            source: String(raw.source ?? source),
            lines: linesOf(raw.lines ?? []),
        };
    }
    const sameBody = (a, b) => Boolean(a && b)
        && a.sha256 === b.sha256
        && Boolean(a.truncated) === Boolean(b.truncated);
    const sameLines = (a, b) => {
        if (!a || !b)
            return false;
        const A = linesOf(a.lines);
        const B = linesOf(b.lines);
        if (A.length !== B.length)
            return false;
        const setB = new Set(B);
        return A.every((x) => setB.has(x));
    };
    function sanitizeEvent(ev, at) {
        const e = obj(ev);
        const deltaIn = obj(e.delta);
        const delta = {};
        for (const [k, v] of Object.entries(deltaIn)) {
            const n = Number(v);
            if (Number.isFinite(n))
                delta[String(k)] = n;
        }
        const detail = String(e.detail ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
        return {
            at: Number(e.at ?? at) || at,
            layer: String(e.layer || 'persona'),
            target: String(e.target || ''),
            actor: String(e.actor || 'system'),
            kind: String(e.kind || 'write'),
            delta,
            clamped: e.clamped === true,
            detail,
        };
    }
    function pushEvent(state, ev) {
        state.events.push(ev);
        const max = Math.max(1, Math.floor(Number(maxEventsOf()) || STABILITY_MAX_EVENTS));
        if (state.events.length > max)
            state.events.splice(0, state.events.length - max);
    }
    function getAnchor(kind, id = undefined) {
        const k = String(kind || '').toLowerCase();
        const state = read();
        if (k === 'persona' || k === 'personas') {
            if (id === undefined || id === null || id === '')
                return { ...state.anchors.personas };
            return state.anchors.personas[String(id)] || null;
        }
        if (k === 'profiles' || k === 'profile') {
            if (id === undefined || id === null || id === '')
                return { ...state.anchors.profiles };
            return state.anchors.profiles[String(id)] || null;
        }
        return null;
    }
    /**
     * 设置/覆盖锚点。
     *
     * · `setAnchor('persona', id, { body?, supplement?, groupSupplements? }, opts)`
     * · `setAnchor('profiles', '', map, opts)`（整份替换）或 `setAnchor('profiles', key, { fields }, opts)`
     *
     * 内容未变时**不写盘、不记事件**；变了才写并记一条 `kind:'anchor'` 事件
     * （`opts.recordEvent === false` 时不记事件，供 `guard.mode:'off'` 用）。
     */
    function setAnchor(kind, id, value, opts = {}) {
        const k = String(kind || '').toLowerCase();
        const at = Number(opts.at ?? now()) || now();
        const source = String(opts.source || 'manual');
        const state = read();
        let changed = false;
        let result = null;
        let eventTarget = '';
        if (k === 'persona' || k === 'personas') {
            const pid = String(id ?? '').trim();
            if (!pid)
                return { ok: false, changed: false, reason: 'missing_id' };
            const cur = obj(state.anchors.personas[pid]);
            const next = { ...cur };
            const v = obj(value);
            if (v.body !== undefined) {
                const nb = normalizeBodyAnchor(v.body, at, source);
                if (!sameBody(cur.body, nb)) {
                    next.body = nb;
                    changed = true;
                }
            }
            if (v.supplement !== undefined) {
                const ns = normalizeSupplementAnchor(v.supplement, at, source);
                if (!sameLines(cur.supplement, ns)) {
                    next.supplement = ns;
                    changed = true;
                }
            }
            if (v.groupSupplements !== undefined) {
                const gs = obj(v.groupSupplements);
                const nextGs = { ...obj(cur.groupSupplements) };
                for (const [hash, gv] of Object.entries(gs)) {
                    const ng = normalizeSupplementAnchor(gv, at, source);
                    if (!sameLines(nextGs[hash], ng)) {
                        nextGs[hash] = ng;
                        changed = true;
                    }
                }
                if (Object.keys(nextGs).length)
                    next.groupSupplements = nextGs;
            }
            if (changed) {
                state.anchors.personas[pid] = next;
                result = next;
                eventTarget = pid;
            }
        }
        else if (k === 'profiles' || k === 'profile') {
            const existing = obj(state.anchors.profiles);
            const rawId = id === undefined || id === null ? '' : String(id).trim();
            if (!rawId || rawId === '*') {
                const srcMap = obj(value);
                const nextMap = {};
                for (const [key, pv] of Object.entries(srcMap)) {
                    const kk = String(key ?? '').trim();
                    if (!kk)
                        continue;
                    const raw = obj(pv);
                    const fieldsRaw = raw.fields && typeof raw.fields === 'object' ? obj(raw.fields) : raw;
                    const fields = {};
                    for (const f of STABILITY_PROFILE_FIELDS)
                        fields[f] = String(fieldsRaw[f] ?? '');
                    nextMap[kk] = {
                        at: Number(raw.at ?? at) || at,
                        source: String(raw.source ?? source),
                        fields,
                    };
                }
                const contentOf = (m) => JSON.stringify(Object.keys(m).sort().map((key) => [
                    key,
                    STABILITY_PROFILE_FIELDS.map((f) => String(m[key]?.fields?.[f] ?? '')),
                ]));
                if (contentOf(existing) !== contentOf(nextMap)) {
                    state.anchors.profiles = nextMap;
                    changed = true;
                    result = nextMap;
                    eventTarget = String(opts.target || 'profiles');
                }
            }
            else {
                const raw = obj(value);
                const fieldsRaw = raw.fields && typeof raw.fields === 'object' ? obj(raw.fields) : raw;
                const fields = {};
                for (const f of STABILITY_PROFILE_FIELDS)
                    fields[f] = String(fieldsRaw[f] ?? '');
                const old = obj(existing[rawId]);
                const oldFields = obj(old.fields);
                const same = STABILITY_PROFILE_FIELDS.every((f) => String(oldFields[f] ?? '') === fields[f]);
                if (!same) {
                    const entry = { at, source, fields };
                    state.anchors.profiles = { ...existing, [rawId]: entry };
                    changed = true;
                    result = entry;
                    eventTarget = rawId;
                }
            }
        }
        else {
            return { ok: false, changed: false, reason: 'bad_kind' };
        }
        if (!changed)
            return { ok: true, changed: false, anchor: result };
        let ev = null;
        if (opts.recordEvent !== false) {
            ev = sanitizeEvent({
                at,
                layer: String(opts.layer || (k === 'profiles' || k === 'profile' ? 'profiles' : 'persona')),
                target: eventTarget,
                actor: String(opts.actor || 'panel'),
                kind: 'anchor',
                delta: {},
                detail: `source=${source}`,
            }, at);
            pushEvent(state, ev);
        }
        save(state);
        return { ok: true, changed: true, anchor: result, ...(ev ? { event: ev } : {}) };
    }
    /** 只删锚点、保留事件；返回是否真的删了东西 */
    function clearAnchor(kind, id) {
        const k = String(kind || '').toLowerCase();
        const state = read();
        let changed = false;
        if (k === 'persona' || k === 'personas') {
            const pid = String(id ?? '').trim();
            if (pid && Object.prototype.hasOwnProperty.call(state.anchors.personas, pid)) {
                delete state.anchors.personas[pid];
                changed = true;
            }
        }
        else if (k === 'profiles' || k === 'profile') {
            const rawId = id === undefined || id === null ? '' : String(id).trim();
            if (!rawId) {
                if (Object.keys(state.anchors.profiles).length) {
                    state.anchors.profiles = {};
                    changed = true;
                }
            }
            else if (Object.prototype.hasOwnProperty.call(state.anchors.profiles, rawId)) {
                delete state.anchors.profiles[rawId];
                changed = true;
            }
        }
        if (changed)
            save(state);
        return changed;
    }
    /** 记一条事件（环形上限 maxEvents）；写失败只 log 不抛 */
    function recordEvent(ev) {
        try {
            const state = read();
            const at = Number(ev?.at ?? now()) || now();
            const clean = sanitizeEvent(ev, at);
            pushEvent(state, clean);
            save(state);
            return clean;
        }
        catch (e) {
            log(`记录人格稳定度事件失败：${e?.message ?? e}`);
            return null;
        }
    }
    /** 最近 N 条事件（按时间正序返回最近的那段） */
    function recentEvents(limit = 20) {
        const evs = read().events;
        const n = Math.floor(Number(limit) || 0);
        if (n <= 0)
            return evs.slice();
        return evs.slice(-n);
    }
    return {
        filePath,
        read,
        load,
        getAnchor,
        setAnchor,
        clearAnchor,
        recordEvent,
        recentEvents,
        writeJsonAtomic,
    };
}
/* ========================================================================== */
/* U43 批 B · 自动写入步长 / 锚点限幅（纯函数，可单测）                         */
/* ========================================================================== */
export const STABILITY_GUARD_DEFAULTS = Object.freeze({
    mode: 'warn',
    maxNewProfileSentencesPerDay: 1,
    minAutoAnchorSimilarity: 0.35,
    minAutoAnchorSimilarityPersona: 0.6,
    warnChangedLinesPerDay: 8,
});
const PROFILE_FIELD_MAX = {
    impression: IMPRESSION_MAX,
    tips: TIPS_MAX,
    dislikes: DISLIKES_MAX,
    style: STYLE_MAX,
    persona: PERSONA_MAX,
};
/**
 * 读取 `config.stability` 的 guard 段并归一（纯函数，不读盘）。
 * 兼容传整块 `{ enabled, guard: {...} }` 或直接传 `guard` 对象。
 * `enabled:false` 时 `mode` 强制为 `'off'`（零行为）。
 */
export function resolveGuardConfig(stability = {}) {
    const box = obj(stability);
    const guardRaw = box.guard && typeof box.guard === 'object' ? obj(box.guard) : box;
    const enabled = box.enabled !== false && box.enabled !== 'false';
    const modeRaw = String(guardRaw.mode ?? 'warn').trim().toLowerCase();
    const mode = ['off', 'warn', 'clamp'].includes(modeRaw) ? modeRaw : 'warn';
    const num = (v, d, min, max, int = false) => {
        const n = Number(v);
        if (!Number.isFinite(n))
            return d;
        const x = int ? Math.round(n) : n;
        return Math.min(max, Math.max(min, x));
    };
    const boolOf = (v, d) => {
        if (typeof v === 'boolean')
            return v;
        if (typeof v !== 'string')
            return d;
        const t = v.trim().toLowerCase();
        if (t === 'true')
            return true;
        if (t === 'false')
            return false;
        return d;
    };
    /** U43 批 C 同源归一：`facts` 只认布尔/字符串真假，`maxConfidenceUpPerDay` 夹 0..1（默认 0.5） */
    const facts = boolOf(guardRaw.facts, false);
    const upRaw = guardRaw.maxConfidenceUpPerDay;
    const upNum = typeof upRaw === 'boolean' || upRaw === null || upRaw === undefined
        || (typeof upRaw === 'string' && upRaw.trim() === '')
        ? NaN
        : Number(upRaw);
    const maxConfidenceUpPerDay = Number.isFinite(upNum) ? Math.min(1, Math.max(0, upNum)) : 0.5;
    return {
        enabled,
        mode: enabled ? mode : 'off',
        maxNewProfileSentencesPerDay: num(guardRaw.maxNewProfileSentencesPerDay, STABILITY_GUARD_DEFAULTS.maxNewProfileSentencesPerDay, 0, 50, true),
        minAutoAnchorSimilarity: num(guardRaw.minAutoAnchorSimilarity, STABILITY_GUARD_DEFAULTS.minAutoAnchorSimilarity, 0, 1),
        minAutoAnchorSimilarityPersona: num(guardRaw.minAutoAnchorSimilarityPersona, STABILITY_GUARD_DEFAULTS.minAutoAnchorSimilarityPersona, 0, 1),
        warnChangedLinesPerDay: num(guardRaw.warnChangedLinesPerDay, STABILITY_GUARD_DEFAULTS.warnChangedLinesPerDay, 0, 1000, true),
        /** U43 批 C：事实信念日净增限幅（host 传一份 guard 即可兼顾 profiles 与 facts） */
        facts,
        maxConfidenceUpPerDay,
    };
}
/** 本次自动写入相对旧字段的「新增句」（去空、去重、排除旧句；保持出现顺序） */
export function profileNewSentences(oldText, nextText) {
    const oldSet = new Set(splitProfileSentences(oldText));
    const out = [];
    const seen = new Set();
    for (const s of splitProfileSentences(nextText)) {
        if (oldSet.has(s) || seen.has(s))
            continue;
        seen.add(s);
        out.push(s);
    }
    return out;
}
/**
 * 从事件账本恢复某个档案 key 在本地日的已用步长与已告警字段。
 * 只认 `layer:'profiles'` + 同 target + 同本地日；`detail` 里的 `field=` 用来区分字段。
 */
export function profileGuardUsageFromEvents(events, key, at = Date.now()) {
    const day = dayKey(at);
    const usedToday = {};
    const warnedToday = {};
    for (const e of Array.isArray(events) ? events : []) {
        if (!e || e.layer !== 'profiles' || String(e.target ?? '') !== String(key ?? ''))
            continue;
        if (dayKey(Number(e.at) || 0) !== day)
            continue;
        const detail = String(e.detail || '');
        const m = detail.match(/field=([a-z]+)/);
        const field = m ? m[1] : '';
        if (!field)
            continue;
        const kind = String(e.kind || '');
        const n = Number(e.delta?.newSentences) || 0;
        if ((kind === 'write' || kind === 'warn' || kind === 'clamp') && n > 0) {
            usedToday[field] = (usedToday[field] || 0) + n;
        }
        if (kind === 'anchor_drift' || (kind === 'warn' && detail.includes('anchor_drift'))) {
            warnedToday[field] = true;
        }
    }
    return { day, usedToday, warnedToday };
}
/**
 * L3 人物档案自动写入限幅（纯函数）。
 *
 * @param {object} input
 * @param {string} input.key             档案 key
 * @param {object} input.oldFields       `{ impression, tips, dislikes, style, persona }`
 * @param {object} input.incoming        模型本次给的同形字段
 * @param {string[]} [input.ownerFields] 主人手填锁定的字段（跳过）
 * @param {object|null} [input.anchorFields] 锚点字段快照（无锚点/空字段跳过锚点判定）
 * @param {object} input.guard           `cfg.stability`（或已 resolve 的 guard）
 * @param {object[]} [input.events]      事件账本（用于当日累计/去重）
 * @param {number} [input.at]
 * @param {string} [input.actor]
 */
export function guardProfileWrite({ key = '', oldFields = {}, incoming = {}, ownerFields = [], anchorFields = null, guard = {}, events = [], at = Date.now(), actor = 'consolidate', } = {}) {
    const cfg = resolveGuardConfig(guard);
    const incomingBox = obj(incoming);
    const oldBox = obj(oldFields);
    const write = {};
    for (const f of STABILITY_PROFILE_FIELDS)
        write[f] = String(incomingBox[f] ?? '');
    const result = {
        active: false,
        mode: cfg.mode,
        write,
        fields: {},
        events: [],
        audits: [],
        clamped: false,
        warned: false,
    };
    if (!cfg.enabled || cfg.mode === 'off')
        return result;
    result.active = true;
    const manual = new Set((Array.isArray(ownerFields) ? ownerFields : []).map((x) => String(x)));
    const usage = profileGuardUsageFromEvents(events, key, at);
    const anchorBox = anchorFields && typeof anchorFields === 'object' ? anchorFields : null;
    const threshold = cfg.minAutoAnchorSimilarity;
    let warnFields = 0;
    let clampFields = 0;
    for (const field of STABILITY_PROFILE_FIELDS) {
        const oldText = String(oldBox[field] ?? '');
        const incomingText = String(incomingBox[field] ?? '');
        const info = {
            skipped: false,
            oldText,
            incomingText,
            writeText: incomingText,
            proposedText: oldText,
            newSentences: 0,
            accepted: 0,
            dropped: 0,
            step: 'none',
            anchor: 'skip',
            similarity: null,
            clamped: false,
            warned: false,
        };
        if (manual.has(field)) {
            info.skipped = true;
            info.writeText = incomingText;
            result.fields[field] = info;
            continue;
        }
        const newSents = profileNewSentences(oldText, incomingText);
        info.newSentences = newSents.length;
        if (!newSents.length) {
            result.fields[field] = info;
            continue;
        }
        const maxNew = cfg.maxNewProfileSentencesPerDay;
        const usedBefore = Number(usage.usedToday[field]) || 0;
        const remaining = Math.max(0, maxNew - usedBefore);
        let acceptedSents = newSents;
        let stepKind = 'write';
        let writeText = incomingText;
        let dropped = 0;
        if (newSents.length > remaining) {
            if (cfg.mode === 'clamp') {
                acceptedSents = newSents.slice(0, remaining);
                dropped = newSents.length - acceptedSents.length;
                stepKind = 'clamp';
                writeText = acceptedSents.join('；');
            }
            else {
                stepKind = 'warn';
                dropped = newSents.length - remaining;
                writeText = incomingText;
            }
        }
        info.accepted = acceptedSents.length;
        info.dropped = dropped;
        info.step = stepKind;
        info.writeText = writeText;
        const proposed = accumulate(oldText, writeText, PROFILE_FIELD_MAX[field] || 200);
        info.proposedText = proposed;
        let anchorKind = 'skip';
        let similarity = null;
        if (anchorBox) {
            const anchorText = String(anchorBox[field] ?? '');
            if (anchorText.trim() && proposed.trim()) {
                similarity = Jaccard2(anchorText, proposed);
                if (similarity < threshold)
                    anchorKind = cfg.mode === 'clamp' ? 'clamp' : 'warn';
                else
                    anchorKind = 'ok';
            }
        }
        info.anchor = anchorKind;
        info.similarity = similarity;
        const simRounded = similarity === null ? null : Number(similarity.toFixed(4));
        if (anchorKind === 'clamp') {
            writeText = '';
            info.writeText = '';
            info.accepted = 0;
            info.dropped = newSents.length;
            info.step = 'clamp';
            info.clamped = true;
            info.anchor = 'clamp';
            clampFields += 1;
            const detail = dropped > 0 || stepKind === 'clamp'
                ? `field=${field} anchor_drift step_cap`
                : `field=${field} anchor_drift`;
            result.events.push({
                at, layer: 'profiles', target: key, actor, kind: 'clamp', clamped: true,
                delta: { newSentences: 0, dropped: newSents.length, ...(simRounded === null ? {} : { similarity: simRounded }) },
                detail,
            });
        }
        else {
            if (stepKind === 'clamp') {
                info.clamped = true;
                clampFields += 1;
                result.events.push({
                    at, layer: 'profiles', target: key, actor, kind: 'clamp', clamped: true,
                    delta: { newSentences: acceptedSents.length, dropped },
                    detail: `field=${field} step_cap`,
                });
            }
            else if (stepKind === 'warn') {
                info.warned = true;
                warnFields += 1;
                result.events.push({
                    at, layer: 'profiles', target: key, actor, kind: 'warn', clamped: false,
                    delta: { newSentences: newSents.length, dropped },
                    detail: `field=${field} step_cap`,
                });
            }
            else {
                result.events.push({
                    at, layer: 'profiles', target: key, actor, kind: 'write', clamped: false,
                    delta: { newSentences: acceptedSents.length },
                    detail: `field=${field}`,
                });
            }
            if (anchorKind === 'warn' && !usage.warnedToday[field]) {
                info.warned = true;
                warnFields += 1;
                result.events.push({
                    at, layer: 'profiles', target: key, actor, kind: 'anchor_drift', clamped: false,
                    delta: { ...(simRounded === null ? {} : { similarity: simRounded }) },
                    detail: `field=${field} anchor_drift`,
                });
                usage.warnedToday[field] = true;
            }
            write[field] = writeText;
        }
        if (anchorKind === 'clamp')
            write[field] = '';
        if (info.clamped)
            result.clamped = true;
        if (info.warned)
            result.warned = true;
        result.fields[field] = info;
    }
    if (warnFields > 0) {
        result.audits.push({
            op: 'persona.stability.warn',
            note: `profiles ${String(key ?? '').slice(0, 64)} fields=${warnFields} clamped=0`,
        });
    }
    if (clampFields > 0) {
        result.audits.push({
            op: 'persona.stability.clamp',
            note: `profiles ${String(key ?? '').slice(0, 64)} fields=${clampFields} clamped=${clampFields}`,
        });
    }
    return result;
}
/**
 * L2 补全现场教学步长判定（纯函数）。
 * 按 `personaId` + 本地日累计已写事件 `delta.lines`；超过 `warnChangedLinesPerDay` 时
 * 返回 `exceeded:true`（warn 由调用方仍写并告警，clamp 拒绝）。
 */
export function judgeTeachStep({ guard = {}, events = [], personaId = '', changedLines = 0, at = Date.now(), } = {}) {
    const cfg = resolveGuardConfig(guard);
    const lines = Math.max(0, Number(changedLines) || 0);
    const limit = cfg.warnChangedLinesPerDay;
    if (!cfg.enabled || cfg.mode === 'off') {
        return { active: false, mode: 'off', exceeded: false, usedBefore: 0, limit, changedLines: lines, day: dayKey(at) };
    }
    const day = dayKey(at);
    let usedBefore = 0;
    for (const e of Array.isArray(events) ? events : []) {
        if (!e || e.layer !== 'supplement' || String(e.target ?? '') !== String(personaId ?? ''))
            continue;
        if (String(e.actor ?? '') !== 'teach')
            continue;
        if (dayKey(Number(e.at) || 0) !== day)
            continue;
        const kind = String(e.kind || '');
        if (kind !== 'write' && kind !== 'warn')
            continue;
        usedBefore += Math.max(0, Number(e.delta?.lines) || 0);
    }
    const exceeded = lines > 0 && usedBefore + lines > limit;
    return { active: true, mode: cfg.mode, exceeded, usedBefore, limit, changedLines: lines, day };
}
/**
 * L1 人格正文锚点判定（纯函数；仅扩展自动写入用，人工路径永不调用）。
 * 无锚点（空/缺失）按首见规则放行（`noAnchor:true`）。
 */
export function judgePersonaAnchorWrite({ anchorText = '', nextText = '', guard = {} } = {}) {
    const cfg = resolveGuardConfig(guard);
    const threshold = cfg.minAutoAnchorSimilarityPersona;
    if (!cfg.enabled || cfg.mode === 'off') {
        return { active: false, mode: 'off', similarity: null, threshold, drift: false, clamp: false, warn: false, noAnchor: false };
    }
    const anchor = String(anchorText ?? '');
    if (!anchor.trim()) {
        return { active: true, mode: cfg.mode, similarity: null, threshold, drift: false, clamp: false, warn: false, noAnchor: true };
    }
    const similarity = Jaccard2(anchor, String(nextText ?? ''));
    const drift = similarity < threshold;
    return {
        active: true,
        mode: cfg.mode,
        similarity,
        threshold,
        drift,
        clamp: drift && cfg.mode === 'clamp',
        warn: drift && cfg.mode === 'warn',
        noAnchor: false,
    };
}
