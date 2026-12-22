// 246 · 批25 · cordis.patch.yml 补挂 tool-web（roost-private / roost-social）
// 纯读 YAML 文本：仓库不带 yaml / js-yaml 依赖，这里用最小缩进解析器做结构校验，
// 只覆盖本文件用到的子集（块映射、块序列、流式 {}/[]、|- 块标量、!!js 标量、注释行）。
// 依据：交接-2026-12-22-联网搜索与审核拦下调查.md §1/§4/§6 B；
//       交接-2026-12-22-dsh-roost全量功能排查-新问题.md §三.4。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const YAML_PATH = new URL('../cordis.patch.yml', import.meta.url);
const SRC = readFileSync(YAML_PATH, 'utf8');
const ACTIVE = SRC.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

/* ------------------------------------------------------------------ *
 * 最小 YAML 解析器（本文件子集）
 * ------------------------------------------------------------------ */

function tokenize(src) {
  const out = [];
  const rawLines = src.split('\n');
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const lead = raw.match(/^[ \t]*/)[0];
    if (lead.includes('\t')) throw new Error(`第 ${i + 1} 行缩进含 Tab`);
    const trimmed = raw.slice(lead.length).replace(/\s+$/, '');
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    out.push({ indent: lead.length, text: trimmed, no: i + 1 });
  }
  return out;
}

function parseScalar(v) {
  const t = v.trim();
  if (t === '') return '';
  if (/^'.*'$/.test(t)) return t.slice(1, -1).replace(/''/g, "'");
  if (/^".*"$/.test(t)) return JSON.parse(t);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function parseFlow(v) {
  const t = v.trim();
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim();
    const obj = {};
    if (inner === '') return obj;
    for (const part of inner.split(',')) {
      const idx = part.indexOf(':');
      if (idx < 0) throw new Error(`流式映射片段缺冒号: ${part}`);
      obj[part.slice(0, idx).trim()] = parseScalar(part.slice(idx + 1));
    }
    return obj;
  }
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    if (inner === '') return [];
    return inner.split(',').map((x) => parseScalar(x));
  }
  return parseScalar(t);
}

function matchKV(text) {
  const m = text.match(/^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/);
  if (!m) return null;
  return { key: m[1], rawValue: m[2] === undefined ? undefined : m[2].trim() };
}

function parseYaml(src) {
  const lines = tokenize(src);
  if (lines.length === 0) throw new Error('YAML 为空');
  let pos = 0;

  function assignEntry(obj, kv, indent) {
    const { key, rawValue } = kv;
    if (rawValue === undefined) {
      if (pos < lines.length && lines[pos].indent > indent) obj[key] = parseNode(lines[pos].indent);
      else obj[key] = null;
    } else if (rawValue === '|-' || rawValue === '|') {
      const parts = [];
      while (pos < lines.length && lines[pos].indent > indent) {
        parts.push(lines[pos].text);
        pos++;
      }
      obj[key] = parts.join('\n');
    } else {
      obj[key] = parseFlow(rawValue);
    }
  }

  function parseSeq(indent) {
    const arr = [];
    while (pos < lines.length && lines[pos].indent === indent && (lines[pos].text === '-' || lines[pos].text.startsWith('- '))) {
      const ln = lines[pos];
      const rest = ln.text === '-' ? '' : ln.text.slice(2).trim();
      pos++;
      if (rest === '') {
        if (pos < lines.length && lines[pos].indent > indent) arr.push(parseNode(lines[pos].indent));
        else arr.push(null);
        continue;
      }
      const kv = matchKV(rest);
      if (!kv) {
        arr.push(parseFlow(rest));
        continue;
      }
      const obj = {};
      const childIndent = indent + 2;
      assignEntry(obj, kv, childIndent);
      while (pos < lines.length && lines[pos].indent === childIndent && !/^-( |$)/.test(lines[pos].text)) {
        const e = lines[pos];
        const m = matchKV(e.text);
        if (!m) throw new Error(`第 ${e.no} 行不是 key: value: ${e.text}`);
        pos++;
        assignEntry(obj, m, childIndent);
      }
      arr.push(obj);
    }
    return arr;
  }

  function parseMap(indent) {
    const obj = {};
    while (pos < lines.length && lines[pos].indent === indent && !/^-( |$)/.test(lines[pos].text)) {
      const ln = lines[pos];
      const m = matchKV(ln.text);
      if (!m) throw new Error(`第 ${ln.no} 行不是 key: value: ${ln.text}`);
      pos++;
      assignEntry(obj, m, indent);
    }
    return obj;
  }

  function parseNode(indent) {
    const ln = lines[pos];
    if (!ln || ln.indent !== indent) throw new Error(`第 ${ln ? ln.no : 'EOF'} 行缩进异常：期望 ${indent}，实际 ${ln ? ln.indent : 'EOF'}`);
    if (ln.text === '-' || ln.text.startsWith('- ')) return parseSeq(indent);
    return parseMap(indent);
  }

  const root = parseNode(lines[0].indent);
  if (pos !== lines.length) throw new Error(`未消费行：第 ${lines[pos].no} 行 ${lines[pos].text}`);
  return root;
}

