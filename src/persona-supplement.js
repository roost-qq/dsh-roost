/**
 * U40 批 A · 人格补全（supplement）存储与行级动作。
 *
 * 定位：
 *   · 落盘在 `<dataDir>/personas/.supplements/<personaId>.md`（全局）与
 *     `.../<personaId>/groups/<sha256(chatId)>.md`（本群），**不改 personas/<id>.md 一字节**；
 *   · 一行一条纯文本约定；每 scope ≤ 4000 字 / ≤ 40 行 / 单行 ≤ 200 字；
 *   · 容量满时 fail-closed 拒绝新写入（不静默截断、不自动淘汰）；
 *   · 六动作：append / edit / remove / replace / clear / skip；
 *   · 每次写入前旧文本进历史（每 scope 最近 50 条），undo 精确恢复 before 并连续可撤销；
 *   · 空内容删文件、临时文件 + rename 原子写（复用 atomic.js）。
 *
 * 本模块不碰网络、不碰模型、不碰审计；供 persona-teach.ts / host.ts / 测试注入临时目录。
 */
import fs from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileAtomic } from './atomic.js';
export const MAX_SUPPLEMENT_CHARS = 4000;
export const MAX_SUPPLEMENT_LINES = 40;
export const MAX_SUPPLEMENT_LINE_CHARS = 200;
export const SUPPLEMENT_HISTORY_MAX = 50;
export const SUPPLEMENT_ACTIONS = Object.freeze(['append', 'edit', 'remove', 'replace', 'clear', 'skip']);
export const SUPPLEMENT_SCOPES = Object.freeze(['persona', 'group']);
const LIMIT_MESSAGE = `已教约定已达上限（${MAX_SUPPLEMENT_LINES} 条 / ${MAX_SUPPLEMENT_CHARS} 字），请先删掉旧的再教。`;
const NOT_UNIQUE_MESSAGE = '找不到唯一对应的原规则，请核对后再说一次。';
const SKIP_MESSAGE = '原话没有需要写入的新约定；若指代不清，请说明具体希望以后怎样接话。';
const DUPLICATE_MESSAGE = '补全里已有这个约定。';
const charLen = (s) => Array.from(String(s ?? '')).length;
/** 去掉控制字符（保留换行，调用方负责按行切分） */
function stripControls(raw) {
    return String(raw ?? '')
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}
/** 文本 → 清洗后的非空行数组（逐行 trim、压缩连续空白、丢空行） */
export function cleanSupplementLines(raw) {
    return stripControls(raw)
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
}
/** 文本 → 单行（append / edit 的 content 规范成单行） */
export function cleanSupplementSingleLine(raw) {
    return cleanSupplementLines(raw).join(' ');
}
/** 文本 → 规范化的多行文本（LF、无空行、无尾随换行） */
export function normalizeSupplementText(raw) {
    return cleanSupplementLines(raw).join('\n');
}
/**
 * 校验 personaId 是否原样安全：拒空、拒 `..`、拒路径分隔符/Windows 保留字符、
 * 拒首尾点或空白、拒超长。返回规范化后的 id；非法抛错。
 */
