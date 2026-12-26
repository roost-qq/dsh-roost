/**
 * `cordis.patch.yml` 受管块同步（方案 §3.2 / 实施阶段 1.2）。
 *
 * 方案 L 定稿：受管块里**零令牌明文、零 `!!js`、零 YAML tag**。
 * `command` 一律指向宿主自带的 `src/ext-launcher.mjs`，真 server 的命令与
 * 参数由 launcher 从扩展清单读；`env` 只允许三个引用名 / 宿主参数。
 * `secrets/` 注入与令牌轮换属 3.2，本文件不碰。
 *
 * 保守开关：默认只 `render()` 出片段交给用户「一键复制」；只有显式
 * `apply: true` 才写宿主 profile 文件。最坏情况应止于手动。
 *
 * 零依赖说明：本仓没有 YAML 解析器，`assertManagedShape()` 只校验**本模板
 * 生成的固定形状**（缩进、必需键、白名单 env 键、无标签 / 无模板插值），
 * 不是通用 YAML 解析。扩展仓的内容永远不进这个模板，所以这个子集够用。
 *
 * 受管块重绘只替换本仓生成的 `- insert:` mcp 段与空块占位注释；受管块内由
 * DSH 设置页或用户写入的其它条目/注释在重绘时逐行原样保留（#229）。
 */
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, loadConfig } from './config.js';
import { findProfileDir } from './update.js';
import { redactText } from './redact.js';
import { retryFileBusy, tmpNameOf, writeFileAtomic } from './atomic.js';
export const BLOCK_BEGIN = '# >>> dsh-roost managed extensions (do not edit) >>>';
export const BLOCK_END = '# <<< dsh-roost managed extensions <<<';
/**
 * 受管块里允许出现的 env 键。
 *
 * `ROOST_DEPS_DIR` 是宿主级的共享依赖目录（`<dataDir>/deps`）：扩展能直接
 * 看到 ffmpeg 在不在，不必为「问一句有没有」多发一次 HTTP。装和校验仍然
 * 归宿主（面板 op `sharedDeps.install`），扩展只读这个路径。
 */
export const ALLOWED_ENV_KEYS = ['ROOST_API_URL', 'ROOST_EXT_ID', 'ROOST_LAUNCHER_DIR', 'ROOST_DEPS_DIR'];
export const MCP_CLIENT_PKG = '@deepseek-ai/dsh-mcp-client';
const SRC_DIR = dirname(fileURLToPath(import.meta.url));
const ROOST_DIR = dirname(SRC_DIR);
export function launcherPath() {
    return join(SRC_DIR, 'ext-launcher.mjs');
}
/** YAML 单引号标量：单引号双写，换行不允许（路径里出现换行本身就是异常）。 */
function q(v) {
    const s = String(v);
    if (/[\r\n]/.test(s))
        throw new Error('值里不许有换行');
    return `'${s.replace(/'/g, "''")}'`;
}
/**
 * 生成一条 MCP 条目。只吃宿主侧的 id 与路径，扩展清单里的 `command` / `args`
 * **一概不读** —— 扩展仓永远不能指定被 spawn 的可执行文件。
 */