let cachedDoc;
function doc() {
  if (!cachedDoc) cachedDoc = parseYaml(SRC);
  return cachedDoc;
}
function insertList() {
  const d = doc();
  assert.ok(Array.isArray(d) && d.length === 1 && Array.isArray(d[0]?.insert), '顶层应为 [{ insert: [...] }]');
  return d[0].insert;
}
function pluginsOf(id) {
  const p = insertList().find((x) => x && x.id === id);
  assert.ok(p, `缺少 preset ${id}`);
  assert.ok(Array.isArray(p.config?.plugins), `${id} 缺 config.plugins`);
  return p.config.plugins;
}

const TOOL_WEB_NAME = '@deepseek-ai/dsh-tool-web';

/* ------------------------------------------------------------------ *
 * 断言
 * ------------------------------------------------------------------ */

test('b25 T1 preset-roost-private 挂载 tool-web：fetch:true / searchTimeoutMs:60000，位于 time-context 后、tool-fs 前', () => {
  const plugins = pluginsOf('preset-roost-private');
  assert.deepEqual(
    plugins.map((x) => x.id),
    ['persona', 'time-context', 'tool-web', 'tool-fs', 'tool-bash', 'tool-pwsh', 'compaction', 'tool-jobs'],
    'private 插件顺序应为 time-context → tool-web → tool-fs',
  );
  const w = plugins.find((x) => x.id === 'tool-web');
  assert.ok(w, 'private 缺 tool-web 条目');
  assert.equal(w.name, TOOL_WEB_NAME);
  assert.deepEqual(w.config, { fetch: true, searchTimeoutMs: 60000 });
  assert.equal(w.config.fetch, true, 'fetch 必须为布尔 true');
  assert.equal(w.config.searchTimeoutMs, 60000);
});

test('b25 T2 preset-roost-social 挂载 tool-web：fetch:true / searchTimeoutMs:60000，位于 time-context 后、tool-fs 前', () => {
  const plugins = pluginsOf('preset-roost-social');
  assert.deepEqual(
    plugins.map((x) => x.id),
    ['persona', 'time-context', 'tool-web', 'tool-fs', 'tool-bash', 'tool-pwsh', 'compaction', 'tool-jobs'],
    'social 插件顺序应为 time-context → tool-web → tool-fs',
  );
  const w = plugins.find((x) => x.id === 'tool-web');
  assert.ok(w, 'social 缺 tool-web 条目');
  assert.equal(w.name, TOOL_WEB_NAME);
  assert.deepEqual(w.config, { fetch: true, searchTimeoutMs: 60000 });
});

test('b25 T3 恰好两处挂载 @deepseek-ai/dsh-tool-web，只在 private/social；subagent/workspace 未误加', () => {
  assert.equal((ACTIVE.match(/@deepseek-ai\/dsh-tool-web/g) || []).length, 2,
    '有效 YAML 中应恰好 2 处 @deepseek-ai/dsh-tool-web');
  assert.equal((ACTIVE.match(/^\s*- id: tool-web\s*$/gm) || []).length, 2,
    '有效 YAML 中应恰好 2 处 - id: tool-web');
  for (const id of ['preset-roost-private', 'preset-roost-social']) {
    const hits = pluginsOf(id).filter((x) => x.id === 'tool-web');
    assert.equal(hits.length, 1, `${id} 应恰好挂一处 tool-web`);
  }
  for (const id of ['preset-roost-subagent', 'preset-roost-subagent-workspace']) {
    const ps = pluginsOf(id);
    assert.equal(ps.some((x) => x.id === 'tool-web'), false, `${id} 不得挂 tool-web`);
    assert.equal(ps.some((x) => String(x.name).includes('dsh-tool-web')), false, `${id} 不得引用 dsh-tool-web`);
  }
});

