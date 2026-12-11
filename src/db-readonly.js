/**
 * 数据页的只读库视图（031）
 * ========================
 *
 * 面板一直没有「库里到底有什么」的入口：记忆页给的是**加工结果**（事实 / 摘要 /
 * TopK），用户看不到自己说过的那一句原文是怎么落盘的，出了问题也无从核对。
 * 这个模块只做一件事：把 `journal.sqlite` 的 `journal` 表按页翻出来看。
 *
 * ## 三条硬边界
 *
 * 1. **只读连接**。`readOnly: true`（同 `backup.ts` 的一致性快照、`ledger-read.ts`
 *    的账本读法）。面板是给人看的，不是编辑器——写入口一个都不给。
 * 2. **只认结构化参数，不认 SQL**。主人 2026-12-11 明确不要「任意 SQL 输入框」：
 *    那等于把整库交给浏览器，还得自己写一遍权限模型。这里所有值都走
 *    `db.prepare(sql).all(...params)` 绑定，SQL 文本里**永远不拼用户输入**。
 * 3. **表白名单只有 `journal`**。`journal_fts`（虚表，存的是切好的二元组）、
 *    `sqlite_master`（库结构）传进来一律拒——它们对用户没有意义，
 *    对攻击面却有意义。
 *
 * ## 为什么 `vec` 列不返回
 *
 * `vec` 是向量 BLOB（每行几千字节）。JSON 化会膨胀十倍，前端也用不上；
 * 更要紧的是 `JSON.stringify(Buffer)` 会退化成 `{"type":"Buffer","data":[…]}`，
 * 一条日记就能把响应撑到几十 KB。列清单里直接排除，不靠调用方记得。
 *
 * ## 为什么每请求新开连接
 *
 * 宿主那边 `journal` 是长连接 + WAL。这边再挂一个长连接，读事务会一直开着，
 * 写侧的 checkpoint 被拖住（Windows 上表现为 `-wal` 文件只涨不落）。所以
 * 一次请求一条连接，`finally` 里关掉；连接对象**不缓存**。
 */
/** 允许浏览的表。加表先问：它该不该出现在面板上？ */
export const ALLOWED_TABLES = ['journal'];
/**
 * 对外的列清单（顺序即表格列顺序）。
 *
 * 与 `journal.ts` 的建表语句保持同一套名字，但**不含 `vec`**（见文件头）。
 */
export const JOURNAL_COLUMNS = [
    'id', 'at', 'day', 'chat_id', 'sender', 'role', 'text', 'level', 'kind',
    'digest', 'keep_until', 'accessed', 'last_access', 'vec_model',
    'event_ids', 'evidence', 'invalid_at', 'superseded_by', 'status',
];
/** 列表里正文/出处的截断长度；点开一行再看全文 */
export const LIST_TEXT_MAX = 200;
/** 默认每页行数 */
const DEFAULT_LIMIT = 50;
/** 单页上限：再大就不是「翻一页」，是一次全表扫 */
const MAX_LIMIT = 200;
/** 导出上限：CSV 是给人打开看的，5,000 行已经远超「翻一遍」的量 */
export const EXPORT_MAX = 5000;
/** 拒绝对外的参数（不是库出错）。路由据此回 400 而不是 500 */
function refuse(message) {
    const e = new Error(message);
    e.code = 'DB_REFUSED';
    return e;
}
/** `node:sqlite` 在 Node 22.0~22.4 不存在（`backup.ts` 同一处注释），必须探测 */
function sqliteModule() {
    try {
        return typeof process.getBuiltinModule === 'function'
            ? process.getBuiltinModule('node:sqlite')
            : null;
    }
    catch {
        return null;
    }
}
/** 当前 Node 有没有 `node:sqlite`（没有就要给「不支持」的人话，而不是崩） */
export function sqliteAvailable() {
    return Boolean(sqliteModule()?.DatabaseSync);
}
/**
 * 只读打开一个库。
 *
 * **失败返回 null，不抛**：调用方要区分「库不存在 / 被占用 / Node 不支持」，
 * 抛异常会让每条路由各写一遍 try/catch，还容易漏成 500。
 *
 * @param {string} file 库文件绝对路径
 * @returns {any|null} DatabaseSync 实例；打不开就是 null
 */