export function renderEntry(id, { apiUrl, dir, roostDir = ROOST_DIR, depsDir = null } = {}) {
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(id))
        throw new Error(`扩展 id 不合法：${id}`);
    // 路径统一正斜杠：Windows 的 fs / Node 都认，且与方案 §3.2 的
    // `<roost>/src/ext-launcher.mjs` 写法一致，避免 YAML 里出现反斜杠歧义。
    const norm = (p) => String(p).replace(/\\/g, '/');
    const launcher = norm(join(roostDir, 'src', 'ext-launcher.mjs'));
    const lines = [
        `    - id: mcp-${id}`,
        `      name: '${MCP_CLIENT_PKG}'`,
        `      config:`,
        `        serverName: ${id}`,
        `        transport: stdio`,
        `        command: node`,
        `        args: [${q(launcher)}]`,
        `        env:`,
        `          ROOST_API_URL: ${q(apiUrl)}`,
        `          ROOST_EXT_ID: ${q(id)}`,
        `          ROOST_LAUNCHER_DIR: ${q(norm(dir))}`,
        `          ROOST_DEPS_DIR: ${q(norm(depsDir || join(dir, 'deps')))}`,
        `        failOnStartupError: false`,
    ];
    return lines.join('\n');
}
export function renderBlock(ids, opts = {}) {
    /** 重复 id 只写一次：旧块解析失败/调用方传重时不能静默写出重复条目。 */
    const unique = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)))];
    const body = unique.length
        ? ['- insert:', ...unique.map((id) => renderEntry(id, opts))].join('\n')
        : '# (暂无已装扩展)';
    return `${BLOCK_BEGIN}\n${body}\n${BLOCK_END}`;
}
/** 统一换行：CRLF / 单独 CR 一律转 LF（Windows 写出的 cordis.patch.yml 常见 CRLF）。 */
function normalizeEol(text) {
    return String(text ?? '').replace(/\r\n?/g, '\n');
}
/** 拒绝任何表达式 / 标签 / 模板插值；这是方案 L 的硬约束。 */
export function rejectExpressions(text) {
    const hits = [];
    // 双感叹号（!!js）与单感叹号本地 tag（command: !js ...）都要挡。
    if (/!![A-Za-z]/.test(text) || /:\s+![A-Za-z!]/.test(text))
        hits.push('YAML tag / !!js 表达式');
    if (/\$\{/.test(text))
        hits.push('${...} 模板插值');
    if (/\t/.test(text))
        hits.push('tab 缩进（YAML 不允许）');
    return hits;
}
const MAP_LINE_RE = /^([A-Za-z_][\w.-]*):(?:\s+(.*))?$/;
const SEQ_LINE_RE = /^-(?:\s+(.*))?$/;
const REQUIRED_MANAGED_KEYS = [
    'top:name', 'cfg:serverName', 'cfg:transport', 'cfg:command', 'cfg:args', 'cfg:env', 'cfg:failOnStartupError',
];
const isBlankLine = (l) => l.trim() === '';
const isCommentLine = (l) => l.trimStart().startsWith('#');
const indentOfLine = (l) => l.length - l.trimStart().length;
/** 去掉引号内内容后检测锚点/别名（保守拒绝，不猜语义）。 */
function hasAnchorOrAlias(line) {
    const unquoted = line.replace(/'(?:[^']|'')*'/g, '').replace(/"(?:[^"\\]|\\.)*"/g, '');
    return /(^|\s)[&*][A-Za-z0-9_]/.test(unquoted);
}
/** 值形态保守检查：块标量、跨行 flow 集合都不安全。 */
function blockValueProblem(value) {
    const v = value.replace(/\s+#.*$/, '').trim();
    if (/^[|>]/.test(v))
        return '块标量无法安全判定';
    if (/^[\[{]/.test(v) && !/[\]}]\s*$/.test(v))
        return '跨行 flow 集合无法安全判定';
    return '';
}
/** 分类一行：序列项 / 映射键；不是可判定块行返回 null。 */
function classifyBlockLine(trimmed) {
    const seq = SEQ_LINE_RE.exec(trimmed);
    if (seq) {
        const after = String(seq[1] ?? '').trim();
        const mp = after ? MAP_LINE_RE.exec(after) : null;
        return {
            kind: 'seq',
            inlineMap: Boolean(mp),
            endsColon: Boolean(mp && !mp[2]),
            value: mp ? String(mp[2] ?? '') : '',
        };
    }
    const mp = MAP_LINE_RE.exec(trimmed);
    if (!mp)
        return null;
    return { kind: 'map', inlineMap: false, endsColon: !mp[2], value: String(mp[2] ?? '') };
}
/** 同缩进层必须是同一容器类型；跨类型（序列项/映射键混排）一律判损坏。 */
function checkSameLevel(st, kind, indent, lineNo) {
    const top = st.stack[st.stack.length - 1];
    if (!top || top.indent !== indent) {
        st.problems.push(`第${lineNo}行：缩进 ${indent} 无父容器`);
        return;
    }
    if (top.kind !== kind)
        st.problems.push(`第${lineNo}行：同缩进 ${indent} 处序列项/映射键混排或结构损坏`);
}
/** 缩进加深：上一行必须能带子块；序列项内映射键必须对齐到 +2。 */
function pushNestedBlock(st, prev, cur, lineNo) {
    const canChild = prev.kind === 'seq' ? prev.inlineMap : prev.endsColon;
    if (!canChild) {
        st.problems.push(`第${lineNo}行：缩进 ${cur.indent} 突然加深，上一行不是可带子块的键/条目`);
    }
    else if (prev.kind === 'seq' && prev.inlineMap && !prev.endsColon && cur.indent !== prev.indent + 2) {
        st.problems.push(`第${lineNo}行：序列项内映射键缩进 ${cur.indent} 应为父条目缩进 +2`);
    }
    st.stack.push({ indent: cur.indent, kind: cur.kind });
}
/** 缩进回退：必须落到某个已打开父容器的缩进层。 */
function popToIndent(st, cur, lineNo) {
    while (st.stack.length && st.stack[st.stack.length - 1].indent > cur.indent)
        st.stack.pop();
    const top = st.stack[st.stack.length - 1];
    if (top && top.indent === cur.indent) {
        checkSameLevel(st, cur.kind, cur.indent, lineNo);
        return;
    }
    if (st.stack.length || cur.indent !== 0) {
        st.problems.push(`第${lineNo}行：缩进 ${cur.indent} 与任何已打开父容器不匹配`);
    }
    st.stack.push({ indent: cur.indent, kind: cur.kind });
}
/** 按缩进栈推进一行，检查父容器是否存在、缩进是否合法。 */
function stepBlockStack(st, cur, lineNo) {
    const prev = st.prev;
    if (!prev) {
        if (cur.indent !== 0)
            st.problems.push(`第${lineNo}行：顶层缩进 ${cur.indent} 无父容器`);
        st.stack.push({ indent: cur.indent, kind: cur.kind });
        return;
    }
    if (cur.indent > prev.indent)
        pushNestedBlock(st, prev, cur, lineNo);
    else if (cur.indent < prev.indent)
        popToIndent(st, cur, lineNo);
    else
        checkSameLevel(st, cur.kind, cur.indent, lineNo);
}
/** 检查一行并返回分类结果（空行/注释/无法判定返回 null）。 */
function inspectBlockLine(st, raw, lineNo) {
    if (isBlankLine(raw) || isCommentLine(raw))
        return null;
    const indent = indentOfLine(raw);
    const trimmed = raw.trim();
    if (raw.slice(0, indent).includes('\t')) {
        st.problems.push(`第${lineNo}行：tab 缩进`);
        return null;
    }
    if (/^(---|\.\.\.)(\s|$)/.test(trimmed)) {
        st.problems.push(`第${lineNo}行：出现多文档分隔符，无法安全判定`);
        return null;
    }
    if (hasAnchorOrAlias(trimmed))
        st.problems.push(`第${lineNo}行：锚点/别名无法安全判定`);
    const cur = classifyBlockLine(trimmed);
    if (!cur) {
        st.problems.push(`第${lineNo}行：无法判定的块内行`);
        return null;
    }
    const badValue = blockValueProblem(cur.value);
    if (badValue)
        st.problems.push(`第${lineNo}行：${badValue}`);
    cur.indent = indent;
    return cur;
}
/**
 * 保守的块结构校验（无 YAML parser 依赖）：维护缩进容器栈，检查每个序列项/
 * 映射键都必须挂在已打开的父容器下，能发现悬空缩进、父级缺失、同缩进混排、
 * 多文档分隔符、跨行 flow、块标量、锚点/别名等无法安全判定的形态。
 */
function checkBlockStructure(text) {
    const st = { stack: [], problems: [], prev: null };
    const lines = String(text || '').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
        const raw = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i];
        const cur = inspectBlockLine(st, raw, i + 1);
        if (!cur)
            continue;
        stepBlockStack(st, cur, i + 1);
        st.prev = cur;
    }
    return st.problems;
}
/** 候选受管条目：必须带 roost 生成的 mcp-client 名或 ROOST_* env 标记，避免误伤用户自建 mcp-* 条目。 */
function isManagedEntryCandidate(entryLines) {
    return entryLines.some((l) => /^      name:\s*'@deepseek-ai\/dsh-mcp-client'\s*$/.test(l))
        || entryLines.some((l) => /^          ROOST_(?:API_URL|EXT_ID):/.test(l));
}
/** 校验 env 行缩进与白名单键。 */
function validateEntryEnv(id, body) {
    const problems = [];
    const envIdx = body.findIndex((l) => /^ {8}env:/.test(l));
    for (const l of body.filter((x) => /^ {10}[A-Za-z_][\w-]*:/.test(x))) {
        const key = l.trim().split(':')[0];
        if (envIdx < 0 || body.indexOf(l) < envIdx)
            problems.push(`${id}: env 缩进不对`);
        if (!ALLOWED_ENV_KEYS.includes(key))
            problems.push(`${id}: env 键 ${key} 不在白名单`);
    }
    return problems;
}
/** 校验一条受管条目的必需键与 env 白名单。 */
function validateManagedEntry(id, entryLines) {
    const body = entryLines.slice(1);
    const keyOf = (l) => l.trim().split(':')[0];
    const topKeys = body.filter((l) => /^ {6}[A-Za-z_][\w-]*:/.test(l)).map(keyOf);
    const cfgKeys = body.filter((l) => /^ {8}[A-Za-z_][\w-]*:/.test(l)).map(keyOf);
    const envKeys = body.filter((l) => /^ {10}[A-Za-z_][\w-]*:/.test(l)).map(keyOf);
    const keys = new Set([
        ...topKeys.map((k) => `top:${k}`),
        ...cfgKeys.map((k) => `cfg:${k}`),
        ...envKeys.map((k) => `env:${k}`),
    ]);
    const problems = validateEntryEnv(id, body);
    for (const k of REQUIRED_MANAGED_KEYS)
        if (!keys.has(k))
            problems.push(`mcp-${id}: 缺 ${k}`);
    for (const k of ALLOWED_ENV_KEYS)
        if (!keys.has(`env:${k}`))
            problems.push(`mcp-${id}: env 缺 ${k}`);
    return problems;
}
/** 从条目起始行收集到下一个同/更浅缩进的非注释非空行。 */
function collectEntryLines(lines, start) {
    const entryLines = [lines[start]];
    let j = start + 1;
    while (j < lines.length) {
        const l = lines[j];
        if (isBlankLine(l) || isCommentLine(l) || indentOfLine(l) > 4) {
            entryLines.push(l);
            j += 1;
            continue;
        }
        break;
    }
    return { entryLines, next: j };
}
/**
 * 轻量结构校验：每条受管条目必须有 id / name / config 四件套，
 * env 下只允许白名单键；并对整个块做保守结构校验（悬空缩进/父级缺失）。
 * 返回解析出的 id 列表，供幂等比对。
 */
