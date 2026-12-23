// 063 U06：审核 cfg.review.model 接线。
//
// 纯逻辑 + 源码切片：不启宿主、不调真模型。R1/R6 走动态 import，
// 基线未导出 parseReviewModel 时能逐条红出「缺导出」而不是整文件挂掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULTS } from '../src/config.js';

const readTs = (rel) => readFileSync(new URL(`../ts-src/${rel}`, import.meta.url), 'utf8');
const readClient = () => readFileSync(new URL('../client-src/client.ts', import.meta.url), 'utf8');

/** 剥掉块注释与行注释（保留字符串字面量），防「只写在注释里也算过」 */
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      out += ' ';
      continue;
    }
    if (c === '/' && d === '/') {
      const end = src.indexOf('\n', i + 2);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      out += c;
      i += 1;
      while (i < n) {
        const ch = src[i];
        out += ch;
        i += 1;
        if (ch === '\\' && i < n) {
          out += src[i];
          i += 1;
          continue;
        }
        if (ch === quote) break;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/* ---------------- R1 parseReviewModel 纯函数 ---------------- */

test('R1 parseReviewModel：provider/model 切分、trim、model 可含斜杠、非法返回 null', async () => {
  const mod = await import('../src/review.js');
  assert.equal(typeof mod.parseReviewModel, 'function', 'review.js 必须导出 parseReviewModel');
  const parse = mod.parseReviewModel;

  assert.deepEqual(parse('p/m'), { provider: 'p', model: 'm' });
  assert.deepEqual(parse(' p / m '), { provider: 'p', model: 'm' }, '两侧空白要 trim');
  assert.deepEqual(parse('p/a/b'), { provider: 'p', model: 'a/b' }, 'model 可再含斜杠');
  assert.deepEqual(parse('m'), { provider: '', model: 'm' }, '只写 model 时 provider 留空');

  for (const bad of ['', null, undefined, '/m', 'p/', ' / ']) {
    assert.equal(parse(bad), null, `${JSON.stringify(bad)} 应返回 null`);
  }
});

/* ---------------- R2 host.ts reviewTurn 接线 ---------------- */

test('R2 host.ts reviewTurn：cfg.review.model 解析进无状态直调参数，不污染会话模型', () => {
  const raw = readTs('host.ts');
  const from = raw.indexOf('async function reviewTurn(');
  assert.ok(from > 0, 'host.ts 里找不到 reviewTurn');
  const endMarker = raw.indexOf('\n  const reviewLog = createReviewLog', from);
  const end = endMarker > 0 ? endMarker : raw.indexOf('\n  async function ', from + 10);
  assert.ok(end > from, '找不到 reviewTurn 切片终点');
  const body = stripComments(raw.slice(from, end));

  assert.ok(body.includes('cfg.review?.model'), '要读 cfg.review?.model');
  assert.ok(body.includes('parseReviewModel('), '要调 parseReviewModel 解析审核模型规格');
  assert.ok(body.includes("ctx.get?.('llm')"), "用时现取 ctx.get('llm')");

  const iCond = body.indexOf('if (wantModel && parsedModel)');
  assert.ok(iCond > 0, '覆盖模型必须限定在 wantModel && parsedModel 条件内');
  const condBlock = body.slice(iCond);
  assert.ok(condBlock.includes('model = parsedModel.model'), 'model 取解析后的 parsedModel.model');
  assert.ok(
    /reviewProvider\s*=\s*String\(parsedModel\.provider\s*\|\|\s*reviewProvider/.test(condBlock),
    '缺 provider 时用默认/全局 provider 兜底',
  );
  assert.ok(body.includes('格式不合法'), '非法格式保留 warn 并回落默认模型');
  assert.ok(body.includes('没写 provider'), '裸 model 且默认 provider 缺失时保留 warn');

  /** 缺 provider 且默认 provider 也拿不到时不静默跑错 provider（warn 后抛错走 model_error） */
  const warnIdx = body.indexOf('没写 provider');
  assert.ok(/throw new Error/.test(body.slice(warnIdx, warnIdx + 400)), '缺 provider 兜底失败必须显式抛错');

  /** 直调参数用解析出的 provider/model，不再通过会话 select 改模型 */
  const paramsIdx = body.indexOf('const params = {');
  assert.ok(paramsIdx > iCond, '直调参数对象在模型解析之后组装');
  const paramsBlock = body.slice(paramsIdx, body.indexOf('runNoToolStream(', paramsIdx));
  assert.ok(paramsBlock.includes('provider: reviewProvider') && /\bmodel,/.test(paramsBlock), '直调 params 携带解析后的 provider 与 model');
  assert.ok(paramsBlock.includes('system: REVIEW_SYSTEM_PROMPT'), 'system 传独立审核员提示');
  assert.ok(paramsBlock.includes('String(prompt ?? \'\')'), '唯一 user 消息文本为传入 prompt');

  assert.equal(body.includes('agent.model.select'), false, '不再调 agent.model.select 污染会话模型');
  assert.equal(body.includes('applyDefaultModel('), false, '不再调 applyDefaultModel 改会话模型');
  assert.equal(body.includes('agentFor('), false, '不再 agentFor 建/复用 system:review 会话');
  assert.equal(body.includes('runNoToolStream('), true, '走无状态直调 helper');
});

/* ---------------- R3 applyDefaultModel force ---------------- */

test('R3 host.ts applyDefaultModel：force 时绕过 modelApplied 缓存并删除标记', () => {
  const src = stripComments(readTs('host.ts'));
  const from = src.indexOf('async function applyDefaultModel(');
  assert.ok(from > 0, '找不到 applyDefaultModel');
  const end = src.indexOf('async function agentFor(', from);
  const block = src.slice(from, end > 0 ? end : from + 5000);

  assert.ok(
    block.includes('modelApplied.has(sessionId) && !force'),
    '首行判断要含 modelApplied.has(sessionId) && !force',
  );
  assert.ok(
    block.includes('if (force) modelApplied.delete(sessionId)'),
    'force 时必须删除 modelApplied 标记，否则重套后仍是旧的',
  );
});

/* ---------------- R4 config.ts 默认值与注释 ---------------- */

test('R4 config.ts：默认 model 仍为空串，注释同步且 normalizeReview 仍夹 80 字符', () => {
  assert.equal(DEFAULTS.review.model, '', 'DEFAULTS.review.model 必须保持空串');
  const src = readTs('config.ts');
  assert.ok(src.includes('provider/model'), '注释要写清 provider/model');
  assert.ok(src.includes('跟随默认模型'), '注释要写清空 = 跟随默认模型');
  assert.equal(src.includes('预留：本批**只落库不解析**'), false, '旧的「只落库不解析」注释必须改掉');

  const normFrom = src.indexOf('export function normalizeReview(');
  assert.ok(normFrom > 0, '找不到 normalizeReview');
  const normEnd = src.indexOf('export function normalizeScriptsCfg(', normFrom);
  const norm = src.slice(normFrom, normEnd > 0 ? normEnd : normFrom + 3000);
  assert.ok(norm.includes('slice(0, 80)'), 'normalizeReview 仍要截到 80 字符');
});

/* ---------------- R5 client.ts 面板控件与说明 ---------------- */

test('R5 client.ts ReviewTab：模型控件可编辑、无暂不可用、设置段说明含 model', () => {
  const src = readClient();

  const iLabel = src.indexOf("'审核用的模型'");
  assert.ok(iLabel > 0, '找不到「审核用的模型」控件');
  const segEnd = src.indexOf("n: '04'", iLabel);
  assert.ok(segEnd > iLabel, '找不到审核模型控件段的终点');
  const seg = src.slice(iLabel, segEnd);

  assert.equal(seg.includes('disabled: true'), false, '模型控件不许再置灰 disabled: true');
  assert.equal(seg.includes('暂不可用'), false, '模型控件与说明不许再写「暂不可用」');
  assert.ok(seg.includes('draftModel'), '模型输入要走受控草稿 draftModel');
  assert.ok(seg.includes('provider/model'), 'placeholder / 说明要带 provider/model');
  assert.ok(seg.includes('commitModel'), '失焦要提交草稿');
  assert.ok(src.includes('patch({ model:'), '提交要写回 config.review.model');

  const secFrom = src.indexOf("['review', '发送前审核'");
  assert.ok(secFrom > 0, '找不到设置页 review 段说明');
  const secEnd = src.indexOf('],', secFrom);
  const sec = src.slice(secFrom, secEnd > 0 ? secEnd : secFrom + 800);
  assert.ok(sec.includes('model'), '设置页 review 段说明要提到 model');
});

/* ---------------- R6 行为级：默认空串不触发 select ---------------- */

test('R6 行为：默认配置空串解析为 null，注入 model 规格解析出 provider/model', async () => {
  const mod = await import('../src/review.js');
  assert.equal(typeof mod.parseReviewModel, 'function', 'review.js 必须导出 parseReviewModel（R6 依赖）');
  assert.equal(mod.parseReviewModel(DEFAULTS.review.model), null, '默认空串不得触发 select');
  const injected = { model: 'p/m' };
  assert.deepEqual(mod.parseReviewModel(injected.model), { provider: 'p', model: 'm' });
});