export function openReadOnly(file) {
    try {
        const { DatabaseSync } = sqliteModule() || {};
        if (!DatabaseSync)
            return null;
        const p = String(file || '');
        if (!p)
            return null;
        return new DatabaseSync(p, { readOnly: true });
    }
    catch {
        return null;
    }
}
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function textOf(v) {
    return String(v ?? '').trim();
}
/** 日期只认 `YYYY-MM-DD`（`day` 列就是这个形状），别的当没填 */
function dayOf(v) {
    const s = textOf(v);
    return DAY_RE.test(s) ? s : '';
}
/**
 * 归一化筛选条件：**这里是唯一的入口**，`queryRows` / `countRows` / `exportRows`
 * 都先过它。表名与分页上限的校验只写一份，免得某条路径漏掉。
 *
 * 幂等：把已归一化的对象再传进来结果不变（路由要把生效的 `limit` 回给前端）。
 */
export function normalizeQuery(filters = {}) {
    const f = filters || {};
    const table = textOf(f.table) || 'journal';
    if (!ALLOWED_TABLES.includes(table)) {
        throw refuse(`表不在白名单：${table}（只允许 ${ALLOWED_TABLES.join(' / ')}）`);
    }
    let limit = Number(f.limit);
    if (!Number.isFinite(limit) || limit <= 0)
        limit = DEFAULT_LIMIT;
    limit = Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
    let offset = Number(f.offset);
    if (!Number.isFinite(offset) || offset < 0)
        offset = 0;
    return {
        table,
        dayFrom: dayOf(f.dayFrom),
        dayTo: dayOf(f.dayTo),
        chatId: textOf(f.chatId),
        kind: textOf(f.kind),
        q: textOf(f.q),
        limit,
        offset: Math.trunc(offset),
    };
}
/**
 * `LIKE` 的通配符转义。
 *
 * 不转义的话，用户搜 `100%` 会变成「前缀 100 的任意串」——不是注入（参数化挡住了），
 * 但语义错得让人以为「库里有别的东西」。
 */
function escapeLike(s) {
    return String(s).replace(/[\\%_]/g, (m) => '\\' + m);
}
/** WHERE 片段 + 绑定参数。**SQL 里只有 `?`，没有用户输入** */
function whereOf(f) {
    const parts = [];
    const params = [];
    if (f.dayFrom) {
        parts.push('day >= ?');
        params.push(f.dayFrom);
    }
    if (f.dayTo) {
        parts.push('day <= ?');
        params.push(f.dayTo);
    }
    if (f.chatId) {
        parts.push('chat_id = ?');
        params.push(f.chatId);
    }
    if (f.kind) {
        parts.push('kind = ?');
        params.push(f.kind);
    }
    if (f.q) {
        parts.push("text LIKE ? ESCAPE '\\'");
        params.push('%' + escapeLike(f.q) + '%');
    }
    return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', params };
}
/** 列清单：列表页把 text / evidence 截到 200 字，导出与展开要全文 */
function selectList(truncate) {
    return JOURNAL_COLUMNS
        .map((c) => (truncate && (c === 'text' || c === 'evidence')
        ? `substr(${c},1,${LIST_TEXT_MAX}) AS ${c}`
        : c))
        .join(', ');
}
/**
 * 摊平成普通对象。
 *
 * node:sqlite 的行是 null 原型对象，直接 `JSON.stringify` 没问题，但 `toCsv`
 * 与前端都要按键取值；顺手把 BigInt 收成 Number（`at` 是毫秒时间戳，不会越界）。
 */