export function assertManagedShape(block) {
    const text = normalizeEol(block);
    const problems = rejectExpressions(text);
    problems.push(...checkBlockStructure(text));
    const lines = text.split('\n');
    const ids = [];
    const seen = new Set();
    let sawInsert = false;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === '- insert:') {
            sawInsert = true;
            i += 1;
            continue;
        }
        const m = /^    - id: mcp-([a-z][a-z0-9-]{1,31})\s*$/.exec(line);
        if (!m) {
            i += 1;
            continue;
        }
        const { entryLines, next } = collectEntryLines(lines, i);
        i = next;
        if (!isManagedEntryCandidate(entryLines))
            continue;
        if (seen.has(m[1])) {
            problems.push(`重复的受管条目 id：mcp-${m[1]}`);
            continue;
        }
        seen.add(m[1]);
        ids.push(m[1]);
        problems.push(...validateManagedEntry(m[1], entryLines));
    }
    if (ids.length && !sawInsert)
        problems.push('缺 - insert:');
    return { ok: problems.length === 0, problems, ids };
}
/**
 * 是否是 roost 自己 renderEntry 生成的条目（而不是用户自建 mcp-* 条目）。
 * 逐行按固定模板核对；含空行/注释或任何改动的条目一律不认作受管，
 * 交给外来内容原样保留。
 */
