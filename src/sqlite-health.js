/**
 * U13（103 §Q5）：SQLite 结构只读自检。
 *
 * 定位：恢复/回滚/迁移之后、各 store 打开之前跑一次，**只读断言 + 只告警**。
 *   · 绝不 CREATE TABLE / ALTER TABLE / 写库；只发 `PRAGMA table_info`、
 *     `PRAGMA quick_check(1)` 与只读 `sqlite_master` 查询；
 *   · 库文件不存在直接跳过，**不打开也不创建**（不碰框架 events.db / secrets/）；
 *   · 任何异常都不许抛出：打不开 / 损坏只把该库标成 `ok:false, needsManual:true`，
 *     其余库继续检查，不能拖垮启动；
 *   · 缺列是否可自愈按现有 `open()` 的 `ALTER TABLE ADD COLUMN` 清单判断：
 *     journal 的 `event_ids/evidence/invalid_at/superseded_by/status/vec_model`
 *     可由 `journal.ts` 打开时补列 → `autoFixable:true`；其余缺列 / 缺表 /
 *     类型异常 / 损坏 → `needsManual:true`（不自动重建空库，避免掩盖数据丢失）。
 *
 * 返回形状对齐 103 §4.3 `/backup/status.schemaHealth`：
 * `{ ok, checkedAt, dbs: [{ file, ok, missingTables, missingColumns, autoFixable, needsManual, message }] }`
 */
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
export const DEFAULT_DB_FILES = ['journal.sqlite', 'graph.sqlite'];
/** 必需列（顺序与 journal.ts 建表一致），第二项为期望类型亲和性 */
const JOURNAL_COLUMNS = [
    ['id', 'TEXT'],
    ['at', 'INTEGER'],
    ['day', 'TEXT'],
    ['chat_id', 'TEXT'],
    ['sender', 'TEXT'],
    ['role', 'TEXT'],
    ['text', 'TEXT'],
    ['level', 'TEXT'],
    ['kind', 'TEXT'],
    ['digest', 'TEXT'],
    ['keep_until', 'INTEGER'],
    ['accessed', 'INTEGER'],
    ['last_access', 'INTEGER'],
    ['vec', 'BLOB'],
    ['vec_model', 'TEXT'],
    ['event_ids', 'TEXT'],
    ['evidence', 'TEXT'],
    ['invalid_at', 'INTEGER'],
    ['superseded_by', 'TEXT'],
    ['status', 'TEXT'],
];
/** 现有 `journal.ts:open()` 会 `ALTER TABLE ADD COLUMN` 的列（老库可自动补齐） */
const JOURNAL_AUTO_FIX_COLUMNS = new Set([
    'event_ids', 'evidence', 'invalid_at', 'superseded_by', 'status', 'vec_model',
]);
/** journal_fts 虚表（FTS5）的列；虚表列的声明类型为空，不做类型断言 */
const JOURNAL_FTS_COLUMNS = ['jid', 'tok'];
/** graph.sqlite 四表与关键列（对齐 graph.ts:85-160；entity.hits/last_hit 可选） */
const GRAPH_TABLES = [
    {
        table: 'entity',
        columns: [
            ['id', 'INTEGER'],
            ['key', 'TEXT'],
            ['name', 'TEXT'],
            ['aliases_json', 'TEXT'],
            ['first_seen', 'INTEGER'],
            ['last_seen', 'INTEGER'],
            ['kind', 'TEXT'],
            ['chat_id', 'TEXT'],
        ],
    },
    {
        table: 'episode',
        columns: [
            ['id', 'INTEGER'],
            ['at', 'INTEGER'],
            ['chat_id', 'TEXT'],
            ['text', 'TEXT'],
            ['journal_id', 'TEXT'],
        ],
    },
    {
        table: 'edge',
        columns: [
            ['id', 'INTEGER'],
            ['src_id', 'INTEGER'],
            ['rel', 'TEXT'],
            ['dst_id', 'INTEGER'],
            ['valid_from', 'INTEGER'],
            ['valid_to', 'INTEGER'],
            ['episode_id', 'INTEGER'],
            ['chat_id', 'TEXT'],
        ],
    },
    {
        table: 'suppress',
        columns: [
            ['id', 'INTEGER'],
            ['src_key', 'TEXT'],
            ['rel', 'TEXT'],
            ['dst_key', 'TEXT'],
            ['chat_id', 'TEXT'],
            ['at', 'INTEGER'],
            ['why', 'TEXT'],
        ],
    },
];
/** SQLite 类型亲和性（https://sqlite.org/datatype3.html §3.1） */
function affinityOf(declared) {
    const s = String(declared ?? '').toUpperCase();
    if (!s)
        return 'BLOB';
    if (s.includes('INT'))
        return 'INTEGER';
    if (s.includes('CHAR') || s.includes('CLOB') || s.includes('TEXT'))
        return 'TEXT';
    if (s.includes('BLOB'))
        return 'BLOB';
    if (s.includes('REAL') || s.includes('FLOA') || s.includes('DOUB'))
        return 'REAL';
    return 'NUMERIC';
}
/** 默认打开器：Node 内置 node:sqlite 只读连接；不可用/失败由调用方 catch 成 needsManual */
function defaultOpenDb(file) {
    const sqlite = typeof process.getBuiltinModule === 'function'
        ? process.getBuiltinModule('node:sqlite')
        : null;
    const DatabaseSync = sqlite?.DatabaseSync;
    if (!DatabaseSync)
        throw new Error('当前 Node 没有 node:sqlite');
    return new DatabaseSync(file, { readOnly: true });
}
function failDb(file, message, extra = {}) {
    return {
        file,
        ok: false,
        missingTables: Array.isArray(extra.missingTables) ? extra.missingTables : [],
        missingColumns: Array.isArray(extra.missingColumns) ? extra.missingColumns : [],
        autoFixable: Boolean(extra.autoFixable),
        needsManual: extra.needsManual !== false,
        message,
    };
}
function tableInfo(db, table) {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all();
    const map = new Map();
    for (const r of rows || []) {
        if (r && r.name != null)
            map.set(String(r.name), String(r.type ?? ''));
    }
    return map;
}
function tableNames(db) {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    const set = new Set();
    for (const r of rows || [])
        if (r && r.name != null)
            set.add(String(r.name));
    return set;
}
function indexExists(db, name) {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").all(name);
    return Boolean(rows && rows.length);
}
/** 组装一条数据库检查结果的统一文案 */
function buildResult(file, o) {
    const { missingTables = [], missingColumns = [], typeIssues = [], warnings = [], autoFixable = false, needsManual = false, okOverride = null, } = o || {};
    if (okOverride !== null)
        return failDb(file, okOverride.message, { ...o, needsManual: okOverride.needsManual !== false });
    const ok = !missingTables.length && !missingColumns.length && !typeIssues.length;
    if (ok && !warnings.length) {
        return {
            file, ok: true, missingTables: [], missingColumns: [],
            autoFixable: false, needsManual: false, message: '结构正常',
        };
    }
    const parts = [];
    if (missingTables.length)
        parts.push(`缺表：${missingTables.join('、')}`);
    if (missingColumns.length)
        parts.push(`缺列：${missingColumns.join('、')}`);
    if (typeIssues.length)
        parts.push(`列类型异常：${typeIssues.join('、')}`);
    for (const w of warnings)
        parts.push(String(w));
    if (!ok) {
        if (autoFixable)
            parts.push('缺列可由现有打开流程自动补列');
        if (needsManual)
            parts.push('需人工处理（不会自动建表/重建）');
    }
    return {
        file,
        ok,
        missingTables,
        missingColumns,
        autoFixable,
        needsManual,
        message: parts.join('；'),
    };
}
/** 公共前置：只读打开 + quick_check(1)；损坏/打不开直接返回失败结果（不抛） */
function openChecked(fullPath, file, openDb) {
    let db = null;
    try {
        db = openDb(fullPath, { readonly: true });
        if (!db)
            return { db: null, early: failDb(file, '无法打开数据库（只读）') };
        /** 双保险：连接已是 readOnly，再声明 query_only（连接级设置，不写盘） */
        try {
            db.exec?.('PRAGMA query_only = ON');
        }
        catch { }
        const rows = db.prepare('PRAGMA quick_check(1)').all();
        const first = rows && rows[0] ? Object.values(rows[0])[0] : null;
        if (String(first ?? '').toLowerCase() !== 'ok') {
            try {
                db.close?.();
            }
            catch { }
            return {
                db: null,
                early: failDb(file, `数据库损坏（quick_check：${first ?? '无结果'}）；需人工处理（不会自动重建）`),
            };
        }
        return { db, early: null };
    }
    catch (e) {
        try {
            db?.close?.();
        }
        catch { }
        return {
            db: null,
            early: failDb(file, `数据库损坏或无法读取：${e?.message ?? e}；需人工处理（不会自动重建）`),
        };
    }
}
function checkJournalDb(db, file) {
    const tables = tableNames(db);
    const missingTables = [];
    const missingColumns = [];
    const typeIssues = [];
    if (!tables.has('journal'))
        missingTables.push('journal');
    if (!tables.has('journal_fts'))
        missingTables.push('journal_fts');
    if (tables.has('journal')) {
        const info = tableInfo(db, 'journal');
        for (const [name, expected] of JOURNAL_COLUMNS) {
            if (!info.has(name)) {
                missingColumns.push(`journal.${name}`);
            }
            else {
                const actualAffinity = affinityOf(info.get(name));
                if (actualAffinity !== expected) {
                    typeIssues.push(`journal.${name}（期望 ${expected}，实际 ${info.get(name) || '空'})`);
                }
            }
        }
    }
    if (tables.has('journal_fts')) {
        const info = tableInfo(db, 'journal_fts');
        for (const name of JOURNAL_FTS_COLUMNS) {
            if (!info.has(name))
                missingColumns.push(`journal_fts.${name}`);
        }
    }
    /** 缺的列全在 open() 能 ALTER 补的清单里才算可自愈 */
    const allMissingFixable = missingColumns.length > 0
        && missingColumns.every((key) => {
            if (!key.startsWith('journal.'))
                return false;
            return JOURNAL_AUTO_FIX_COLUMNS.has(key.slice('journal.'.length));
        });
    const hasNonFixableMissing = missingColumns.some((key) => {
        if (!key.startsWith('journal.'))
            return true;
        return !JOURNAL_AUTO_FIX_COLUMNS.has(key.slice('journal.'.length));
    });
    const autoFixable = allMissingFixable;
    const needsManual = missingTables.length > 0 || hasNonFixableMissing || typeIssues.length > 0;
    return buildResult(file, {
        missingTables, missingColumns, typeIssues, autoFixable, needsManual,
    });
}
function checkGraphDb(db, file) {
    const tables = tableNames(db);
    const missingTables = [];
    const missingColumns = [];
    const typeIssues = [];
    const warnings = [];
    for (const spec of GRAPH_TABLES) {
        if (!tables.has(spec.table)) {
            missingTables.push(spec.table);
            continue;
        }
        const info = tableInfo(db, spec.table);
        for (const [name, expected] of spec.columns) {
            if (!info.has(name)) {
                missingColumns.push(`${spec.table}.${name}`);
            }
            else {
                const actualAffinity = affinityOf(info.get(name));
                if (actualAffinity !== expected) {
                    typeIssues.push(`${spec.table}.${name}（期望 ${expected}，实际 ${info.get(name) || '空'})`);
                }
            }
        }
    }
    /** 索引缺失只作 warn 不阻断（前提：edge 表列结构允许，否则已有缺表/缺列错误） */
    const edgeOk = tables.has('edge')
        && GRAPH_TABLES.find((t) => t.table === 'edge').columns
            .every(([name]) => !missingColumns.includes(`edge.${name}`));
    if (edgeOk && !indexExists(db, 'edge_alive')) {
        warnings.push('索引 edge_alive 缺失（仅告警，不阻断）');
    }
    const needsManual = missingTables.length > 0 || missingColumns.length > 0 || typeIssues.length > 0;
    return buildResult(file, {
        missingTables, missingColumns, typeIssues, warnings, autoFixable: false, needsManual,
    });
}
function checkOneDb(fullPath, file, openDb) {
    const { db, early } = openChecked(fullPath, file, openDb);
    if (early)
        return early;
    try {
        const base = basename(file);
        if (base === 'journal.sqlite')
            return checkJournalDb(db, file);
        if (base === 'graph.sqlite')
            return checkGraphDb(db, file);
        return {
            file, ok: true, missingTables: [], missingColumns: [],
            autoFixable: false, needsManual: false, message: '未识别的库文件，跳过',
        };
    }
    catch (e) {
        return failDb(file, `检查失败：${e?.message ?? e}；需人工处理（不会自动重建）`);
    }
    finally {
        try {
            db?.close?.();
        }
        catch { }
    }
}
/**
 * 只读检查 `root` 下存在的 `journal.sqlite` / `graph.sqlite` 结构。
 *
 * @param {string} root 数据目录（通常是 `dataDir()`）
 * @param {object} [opts]
 * @param {(file:string, o?:{readonly?:boolean})=>any} [opts.openDb] 可注入打开器（单测用）
 * @param {string[]} [opts.files] 要检查的文件名清单（默认两个库）
 * @param {number|string|Date} [opts.now] checkedAt 时间（单测固定用）
 * @returns {{ok:boolean, checkedAt:string, dbs:Array<any>}} 永不抛错
 */