function plainRow(r) {
    const out = {};
    for (const c of JOURNAL_COLUMNS) {
        const v = r?.[c];
        out[c] = typeof v === 'bigint' ? Number(v) : (v === undefined ? null : v);
    }
    return out;
}
/**
 * 表清单（白名单过滤后）。
 *
 * 顺带数一下行数：分页的总数就是它，前端不用再单独请求一次。
 */
export function listTables(db) {
    const found = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
        .all();
    const out = [];
    for (const r of found) {
        const name = String(r?.name ?? '');
        if (!ALLOWED_TABLES.includes(name))
            continue;
        let rows = 0;
        try {
            /** 表名来自白名单常量，不是用户输入 */
            rows = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()?.n) || 0;
        }
        catch {
            rows = 0;
        }
        out.push({ name, rows });
    }
    return out;
}
/**
 * 取一页。
 *
 * @param {any} db 只读连接
 * @param {object} filters 结构化筛选（见 `normalizeQuery`）
 * @returns {Array<object>} 行数组，正文已截断
 */
export function queryRows(db, filters = {}) {
    const f = normalizeQuery(filters);
    const w = whereOf(f);
    const sql = `SELECT ${selectList(true)} FROM ${f.table}${w.sql} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`;
    return db.prepare(sql).all(...w.params, f.limit, f.offset).map(plainRow);
}
/** 同一套筛选下的总行数（分页用） */
export function countRows(db, filters = {}) {
    const f = normalizeQuery(filters);
    const w = whereOf(f);
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${f.table}${w.sql}`).get(...w.params);
    return Number(row?.n) || 0;
}
/**
 * 单行全文（展开用）。
 *
 * 列表里 `text` 只有 200 字，点开一行要能看全——**单独取**，不是把整页都取全文：
 * 50 行 × 4,000 字会白白多传几百 KB。
 */
export function readRow(db, id) {
    const key = String(id ?? '');
    if (!key)
        return null;
    const row = db.prepare(`SELECT ${selectList(false)} FROM journal WHERE id = ?`).get(key);
    return row ? plainRow(row) : null;
}
/**
 * 导出行（全文，最多 `max` 行）。
 *
 * 导出的是**当前筛选结果**，所以和列表用同一套 WHERE；顺序也一样，
 * 用户按「第一页看到的第一条」对得上。
 */
export function exportRows(db, filters = {}, { max = EXPORT_MAX } = {}) {
    const f = normalizeQuery(filters);
    const cap = Math.min(Math.max(Math.trunc(Number(max) || EXPORT_MAX), 1), EXPORT_MAX);
    const w = whereOf(f);
    const sql = `SELECT ${selectList(false)} FROM ${f.table}${w.sql} ORDER BY at DESC, id DESC LIMIT ?`;
    return db.prepare(sql).all(...w.params, cap).map(plainRow);
}
/**
 * CSV（RFC 4180）。
 *
 * 三条规矩：
 *   · 含逗号 / 引号 / 换行的字段整体加双引号，内部引号翻倍；
 *   · 行尾 CRLF（Excel 与 RFC 4180 都是这个）；
 *   · **公式注入防护**：以 `= + - @` 开头的单元格前置单引号。日记正文是用户
 *     自己（或群里别人）说的话，粘进 Excel 就是一条可执行公式——这不是理论风险。
 *
 * @param {Array<object>} rows 行
 * @param {Array<string>} columns 列顺序（也是表头）
 */
export function toCsv(rows, columns) {
    const cols = (Array.isArray(columns) && columns.length
        ? columns
        : (rows?.length ? Object.keys(rows[0]) : [])).map((c) => String(c));
    const cell = (v) => {
        let s = v === null || v === undefined ? '' : String(v);
        if (/^[=+\-@]/.test(s))
            s = "'" + s;
        if (/[",\r\n]/.test(s))
            s = '"' + s.replace(/"/g, '""') + '"';
        return s;
    };
    const lines = [cols.join(',')];
    for (const r of rows || [])
        lines.push(cols.map((c) => cell(r?.[c])).join(','));
    return lines.join('\r\n') + '\r\n';
}