function isRoostManagedEntry(lines) {
    const head = /^ {4}- id: mcp-([a-z][a-z0-9-]{1,31})\s*$/.exec(lines[0] || '');
    if (!head || lines.length !== 13)
        return false;
    const id = head[1];
    const patterns = [
        /^ {6}name: '@deepseek-ai\/dsh-mcp-client'$/,
        /^ {6}config:$/,
        new RegExp(`^ {8}serverName: ${id}$`),
        /^ {8}transport: stdio$/,
        /^ {8}command: node$/,
        /^ {8}args: \['.*ext-launcher\.mjs'\]$/,
        /^ {8}env:$/,
        /^ {10}ROOST_API_URL: '[^']+'$/,
        new RegExp(`^ {10}ROOST_EXT_ID: '${id}'$`),
        /^ {10}ROOST_LAUNCHER_DIR: '[^']+'$/,
        /^ {10}ROOST_DEPS_DIR: '[^']+'$/,
        /^ {8}failOnStartupError: false$/,
    ];
    return patterns.every((re, i) => re.test(lines[i + 1]));
}
/** 下一个非空行下标（用于判断空行属于条目内部还是条目间分隔）。 */
function nextNonBlank(lines, from) {
    let i = from;
    while (i < lines.length && isBlankLine(lines[i]))
        i += 1;
    return i;
}
/** 条目后续行是否仍属于该条目（更深缩进、内部空行或条目内注释）。 */
function continuesEntry(chunk, idx, childIndent) {
    const cur = chunk[idx];
    if (isBlankLine(cur)) {
        const nxt = nextNonBlank(chunk, idx + 1);
        return nxt < chunk.length && indentOfLine(chunk[nxt]) > childIndent;
    }
    return indentOfLine(cur) > childIndent;
}
/** 校验 - insert: 组内一条子项的起始行形状。 */
function assertGroupEntryLine(l, childIndent) {
    if (indentOfLine(l) !== childIndent)
        throw new Error('受管块内 - insert: 缩进异常，拒绝改文件');
    if (!/^-(?:\s|$)/.test(l.trim()))
        throw new Error('受管块内 - insert: 下出现无法判定的条目，拒绝改文件');
}
/** 把一个顶层 - insert: 组的子行拆成条目区间。 */
function collectGroupEntries(chunk, childIndent) {
    const entries = [];
    let idx = 1;
    while (idx < chunk.length) {
        const l = chunk[idx];
        if (isBlankLine(l) || isCommentLine(l)) {
            idx += 1;
            continue;
        }
        assertGroupEntryLine(l, childIndent);
        const start = idx;
        idx += 1;
        while (idx < chunk.length && continuesEntry(chunk, idx, childIndent))
            idx += 1;
        entries.push({ start, end: idx });
    }
    return entries;
}
/** - insert: 组内子项的最小缩进；没有子项返回 -1（用户空组原样保留）。 */
function minChildIndent(chunk) {
    let min = Infinity;
    for (const l of chunk.slice(1)) {
        if (!isBlankLine(l) && !isCommentLine(l))
            min = Math.min(min, indentOfLine(l));
    }
    return Number.isFinite(min) ? min : -1;
}
/**
 * 处理一个顶层 - insert: 组：只剔除 roost 生成条目，保留用户独立结构。
 * roost 条目全部移除且没有其它外来条目时连同组头一起移除；注释行永远保留。
 */