export function assertSafePersonaId(id) {
    const s = String(id ?? '');
    if (!s || s.length > 60)
        throw new Error('非法的 personaId');
    if (s === '.' || s === '..' || s.includes('..'))
        throw new Error('非法的 personaId');
    if (/[\/\\<>:"|?*\u0000-\u001f]/.test(s))
        throw new Error('非法的 personaId');
    if (/^[\s.]|[\s.]$/.test(s))
        throw new Error('非法的 personaId');
    return s;
}
export function isSafePersonaId(id) {
    try {
        assertSafePersonaId(id);
        return true;
    }
    catch {
        return false;
    }
}
function limitError() {
    return { ok: false, reason: 'limit', message: LIMIT_MESSAGE };
}
/** 限额校验：行数 / 单行长度 / 总字数（codepoint 口径） */
export function checkSupplementLimits(text) {
    const lines = String(text ?? '').split('\n').filter(Boolean);
    if (lines.length > MAX_SUPPLEMENT_LINES)
        return limitError();
    for (const line of lines) {
        if (charLen(line) > MAX_SUPPLEMENT_LINE_CHARS)
            return limitError();
    }
    if (charLen(lines.join('\n')) > MAX_SUPPLEMENT_CHARS)
        return limitError();
    return { ok: true };
}
/**
 * 行级六动作（纯函数，不读写磁盘）。
 *
 * @returns {{ok:boolean, changed?:boolean, text?:string, message?:string, reason?:string}}
 */
export function applyLineAction(currentText, { action, content = '', previous = '' } = {}) {
    const current = normalizeSupplementText(currentText);
    const lines = current ? current.split('\n') : [];
    if (!SUPPLEMENT_ACTIONS.includes(action)) {
        return { ok: false, reason: 'bad_action', message: '未知的动作，未写入。' };
    }
    if (action === 'skip') {
        return { ok: true, changed: false, text: current, message: SKIP_MESSAGE };
    }
    if (action === 'clear') {
        const changed = current !== '';
        return {
            ok: true,
            changed,
            text: '',
            message: changed ? '已清空当前补全。' : '补全已经是空的。',
        };
    }
    if (action === 'append') {
        const line = cleanSupplementSingleLine(content);
        if (!line)
            return { ok: false, reason: 'empty_content', message: '要补充什么？内容不能为空。' };
        if (lines.includes(line)) {
            return { ok: true, changed: false, text: current, message: DUPLICATE_MESSAGE };
        }
        const next = [...lines, line].join('\n');
        const lim = checkSupplementLimits(next);
        if (!lim.ok)
            return lim;
        return { ok: true, changed: true, text: next, message: '' };
    }
    if (action === 'edit' || action === 'remove') {
        const prev = cleanSupplementSingleLine(previous);
        if (!prev)
            return { ok: false, reason: 'not_unique', message: NOT_UNIQUE_MESSAGE };
        const hits = [];
        lines.forEach((l, i) => { if (l === prev)
            hits.push(i); });
        if (hits.length !== 1)
            return { ok: false, reason: 'not_unique', message: NOT_UNIQUE_MESSAGE };
        const idx = hits[0];
        if (action === 'remove') {
            const rest = lines.filter((_, i) => i !== idx);
            return { ok: true, changed: true, text: rest.join('\n'), message: '' };
        }
        const line = cleanSupplementSingleLine(content);
        if (!line)
            return { ok: false, reason: 'empty_content', message: '要改成什么？内容不能为空。' };
        const rest = [...lines];
        rest[idx] = line;
        const next = rest.join('\n');
        const lim = checkSupplementLimits(next);
        if (!lim.ok)
            return lim;
        return { ok: true, changed: next !== current, text: next, message: next === current ? DUPLICATE_MESSAGE : '' };
    }
    if (action === 'replace') {
        const next = normalizeSupplementText(content);
        if (!next)
            return { ok: false, reason: 'empty_content', message: '内容不能为空；要清空请用 clear。' };
        const lim = checkSupplementLimits(next);
        if (!lim.ok)
            return lim;
        return { ok: true, changed: next !== current, text: next, message: '' };
    }
    return { ok: false, reason: 'bad_action', message: '未知的动作，未写入。' };
}
/**
 * 注入块文本（纯函数）。
 *
 * 返回字符串数组（可能 0~2 项）：全局补全块在前，本群补全块在后；
 * 本群行与全局行逐字相同的会被去重；非群聊不渲染本群块。
 */
export function formatSupplementBlocks({ supplement = '', group = '', kind = '' } = {}) {
    const globalLines = cleanSupplementLines(supplement);
    const out = [];
    if (globalLines.length) {
        out.push(`【人格补全（主人教过的长期约定）】\n${globalLines.map((l) => `· ${l}`).join('\n')}`);
    }
    if (kind === 'group') {
        const seen = new Set(globalLines);
        const groupLines = cleanSupplementLines(group).filter((l) => !seen.has(l));
        if (groupLines.length) {
            out.push(`【本群人格补全】\n${groupLines.map((l) => `· ${l}`).join('\n')}`);
        }
    }
    return out;
}
const scopeKeyOf = (e) => `${e.personaId}\u0000${e.scope}\u0000${e.scope === 'group' ? e.chatId : ''}`;
/**
 * 创建补全存储。
 *
 * @param {object} o
 * @param {string|(() => string)} o.dataDir 数据目录（与 config.dataDir 同口径）
 * @param {() => number} [o.now]
 * @param {(msg:string)=>void} [o.log]
 */
export function createPersonaSupplementStore({ dataDir, now = () => Date.now(), log = () => { } } = {}) {
    const dataRoot = typeof dataDir === 'function' ? dataDir : () => String(dataDir ?? '');
    const baseDir = () => join(dataRoot(), 'personas', '.supplements');
    const historyFile = () => join(dataRoot(), 'personas', '.supplements-history.json');
    function filePathOf(personaId, scope = 'persona', chatId = '') {
        const pid = assertSafePersonaId(personaId);
        if (!SUPPLEMENT_SCOPES.includes(scope))
            throw new Error('非法的 scope');
        if (scope === 'persona')
            return join(baseDir(), `${pid}.md`);
        const cid = String(chatId ?? '');
        if (!cid)
            throw new Error('群补全缺少 chatId');
        const hash = createHash('sha256').update(cid, 'utf8').digest('hex');
        return join(baseDir(), pid, 'groups', `${hash}.md`);
    }
    function readRaw(file) {
        try {
            return fs.readFileSync(file, 'utf8');
        }
        catch (e) {
            if (e?.code !== 'ENOENT')
                log(`读取人格补全失败：${e?.message ?? e}`);
            return '';
        }
    }
    function writeText(file, text) {
        const normalized = normalizeSupplementText(text);
        if (!normalized) {
            try {
                fs.rmSync(file, { force: true });
            }
            catch (e) {
                log(`删除空人格补全失败：${e?.message ?? e}`);
            }
            return;
        }
        writeFileAtomic(file, `${normalized}\n`);
    }
    function readHistory() {
        try {
            const raw = fs.readFileSync(historyFile(), 'utf8');
            const j = JSON.parse(raw);
            return Array.isArray(j) ? j : [];
        }
        catch {
            return [];
        }
    }
    function writeHistory(list) {
        writeFileAtomic(historyFile(), `${JSON.stringify(list, null, 2)}\n`);
    }
    function pushHistory(entry) {
        const list = readHistory();
        list.push(entry);
        /** 每 scope 保留最近 N 条（从新到旧计数再翻回正序） */
        const out = [];
        const counts = new Map();
        for (let i = list.length - 1; i >= 0; i -= 1) {
            const key = scopeKeyOf(list[i]);
            const n = counts.get(key) || 0;
            if (n < SUPPLEMENT_HISTORY_MAX) {
                out.push(list[i]);
                counts.set(key, n + 1);
            }
        }
        out.reverse();
        writeHistory(out);
    }
    function read(personaId, { scope = 'persona', chatId = '' } = {}) {
        try {
            const file = filePathOf(personaId, scope, chatId);
            return normalizeSupplementText(readRaw(file));
        }
        catch {
            return '';
        }
    }
    function readAll(personaId, chatId = '') {
        return {
            supplement: read(personaId, { scope: 'persona' }),
            group: chatId ? read(personaId, { scope: 'group', chatId }) : '',
        };
    }
    function successMessage(action, scope) {
        const who = scope === 'group' ? '本群的补全' : '当前人格的补全';
        if (action === 'clear')
            return `已清空${scope === 'group' ? '本群的补全' : '当前人格的补全'}。`;
        return `已更新${who}，下轮生效。`;
    }
    /**
     * 执行一次写入动作（含限额、并发 expectedBefore、历史、原子写）。
     */
    function apply({ personaId, scope = 'persona', chatId = '', action, content = '', previous = '', expectedBefore, actor = '', at, } = {}) {
        if (!SUPPLEMENT_SCOPES.includes(scope)) {
            return { ok: false, changed: false, action, scope, reason: 'bad_scope', message: '非法的 scope。' };
        }
        let file;
        try {
            file = filePathOf(personaId, scope, chatId);
        }
        catch {
            return { ok: false, changed: false, action, scope, reason: 'invalid_id', message: '非法的 personaId。' };
        }
        const current = normalizeSupplementText(readRaw(file));
        /** 非 append 的并发复核：调用方记录抽取开始时的文本，写前若变了则失败 */
        if (action !== 'append' && expectedBefore !== undefined && expectedBefore !== null) {
            if (current !== normalizeSupplementText(expectedBefore)) {
                return {
                    ok: false, changed: false, action, scope, reason: 'stale',
                    message: '这份补全刚刚更新过，请按当前内容重试。',
                };
            }
        }
        const r = applyLineAction(current, { action, content, previous });
        if (!r.ok) {
            return { ok: false, changed: false, action, scope, reason: r.reason, message: r.message };
        }
        if (action === 'skip' || !r.changed) {
            return {
                ok: true, changed: false, action, scope, text: current,
                message: r.message || (action === 'skip' ? SKIP_MESSAGE : DUPLICATE_MESSAGE),
            };
        }
        const before = current;
        const after = normalizeSupplementText(r.text);
        pushHistory({
            at: Number(at) || now(),
            personaId,
            scope,
            chatId: scope === 'group' ? String(chatId) : '',
            action,
            actor: String(actor || ''),
            before,
            after,
        });
        writeText(file, after);
        return {
            ok: true, changed: true, action, scope, text: after,
            message: successMessage(action, scope),
        };
    }
    /**
     * 撤销当前 scope 最近一条历史，恢复其 before；该条历史随即弹出，连续 undo 可继续往前恢复。
     */
    function undo({ personaId, scope = 'persona', chatId = '' } = {}) {
        if (!SUPPLEMENT_SCOPES.includes(scope)) {
            return { ok: false, restored: false, reason: 'bad_scope', message: '非法的 scope。' };
        }
        let file;
        try {
            file = filePathOf(personaId, scope, chatId);
        }
        catch {
            return { ok: false, restored: false, reason: 'invalid_id', message: '非法的 personaId。' };
        }
        const list = readHistory();
        const key = scopeKeyOf({ personaId, scope, chatId: scope === 'group' ? String(chatId) : '' });
        let idx = -1;
        for (let i = list.length - 1; i >= 0; i -= 1) {
            if (scopeKeyOf(list[i]) === key) {
                idx = i;
                break;
            }
        }
        if (idx < 0)
            return { ok: false, restored: false, message: '没有可撤销的记录。' };
        const entry = list[idx];
        list.splice(idx, 1);
        writeHistory(list);
        writeText(file, entry.before);
        return {
            ok: true,
            restored: true,
            before: normalizeSupplementText(entry.before),
            after: normalizeSupplementText(entry.before),
            action: entry.action,
            message: '已撤销上一次修改。',
        };
    }
    return {
        baseDir,
        historyFile,
        filePathOf,
        read,
        readAll,
        apply,
        undo,
        history(personaId, { scope = 'persona', chatId = '' } = {}) {
            const key = scopeKeyOf({ personaId, scope, chatId: scope === 'group' ? String(chatId) : '' });
            return readHistory().filter((e) => scopeKeyOf(e) === key);
        },
    };
}
