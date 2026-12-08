/**
 * 梗概（gist）文本的解析与清洗：纯函数，不依赖任何模块。
 *
 * 移植自 aurabot `src/features/memory-gist.js`（整文件 137 行），
 * MIT License, Copyright (c) 2026 Aurabot contributors；本仓 AGPL-3.0，署名见
 * THIRD-PARTY-NOTICES.md。除代码风格（补分号）与文件头外，函数体与判据未改动。
 *
 * 为什么要有这一层：压缩模型只被要求输出 `{"text":"一句话"}`，输出被截断时，
 * 旧实现（gist-impression.js 的 `cleanImpression`）会把残缺的 JSON 外壳当正文
 * 入库，之后每次召回都把 `{"text":"…` 原样塞进提示词，甚至被结晶成永久事实。
 * 这里统一做三件事：
 *   1. parseGistOutput：严格解析模型输出，截断/残片一律判无效，绝不入库；
 *   2. safeGistText：写入和压缩前的守门，拒绝 JSON 外壳；
 *   3. normalizeLegacyGistText：读取旧记录时尽量还原正文，还原不了就返回空串
 *      （该条不参与召回）。
 */
export const GIST_MAX_CHARS = 120;
const SHELL_START = /^(?:\{|\[\s*[{"\]]|\\?"text\\?"\s*:)/;
const SHELL_ANYWHERE = /\{\s*\\?"text\\?"\s*:/;
/** 去掉 Markdown 代码围栏（含只有开头、没有结尾的残缺围栏）。 */
function stripFence(raw) {
    let s = String(raw ?? '').trim();
    s = s.replace(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, '');
    s = s.replace(/\r?\n?```\s*$/, '');
    return s.trim();
}
const squash = (value, max) => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return Number.isFinite(max) ? text.slice(0, max) : text;
};
function tryParse(source) {
    try {
        return JSON.parse(source);
    }
    catch {
        return undefined;
    }
}
/** 从 start 位置的 { 开始找配平的 }，字符串内的括号和转义不算。找不到返回 -1。 */
function balancedEnd(source, start) {
    let depth = 0;
    let inString = false;
    for (let i = start; i < source.length; i++) {
        const ch = source[i];
        if (inString) {
            if (ch === '\\')
                i++;
            else if (ch === '"')
                inString = false;
            continue;
        }
        if (ch === '"')
            inString = true;
        else if (ch === '{')
            depth++;
        else if (ch === '}' && --depth === 0)
            return i;
    }
    return -1;
}
/** 文本看起来是 JSON 外壳或残片（不判断是否完整）。 */
export function isLegacyGistShell(text) {
    const s = stripFence(text);
    return Boolean(s) && (SHELL_START.test(s) || SHELL_ANYWHERE.test(s));
}
/**
 * 解析压缩模型的输出。
 * @param {string} raw
 * @param {{ max?: number }} [options] max：正文长度上限，Infinity 不截断（读取旧记录时用）
 * @returns {{ text: string, valid: boolean, truncated: boolean }}
 */
export function parseGistOutput(raw, { max = GIST_MAX_CHARS } = {}) {
    const s = stripFence(raw);
    if (!s)
        return { text: '', valid: false, truncated: false };
    if (!(SHELL_START.test(s) || SHELL_ANYWHERE.test(s))) {
        const text = squash(s, max);
        return { text, valid: Boolean(text), truncated: false };
    }
    const fromObject = (value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            return { text: '', valid: false, truncated: false };
        const text = typeof value.text === 'string' ? squash(value.text, max) : '';
        return { text, valid: Boolean(text), truncated: false };
    };
    // 1. 整段就是合法 JSON；被转义过一层的外壳（{\"text\":\"…\"}）再试一次。
    let value = tryParse(s);
    if (value === undefined && /^\{\s*\\"/.test(s))
        value = tryParse(s.replace(/\\"/g, '"'));
    if (value !== undefined)
        return fromObject(value);
    // 2. 前后夹着别的文字：取第一个配平的对象。
    const open = s.indexOf('{');
    if (open >= 0) {
        const end = balancedEnd(s, open);
        if (end > open) {
            const inner = tryParse(s.slice(open, end + 1));
            if (inner !== undefined)
                return fromObject(inner);
        }
    }
    // 3. 对象没收尾，但 text 字符串本身是闭合的（只丢了右花括号）。
    const closed = s.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (closed) {
        const decoded = tryParse(`"${closed[1]}"`);
        if (typeof decoded === 'string') {
            const text = squash(decoded, max);
            return { text, valid: Boolean(text), truncated: false };
        }
    }
    const escaped = s.match(/\\"text\\"\s*:\s*\\"([\s\S]*?)\\"\s*(?:[,}]|$)/);
    if (escaped) {
        const text = squash(escaped[1].replace(/\\(["\\])/g, '$1'), max);
        return { text, valid: Boolean(text), truncated: false };
    }
    // 4. 其余都是被截断的残片，不能入库。
    return { text: '', valid: false, truncated: true };
}
/** 写入和压缩前的守门：空文本和 JSON 外壳都不是合格的梗概。 */
export function safeGistText(text) {
    const s = String(text ?? '').trim();
    return Boolean(s) && !isLegacyGistShell(s);
}
/** 读取旧梗概：JSON 外壳尽量还原正文，还原不了返回空串；普通文本原样返回。 */
export function normalizeLegacyGistText(text) {
    const s = String(text ?? '').trim();
    if (!isLegacyGistShell(s))
        return s;
    const parsed = parseGistOutput(s, { max: Infinity });
    return parsed.valid ? parsed.text : '';
}
/** 条目的文本需要清洗时返回带干净文本的副本；原样可用就返回原对象（保持引用不变）。 */
export function cleanGistEntry(entry) {
    if (!entry || typeof entry.text !== 'string')
        return entry;
    const text = normalizeLegacyGistText(entry.text);
    return text === entry.text ? entry : { ...entry, text };
}
/** 清洗整份记忆状态里的梗概：还原得出的修正文本，还原不了的丢弃。不改传入的对象。 */
export function sanitizeGistsInState(state) {
    if (!state || typeof state !== 'object' || !Array.isArray(state.gists))
        return state;
    let changed = false;
    const gists = [];
    for (const gist of state.gists) {
        const cleaned = cleanGistEntry(gist);
        if (cleaned && typeof cleaned.text === 'string' && !cleaned.text.trim()) {
            changed = true;
            continue;
        }
        if (cleaned !== gist)
            changed = true;
        gists.push(cleaned);
    }
    return changed ? { ...state, gists } : state;
}