function processInsertGroup(chunk) {
    const childIndent = minChildIndent(chunk);
    if (childIndent < 0)
        return chunk;
    const drop = new Set();
    let preserved = 0;
    for (const e of collectGroupEntries(chunk, childIndent)) {
        if (isRoostManagedEntry(chunk.slice(e.start, e.end))) {
            for (let k = e.start; k < e.end; k += 1)
                drop.add(k);
        }
        else
            preserved += 1;
    }
    if (preserved === 0)
        drop.add(0);
    const out = chunk.filter((_, k) => !drop.has(k));
    return preserved === 0 ? out.filter((l) => isCommentLine(l)) : out;
}
/** 顶层块起始行对应的区间结束下标（吞掉其后的空行/注释/更深缩进行）。 */
function chunkEnd(lines, start) {
    let end = start + 1;
    while (end < lines.length) {
        const l = lines[end];
        if (isBlankLine(l) || isCommentLine(l) || indentOfLine(l) > 0) {
            end += 1;
            continue;
        }
        break;
    }
    return end;
}
/** 校验顶层行：必须是顶格序列项。 */
function assertTopLevelLine(line) {
    if (indentOfLine(line) !== 0)
        throw new Error('受管块内出现无顶层父项的缩进行，拒绝改文件');
    if (!/^-(?:\s|$)/.test(line.trim()))
        throw new Error('受管块内出现无法判定的顶层内容，拒绝改文件');
}
/** 收掉整体首尾空行（不碰内部空行与注释）。 */
function trimOuterBlankLines(lines) {
    let a = 0;
    let b = lines.length;
    while (a < b && lines[a].trim() === '')
        a += 1;
    while (b > a && lines[b - 1].trim() === '')
        b -= 1;
    return lines.slice(a, b);
}
/**
 * 从旧受管块内部（两标记之间）挑出「非本仓生成」的内容。
 *
 * 按块结构切分而非「见 - insert: 就删父行」：
 *  - 顶层 - insert: 组逐个处理，只有 roost 固定模板生成的条目被移除；
 *    用户/外来的独立 - insert: 组（无论子项是否 mcp-*）连父行原样保留；
 *  - 顶层 - id: ... 条目与注释、空行、内部嵌套逐字节保留；
 *  - 空块占位注释收掉；
 *  - 无法判定的形态（异常缩进、非顶层序列项等）直接抛错拒绝改文件。
 */