test('b25 T4 private/social 原有 7 个插件条目未丢、配置不坏（compaction 双子项 / disabled / tool-jobs quiet）', () => {
  const OLD_IDS = ['persona', 'time-context', 'tool-fs', 'tool-bash', 'tool-pwsh', 'compaction', 'tool-jobs'];
  for (const id of ['preset-roost-private', 'preset-roost-social']) {
    const ps = pluginsOf(id);
    assert.equal(ps.length, 8, `${id} 应为 8 个插件条目（原 7 + 新 tool-web）`);
    const byId = new Map(ps.map((x) => [x.id, x]));
    for (const old of OLD_IDS) assert.ok(byId.has(old), `${id} 丢了原有插件条目 ${old}`);
    assert.equal(byId.get('persona').name, '@deepseek-ai/dsh-persona');
    assert.equal(byId.get('persona').config.complete, true);
    assert.equal(byId.get('time-context').name, '@deepseek-ai/dsh-time-context');
    assert.equal(byId.get('tool-fs').name, '@deepseek-ai/dsh-tool-fs');
    assert.equal(byId.get('tool-bash').name, '@deepseek-ai/dsh-tool-bash');
    assert.equal(byId.get('tool-bash').disabled, "!!js process.platform === 'win32'");
    assert.equal(byId.get('tool-pwsh').name, '@deepseek-ai/dsh-tool-pwsh');
    assert.equal(byId.get('tool-pwsh').disabled, "!!js process.platform !== 'win32'");
    const comp = byId.get('compaction');
    assert.equal(comp.name, 'cordis:group');
    assert.equal(comp.group, true);
    assert.ok(Array.isArray(comp.config), 'compaction.config 应为子插件序列');
    assert.deepEqual(comp.config.map((x) => x.id), ['compaction-basic', 'tool-result-pruner']);
    assert.equal(comp.config[0].name, '@deepseek-ai/dsh-compaction-basic');
    assert.equal(comp.config[1].name, '@deepseek-ai/dsh-compaction-tool-result-pruner');
    assert.equal(byId.get('tool-jobs').name, '@deepseek-ai/dsh-tool-jobs');
    assert.equal(byId.get('tool-jobs').config.completionDelivery, 'quiet');
  }
});

test('b25 T5 cordis.patch.yml 基本语法可用：LF 无 CR、无 Tab、偶数缩进、顶层 5 项与 order 不变', () => {
  assert.equal(SRC.includes('\r'), false, 'cordis.patch.yml 不得出现 CR（须 LF）');
  for (const [i, line] of SRC.split('\n').entries()) {
    const lead = line.match(/^[ \t]*/)[0];
    assert.equal(lead.includes('\t'), false, `第 ${i + 1} 行缩进含 Tab`);
    assert.equal(lead.length % 2, 0, `第 ${i + 1} 行缩进 ${lead.length} 不是 2 的倍数`);
  }
  const list = insertList();
  assert.deepEqual(
    list.map((x) => x.id),
    ['roost', 'preset-roost-private', 'preset-roost-social', 'preset-roost-subagent', 'preset-roost-subagent-workspace'],
  );
  assert.equal(list[0].name, 'dsh-roost');
  assert.deepEqual(list.slice(1).map((x) => x.config.order), [60, 61, 62, 63]);
  for (const item of list.slice(1)) {
    assert.equal(item.name, '@deepseek-ai/dsh-agent-preset');
    assert.ok(Array.isArray(item.config.plugins) && item.config.plugins.length >= 2, `${item.id} plugins 结构异常`);
    for (const pl of item.config.plugins) {
      assert.equal(typeof pl.id, 'string');
      assert.equal(typeof pl.name, 'string');
    }
  }
  assert.deepEqual(parseYaml(SRC), doc(), '重复解析应得到同一结构');
});

test('b25 T6 两档 tool-web 旁保留维护注释：自挂原因 / 需重启 DSH / searchReady 凭据 / web_fetch 匿名 / 群友归能力页档位', () => {
  const MUST = ['DSH web profile', 'disabled: true', 'preset 必须自挂', '重启 DSH', 'searchReady', 'DEEPSEEK_API_KEY', 'web_fetch', '匿名', '能力页档位'];
  for (const [id, endMarker] of [['preset-roost-private', '- id: preset-roost-social'], ['preset-roost-social', '- id: preset-roost-subagent']]) {
    const i = SRC.indexOf(`- id: ${id}`);
    assert.ok(i >= 0, `缺少 ${id}`);
    const j = SRC.indexOf(endMarker, i + 1);
    const seg = SRC.slice(i, j > i ? j : SRC.length);
    for (const must of MUST) {
      assert.ok(seg.includes(must), `${id} 的 tool-web 注释缺「${must}」`);
    }
  }
});