export function checkStorageSchemas(root, opts = {}) {
    const checkedAt = (() => {
        try {
            const t = opts && opts.now !== undefined ? new Date(opts.now) : new Date();
            return Number.isNaN(t.getTime()) ? new Date().toISOString() : t.toISOString();
        }
        catch {
            return new Date().toISOString();
        }
    })();
    const dbs = [];
    try {
        const rootDir = typeof root === 'string' ? root : '';
        if (!rootDir)
            return { ok: true, checkedAt, dbs };
        const files = Array.isArray(opts?.files) ? opts.files : DEFAULT_DB_FILES;
        const openDb = typeof opts?.openDb === 'function' ? opts.openDb : defaultOpenDb;
        for (const rawName of files) {
            const name = String(rawName ?? '');
            if (!name)
                continue;
            const base = basename(name);
            if (base !== 'journal.sqlite' && base !== 'graph.sqlite')
                continue;
            let fullPath = '';
            try {
                fullPath = join(rootDir, name);
            }
            catch {
                continue;
            }
            /** 不存在则跳过：不打开、不创建（也不产生 -wal/-shm） */
            if (!existsSync(fullPath))
                continue;
            try {
                dbs.push(checkOneDb(fullPath, name, openDb));
            }
            catch (e) {
                dbs.push(failDb(name, `检查失败：${e?.message ?? e}；需人工处理（不会自动重建）`));
            }
        }
    }
    catch {
        /* 任何异常都不允许抛出：已有结果照常返回，整体 ok 按已检查项判定 */
    }
    return { ok: dbs.every((d) => d && d.ok === true), checkedAt, dbs };
}