function extractForeignContent(inner) {
    const lines = normalizeEol(inner).split('\n');
    const kept = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === '# (暂无已装扩展)') {
            i += 1;
            continue;
        }
        if (isBlankLine(line) || isCommentLine(line)) {
            kept.push(line);
            i += 1;
            continue;
        }
        assertTopLevelLine(line);
        const end = chunkEnd(lines, i);
        const chunk = lines.slice(i, end);
        const isInsert = /^- insert:(?:\s+#.*)?\s*$/.test(line.trim());
        kept.push(...(isInsert ? processInsertGroup(chunk) : chunk));
        i = end;
    }
    return trimOuterBlankLines(kept).join('\n');
}
/** 解析受管块标记范围；标记不成对/重复/顺序颠倒时抛错拒绝改文件。 */
function managedBlockRange(original) {
    const beginCount = original.split(BLOCK_BEGIN).length - 1;
    const endCount = original.split(BLOCK_END).length - 1;
    if (beginCount !== endCount || beginCount > 1) {
        // 用户在手写注释里抄了完整标记时，indexOf 会落在注释处，认不准就别改。
        throw new Error('受管块起止标记不成对或重复，拒绝改文件');
    }
    if (!beginCount)
        return null;
    const i = original.indexOf(BLOCK_BEGIN);
    const j = original.indexOf(BLOCK_END);
    if (j < i)
        throw new Error('受管块标记顺序颠倒，拒绝改文件');
    return { i, j };
}
/** 合并结果块结构校验：失败抛错，交给调用方保持原文件/走回滚。 */
function assertMergedBlockValid(text) {
    const b0 = text.indexOf(BLOCK_BEGIN);
    const b1 = text.lastIndexOf(BLOCK_END);
    if (b0 < 0 || b1 < b0)
        throw new Error('受管块标记丢失，拒绝改文件');
    const problems = checkBlockStructure(text.slice(b0 + BLOCK_BEGIN.length, b1));
    if (problems.length)
        throw new Error(`受管块结构校验失败，拒绝改文件：${problems[0]}`);
}
/**
 * 把受管块换掉，用户手写的条目一律保留。只有一个标记时拒绝猜。
 * 块内 DSH 设置页追加的条目（如 `- id: llm-pi-ai`）放在新受管段之后、`BLOCK_END` 之前；
 * 无外来内容时输出与旧版整块替换逐字节一致。
 */
export function mergeManaged(original, block) {
    /** 统一按 LF 处理并输出：CRLF 旧块里的 `\r` 会让受管条目匹配失败，导致重复写入/卸载残留。 */
    const originalText = normalizeEol(original);
    const blockText = normalizeEol(block);
    const range = managedBlockRange(originalText);
    if (!range) {
        const sep = originalText.endsWith('\n') || !originalText ? '' : '\n';
        return `${originalText}${sep}\n${blockText}\n`;
    }
    const { i, j } = range;
    const head = originalText.slice(0, i);
    // 用户手改把 BEGIN 前面的换行删掉时，直接拼接会把注释粘在 YAML 值后面。
    const sep = head && !head.endsWith('\n') ? '\n' : '';
    const foreign = extractForeignContent(originalText.slice(i + BLOCK_BEGIN.length, j));
    // block 形如 `${BLOCK_BEGIN}\n<body>\n${BLOCK_END}`：切掉末尾的 BLOCK_END 前缀后接外来内容。
    const nextBlock = foreign
        ? `${blockText.slice(0, blockText.length - BLOCK_END.length)}${foreign}\n${BLOCK_END}`
        : blockText;
    assertMergedBlockValid(nextBlock);
    return `${head}${sep}${nextBlock}${originalText.slice(j + BLOCK_END.length)}`;
}
export function createExtPatch({ dir = dataDir(), profileDir = findProfileDir(SRC_DIR), apiUrl, port, 
/** 返回**当前实际监听端口**。运行期求值，不能在创建时算死。 */
getPort = null, roostDir = ROOST_DIR, 
/** 共享依赖目录（默认 `<dataDir>/deps`）；扩展只看不装 */
depsDir = null, log = () => { }, 
/** 测试用 fs 注入（默认 node:fs）；platform / sleep 透传给原子写与 busy 重试 */
fsImpl, platform, sleep, } = {}) {
    const f = fsImpl ? { ...fs, ...fsImpl } : fs;
    const retryOpts = {};
    if (platform !== undefined)
        retryOpts.platform = platform;
    if (sleep !== undefined)
        retryOpts.sleep = sleep;
    const file = join(profileDir, 'cordis.patch.yml');
    // 端口不硬编码：取 config.json 的 server.port（固定服务实际监听端口）。
    const cfgPort = port ?? (() => { try {
        return loadConfig()?.server?.port;
    }
    catch {
        return undefined;
    } })();
    /**
     * **每次渲染时**才定 URL。
     *
     * `config.json` 里的端口只是「想要的值」；被占时 `createInboundServer()` 会
     * 顺着 `candidates()` 往后漂（`server.js` 的 `EADDRINUSE` 分支），真正在听的是
     * `server.actualPort`。创建时算死就会把旧端口写进受管块，扩展连过去得到
     * **connection refused**（不是 401）—— 连接层就断了，`ext.auth_failed` 不会记、
     * 面板两个凭据状态都不会亮，表现是「装好了但一点反应都没有」。
     *
     * 优先级：显式 `apiUrl` > 运行期 `getPort()` > 配置端口 > 17321。
     */
    const resolveApiUrl = () => {
        if (apiUrl)
            return apiUrl;
        let p = cfgPort;
        try {
            const live = getPort?.();
            if (live)
                p = live;
        }
        catch { /* 取不到就退回配置值，不因此让安装失败 */ }
        return `http://127.0.0.1:${p || 17321}/v1`;
    };
    const opts = { dir, roostDir, depsDir: depsDir || join(dir, 'deps') };
    /** 默认不写盘：`render()` 返回片段，面板给「一键复制」。 */
    function render(ids, { apply = false } = {}) {
        const block = renderBlock(ids, { ...opts, apiUrl: resolveApiUrl() });
        const shape = assertManagedShape(block);
        if (!shape.ok)
            throw new Error(`受管块结构校验失败：${shape.problems.join('；')}`);
        const original = f.existsSync(file) ? f.readFileSync(file, 'utf8') : '';
        // 先做可能抛错的合并，再落备份：失败时不留半截备份文件。
        const next = mergeManaged(original, block);
        const result = { path: file, block, text: next, changed: next !== original, ids: shape.ids };
        if (!apply || !result.changed)
            return { ...result, written: false };
        // 备份：脱敏后落盘仅供人工查阅；程序回滚用内存里的原文，保证逐字节还原。
        const bak = `${file}.roost-bak-${Date.now()}`;
        f.writeFileSync(bak, redactText(original), 'utf8');
        /**
         * 每次唯一随机 tmp（`atomic` 风格命名）：固定 `${file}.tmp` 会被并发写者 /
         * 另一个进程 / 上次崩溃留下的垃圾互相覆盖。独占创建成功才拥有它，失败只清本次的。
         */
        const tmp = tmpNameOf(file);
        let created = false;
        try {
            const fd = f.openSync(tmp, 'wx');
            created = true;
            try {
                f.writeFileSync(fd, next, 'utf8');
            }
            finally {
                try {
                    f.closeSync(fd);
                }
                catch { }
            }
            const written = f.readFileSync(tmp, 'utf8');
            const begin = written.indexOf(BLOCK_BEGIN);
            const end = written.indexOf(BLOCK_END);
            if (begin < 0 || end < begin)
                throw new Error('写后受管块标记丢失');
            const check = assertManagedShape(written.slice(begin, end + BLOCK_END.length));
            if (!check.ok)
                throw new Error(`写后校验失败：${check.problems.join('；')}`);
            retryFileBusy(() => f.renameSync(tmp, file), retryOpts);
            return { ...result, written: true, backup: bak };
        }
        catch (e) {
            if (created) {
                try {
                    retryFileBusy(() => f.unlinkSync(tmp), retryOpts);
                }
                catch { }
            }
            let rolledBack = true;
            try {
                if (original)
                    writeFileAtomic(file, original, { fsImpl: f, platform, sleep, mkdir: false });
                else if (f.existsSync(file))
                    f.rmSync(file, { force: true });
            }
            catch (re) {
                rolledBack = false;
                log.warn?.(`受管块回滚失败：${re?.message || re}（原错误：${e?.message || e}）`);
            }
            log.warn?.(`受管块写入失败${rolledBack ? '，已回滚' : ''}：${e?.message || e}`);
            throw e;
        }
    }
    return { file, render };
}
