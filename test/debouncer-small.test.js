import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createDebouncer,
  ruleIncomplete,
  wordPieceTokenize,
  parseVocab,
  DEBOUNCER_FILES,
  DEBOUNCER_SOURCES,
  DEBOUNCER_COMMIT,
  DEFAULT_THRESHOLD,
} from '../src/debouncer-small.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roost-debouncer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** 测试词表：行号即 id（含 [PAD]/[UNK]/[CLS]/[SEP] 与中文、英文子词） */
const VOCAB_LINES = [
  '[PAD]', '[UNK]', '[CLS]', '[SEP]',
  '你', '好', '我', '爱', '中', '国', '旧', '新', '的', '说', '完', '了',
  'play', '##ing', '##ed', '。', '，',
];
const VOCAB_TEXT = VOCAB_LINES.join('\n');

function writeFakeModel(dir, { vocabText = VOCAB_TEXT, modelText = 'fake-model-bytes' } = {}) {
  const modelDir = join(dir, 'debouncer-small');
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(join(modelDir, 'model.onnx'), modelText);
  writeFileSync(join(modelDir, 'vocab.txt'), vocabText);
  const modelBytes = Buffer.from(modelText);
  const vocabBytes = Buffer.from(vocabText);
  const files = [
    { name: 'model.onnx', sha256: sha(modelBytes), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  return { modelDir, files, modelBytes, vocabBytes };
}

function makeRuntime({ logits = [0, 0], delay = 0, failCreate = false } = {}) {
  const stats = { creates: 0, runs: 0, active: 0, maxActive: 0, released: 0, feeds: [] };
  const runtime = {
    Tensor: class FakeTensor {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
      }
    },
    InferenceSession: {
      async create() {
        stats.creates += 1;
        if (failCreate) throw new Error('fake create failed');
        return {
          inputNames: ['input_ids', 'attention_mask'],
          async run(feeds) {
            stats.runs += 1;
            stats.feeds.push(feeds);
            stats.active += 1;
            stats.maxActive = Math.max(stats.maxActive, stats.active);
            try {
              if (delay > 0) await new Promise((r) => setTimeout(r, delay));
              const raw = typeof logits === 'function' ? logits(feeds) : logits;
              return { logits: { data: Float32Array.from(raw) } };
            } finally {
              stats.active -= 1;
            }
          },
          async release() {
            stats.released += 1;
          },
        };
      },
    },
  };
  return { runtime, stats };
}

function fetchFrom(map, { delay = 0 } = {}) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    const name = String(url).split('/').pop();
    const body = map[name];
    if (body === undefined) return new Response('not found', { status: 404 });
    return new Response(body, { status: 200 });
  };
  return { fn, calls };
}

// ── 常量 ────────────────────────────────────────────────────────────────

test('模型常量：sha256 与 V2 源码写死值一致，下载源钉死 commit sha 不指向分支', () => {
  assert.equal(
    DEBOUNCER_FILES.find((f) => f.name === 'model.onnx').sha256,
    '07b3b3fcfa3bed4f06cdf6acb0a0e31c1c5cc479c0347a40ed6856eca44347f9',
  );
  assert.equal(
    DEBOUNCER_FILES.find((f) => f.name === 'vocab.txt').sha256,
    '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
  );
  assert.equal(DEBOUNCER_COMMIT, 'b6658db40b6d7f139ac06727fba4412f3c37fae4');
  assert.equal(DEFAULT_THRESHOLD, 0.8);
  assert.equal(DEBOUNCER_SOURCES.length, 2);
  assert.ok(DEBOUNCER_SOURCES.every((s) => s.includes(DEBOUNCER_COMMIT)));
  assert.ok(DEBOUNCER_SOURCES.every((s) => !s.includes('/v2/')));
  assert.ok(DEBOUNCER_SOURCES.some((s) => s.includes('raw.githubusercontent.com')));
  assert.ok(DEBOUNCER_SOURCES.some((s) => s.includes('cdn.jsdelivr.net')));
});

// ── ruleIncomplete ─────────────────────────────────────────────────────

test('ruleIncomplete：V2 原正则每条模式都判「没说完」', () => {
  const positives = [
    '哦对了', '哦，对了', '噢对了。', '哎对了。', '诶对了 ', '啊对了…', '嗯，对了',
    '我想起来了', '我突然想起来了', '我刚刚想起来了', '我刚才想起来了',
    '我想说', '我想说的是', '是这样的', '就是', '比如', '比如说',
    '还有一件事', '还有个事', '话说', '话说：', '就是，',
  ];
  for (const s of positives) {
    assert.equal(ruleIncomplete(s), true, `应判没说完：${JSON.stringify(s)}`);
  }
});

test('ruleIncomplete：我方扩展中文话头', () => {
  const positives = [
    '然后呢', '然后呢？', '然后', '接着说', '接下来', '还有呢',
    '顺便说一下', '顺便问一下', '我跟你讲', '跟你说个事', '另外', '再就是',
    '就是说', '怎么说呢', '呃，然后呢',
  ];
  for (const s of positives) {
    assert.equal(ruleIncomplete(s), true, `应判没说完：${JSON.stringify(s)}`);
  }
});

test('ruleIncomplete：完整句/普通短句/空白不误判', () => {
  const negatives = [
    '对了，我今天去了公园。',
    '我想起来要买牛奶。',
    '我想说的是你别走。',
    '就是这样的',
    '比如苹果。',
    '话说回来我们继续。',
    '然后呢？我们开始吧',
    '接着做作业',
    '另外一个人',
    '今天天气不错',
    '好的',
    '哦',
    '',
    '   ',
  ];
  for (const s of negatives) {
    assert.equal(ruleIncomplete(s), false, `不应判没说完：${JSON.stringify(s)}`);
  }
});

// ── wordPieceTokenize ──────────────────────────────────────────────────

test('wordPieceTokenize：中文逐字切分，[CLS]/[SEP] 在首尾', () => {
  const vocab = parseVocab(VOCAB_LINES.join('\n'));
  const ids = wordPieceTokenize('你好', vocab);
  assert.deepEqual(ids, [vocab.get('[CLS]'), vocab.get('你'), vocab.get('好'), vocab.get('[SEP]')]);
  assert.equal(ids[0], vocab.get('[CLS]'));
  assert.equal(ids[ids.length - 1], vocab.get('[SEP]'));
});

test('wordPieceTokenize：英文子词 ## 与未知词退化为 [UNK]', () => {
  const vocab = parseVocab(VOCAB_LINES.join('\n'));
  assert.deepEqual(wordPieceTokenize('playing', vocab), [
    vocab.get('[CLS]'), vocab.get('play'), vocab.get('##ing'), vocab.get('[SEP]'),
  ]);
  assert.deepEqual(wordPieceTokenize('played', vocab), [
    vocab.get('[CLS]'), vocab.get('play'), vocab.get('##ed'), vocab.get('[SEP]'),
  ]);
  assert.deepEqual(wordPieceTokenize('zzz', vocab), [
    vocab.get('[CLS]'), vocab.get('[UNK]'), vocab.get('[SEP]'),
  ]);
});

test('wordPieceTokenize：超长输入不超过 maxLen=64，显式 maxLen 截断生效', () => {
  const vocab = parseVocab(VOCAB_LINES.join('\n'));
  // 末尾 60 字符 → 最多 60 token + [CLS] + [SEP] = 62，不会超过 64
  const ids = wordPieceTokenize('你'.repeat(100), vocab, 64);
  assert.ok(ids.length <= 64);
  assert.equal(ids.length, 62);
  assert.equal(ids[0], vocab.get('[CLS]'));
  assert.equal(ids[ids.length - 1], vocab.get('[SEP]'));
  assert.ok(ids.slice(1, -1).every((id) => id === vocab.get('你')));

  const ids10 = wordPieceTokenize('你'.repeat(100), vocab, 10);
  assert.equal(ids10.length, 10);
  assert.equal(ids10[0], vocab.get('[CLS]'));
  assert.equal(ids10[9], vocab.get('[SEP]'));
  assert.ok(ids10.slice(1, -1).every((id) => id === vocab.get('你')));
});

test('wordPieceTokenize：只取末尾 60 个字符（按码点）', () => {
  const vocab = parseVocab(VOCAB_LINES.join('\n'));
  const ids = wordPieceTokenize('旧'.repeat(10) + '新'.repeat(60), vocab, 64);
  assert.equal(ids[0], vocab.get('[CLS]'));
  assert.equal(ids[ids.length - 1], vocab.get('[SEP]'));
  assert.equal(ids.length, 62);
  assert.ok(ids.slice(1, -1).every((id) => id === vocab.get('新')));
  assert.ok(!ids.includes(vocab.get('旧')));
});

test('wordPieceTokenize：词表缺 [CLS]/[SEP]/[UNK] 时用 101/102/100 默认值', () => {
  const vocab = parseVocab('foo');
  assert.deepEqual(wordPieceTokenize('foo', vocab), [101, 0, 102]);
  assert.deepEqual(wordPieceTokenize('bar', vocab), [101, 100, 102]);
  assert.deepEqual(wordPieceTokenize('', vocab), [101, 102]);
});

test('032 对拍：tokenize / ruleIncomplete / 假运行时 score 与重构前记录的固定期望值一致', async (t) => {
  const vocab = parseVocab(VOCAB_LINES.join('\n'));
  const fixedTokens = [
    ['你好，play', [2, 4, 5, 20, 16, 3]],
    ['playing', [2, 16, 17, 3]],
    ['我爱中国', [2, 6, 7, 8, 9, 3]],
    ['说你完', [2, 13, 4, 14, 3]],
    ['hello world', [2, 1, 1, 3]],
    ['???', [2, 1, 1, 1, 3]],
    ['', [2, 3]],
  ];
  for (const [text, expected] of fixedTokens) {
    assert.deepEqual(wordPieceTokenize(text, vocab), expected, JSON.stringify(text));
  }
  assert.deepEqual(wordPieceTokenize('你好我爱中国', vocab, 5), [2, 4, 5, 6, 3]);

  const fixedRule = [
    ['对了', true],
    ['对了，我昨天去了公园。', false],
    ['然后呢', true],
    ['嗯，还有一件事……', true],
    ['随便说说', false],
    ['', false],
    ['  ', false],
    ['比如', true],
    ['话说', true],
  ];
  for (const [text, expected] of fixedRule) {
    assert.equal(ruleIncomplete(text), expected, JSON.stringify(text));
  }

  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const { runtime } = makeRuntime({ logits: [1, 2] });
  const d = createDebouncer({
    dataDir: () => dir, files, loadRuntime: async () => runtime, log: { debug() {} },
  });
  const r = await d.judge('你好');
  assert.equal(r.source, 'model');
  assert.equal(r.incomplete, true);
  assert.equal(r.score, 0.7310585786300049);
});

// ── judge：不可用回退 ──────────────────────────────────────────────────

test('judge：空/纯空白 → incomplete:false、source:rule，不触发加载', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const { runtime, stats } = makeRuntime();
  const d = createDebouncer({ dataDir: () => dir, files, loadRuntime: async () => runtime });
  assert.deepEqual(await d.judge(''), { incomplete: false, source: 'rule' });
  assert.deepEqual(await d.judge('   \n\t'), { incomplete: false, source: 'rule' });
  assert.equal(stats.creates, 0);
  assert.equal(stats.runs, 0);
});

test('judge：dataDir 未配置 → unavailable 且走规则回退，不抛', async () => {
  const d = createDebouncer({ log: { debug() {} } });
  const a = await d.judge('对了');
  assert.deepEqual(a, { incomplete: true, source: 'unavailable' });
  const b = await d.judge('今天天气不错');
  assert.deepEqual(b, { incomplete: false, source: 'unavailable' });
  assert.equal(d.status().installed, false);
  assert.equal(d.status().ready, false);
  assert.equal(d.status().reason, 'no-data-dir');
  const inst = await d.install();
  assert.equal(inst.ok, false);
  assert.match(inst.error, /数据目录/);
});

test('judge：模型未安装 → unavailable 规则回退；status 给出 not-installed', async (t) => {
  const dir = tempDir(t);
  let called = 0;
  const d = createDebouncer({
    dataDir: () => dir,
    loadRuntime: async () => { called += 1; throw new Error('不应加载'); },
    log: { debug() {} },
  });
  const r = await d.judge('话说');
  assert.deepEqual(r, { incomplete: true, source: 'unavailable' });
  assert.equal(called, 0);
  assert.equal(d.status().installed, false);
  assert.equal(d.status().reason, 'not-installed');
});

test('judge：模型已装但运行时缺失（默认加载路径）→ unavailable 规则回退，不抛', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const d = createDebouncer({ dataDir: () => dir, files, log: { debug() {} } });
  const r = await d.judge('对了');
  assert.equal(r.source, 'unavailable');
  assert.equal(r.incomplete, true);
  const r2 = await d.judge('今天天气不错');
  assert.equal(r2.source, 'unavailable');
  assert.equal(r2.incomplete, false);
  assert.equal(d.status().ready, false);
  assert.match(d.status().reason, /load-failed/);
});

test('judge：注入运行时抛错 → unavailable 规则回退，不抛', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const d = createDebouncer({
    dataDir: () => dir,
    files,
    loadRuntime: async () => { throw new Error('onnxruntime-node 未安装'); },
    log: { debug() {} },
  });
  const r = await d.judge('然后呢');
  assert.deepEqual(r, { incomplete: true, source: 'unavailable' });
});

// ── judge：模型推理 ────────────────────────────────────────────────────

test('judge：模型输出 logits[wait,send] → score=P(send)，默认阈值 0.8', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  // wait=5, send=0 → score≈0.0067 < 0.8 → 没说完
  const waitHeavy = makeRuntime({ logits: [5, 0] });
  const d1 = createDebouncer({
    dataDir: () => dir, files, loadRuntime: async () => waitHeavy.runtime, log: { debug() {} },
  });
  const r1 = await d1.judge('今天');
  assert.equal(r1.source, 'model');
  assert.equal(r1.incomplete, true);
  assert.ok(Math.abs(r1.score - 1 / (1 + Math.exp(5))) < 1e-6);
  assert.equal(d1.status().ready, true);

  // wait=-5, send=0 → score≈0.9933 >= 0.8 → 完整
  const sendHeavy = makeRuntime({ logits: [-5, 0] });
  const d2 = createDebouncer({
    dataDir: () => dir, files, loadRuntime: async () => sendHeavy.runtime, log: { debug() {} },
  });
  const r2 = await d2.judge('今天天气不错');
  assert.equal(r2.source, 'model');
  assert.equal(r2.incomplete, false);
  assert.ok(Math.abs(r2.score - 1 / (1 + Math.exp(-5))) < 1e-6);

  // 张量输入：int64 / [1,n] / input_ids + attention_mask，token 数 = 64 内
  const feeds = sendHeavy.stats.feeds[0];
  assert.ok(feeds.input_ids instanceof sendHeavy.runtime.Tensor);
  assert.equal(feeds.input_ids.type, 'int64');
  assert.deepEqual(feeds.input_ids.dims, [1, feeds.input_ids.data.length]);
  assert.equal(feeds.attention_mask.data.length, feeds.input_ids.data.length);
  assert.ok(feeds.attention_mask.data.every((v) => v === 1n));
});

test('judge：threshold 可覆盖（incomplete = score < threshold）', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const { runtime } = makeRuntime({ logits: [0, 0] }); // score = 0.5
  const d = createDebouncer({
    dataDir: () => dir, files, threshold: 0.6, loadRuntime: async () => runtime,
  });
  const r = await d.judge('你好');
  assert.equal(r.source, 'model');
  assert.equal(r.incomplete, true);
  assert.equal(r.score, 0.5);
  const d2 = createDebouncer({
    dataDir: () => dir, files, threshold: 0.4, loadRuntime: async () => runtime,
  });
  const r2 = await d2.judge('你好');
  assert.equal(r2.incomplete, false);
});

test('judge：并发调用串行执行，session 只创建一次', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const { runtime, stats } = makeRuntime({ logits: [0, 0], delay: 25 });
  const d = createDebouncer({
    dataDir: () => dir, files, loadRuntime: async () => runtime, log: { debug() {} },
  });
  const results = await Promise.all([
    d.judge('第一句话'), d.judge('第二句话'), d.judge('第三句话'),
  ]);
  assert.equal(results.length, 3);
  assert.ok(results.every((r) => r.source === 'model'));
  assert.equal(stats.creates, 1);
  assert.equal(stats.runs, 3);
  assert.equal(stats.maxActive, 1);
});

test('judge：加载失败后 60s 内不再重试，过期后可恢复', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const { runtime } = makeRuntime({ logits: [0, 0] });
  let tNow = 1_000;
  let fail = true;
  let loads = 0;
  const d = createDebouncer({
    dataDir: () => dir,
    files,
    now: () => tNow,
    log: { debug() {} },
    loadRuntime: async () => {
      loads += 1;
      if (fail) throw new Error('boom');
      return runtime;
    },
  });
  let r = await d.judge('你好');
  assert.equal(r.source, 'unavailable');
  assert.equal(loads, 1);
  assert.match(d.status().reason, /load-failed: boom/);

  fail = false;
  r = await d.judge('你好');
  assert.equal(r.source, 'unavailable');
  assert.equal(loads, 1, '60s 内不应重试加载');

  tNow += 60_001;
  r = await d.judge('你好');
  assert.equal(r.source, 'model');
  assert.equal(loads, 2);
  assert.equal(d.status().ready, true);
});

test('dispose：释放 session，之后 judge 回到规则回退且不再推理', async (t) => {
  const dir = tempDir(t);
  const { files } = writeFakeModel(dir);
  const { runtime, stats } = makeRuntime({ logits: [0, 0] });
  const d = createDebouncer({
    dataDir: () => dir, files, loadRuntime: async () => runtime, log: { debug() {} },
  });
  const before = await d.judge('你好');
  assert.equal(before.source, 'model');
  assert.equal(d.status().ready, true);
  const runsBefore = stats.runs;

  d.dispose();
  assert.equal(d.status().ready, false);
  assert.equal(d.status().reason, 'disposed');
  assert.equal(stats.released, 1);

  const after = await d.judge('对了');
  assert.equal(after.source, 'unavailable');
  assert.equal(after.incomplete, true);
  assert.equal(stats.runs, runsBefore);
});

// ── install ────────────────────────────────────────────────────────────

test('install：注入 fetch 返回正确字节 → ok:true 且落盘两文件，幂等不重复请求', async (t) => {
  const dir = tempDir(t);
  const modelBytes = Buffer.from('fake-model-bytes');
  const vocabBytes = Buffer.from(VOCAB_TEXT);
  const files = [
    { name: 'model.onnx', sha256: sha(modelBytes), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  const { fn, calls } = fetchFrom({ 'model.onnx': modelBytes, 'vocab.txt': vocabBytes });
  const logs = [];
  const d = createDebouncer({
    dataDir: () => dir,
    fetchImpl: fn,
    files,
    sources: ['https://a.test/models', 'https://b.test/models'],
    log: { info: (m) => logs.push(m) },
  });
  assert.equal(d.status().installed, false);
  const r = await d.install();
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.length, 2);
  assert.ok(calls.every((u) => u.startsWith('https://a.test/models/')));
  assert.deepEqual(readFileSync(join(dir, 'debouncer-small', 'model.onnx')), modelBytes);
  assert.deepEqual(readFileSync(join(dir, 'debouncer-small', 'vocab.txt')), vocabBytes);
  assert.equal(d.status().installed, true);
  assert.equal(d.status().downloading, false);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.tmp')), []);
  assert.ok(logs.some((m) => /安装完成/.test(m)));

  const again = await d.install();
  assert.deepEqual(again, { ok: true });
  assert.equal(calls.length, 2, '已装则幂等，不再发请求');
});

test('install：第一源失败换第二源（raw → jsDelivr 范式）', async (t) => {
  const dir = tempDir(t);
  const modelBytes = Buffer.from('fake-model-bytes');
  const vocabBytes = Buffer.from(VOCAB_TEXT);
  const files = [
    { name: 'model.onnx', sha256: sha(modelBytes), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.startsWith('https://bad.test/')) return new Response('err', { status: 500 });
    const name = url.split('/').pop();
    return new Response(name === 'model.onnx' ? modelBytes : vocabBytes, { status: 200 });
  };
  const d = createDebouncer({
    dataDir: () => dir,
    fetchImpl,
    files,
    sources: ['https://bad.test/models', 'https://good.test/models'],
    log: { info() {} },
  });
  const r = await d.install();
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.length, 4);
  assert.equal(calls.filter((u) => u.startsWith('https://good.test/')).length, 2);
});

test('install：sha256 不匹配 → ok:false 且保留已有旧文件、清 .tmp', async (t) => {
  const dir = tempDir(t);
  const oldDir = join(dir, 'debouncer-small');
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'model.onnx'), 'old-model');
  writeFileSync(join(oldDir, 'vocab.txt'), 'old-vocab');

  const modelBytes = Buffer.from('fake-model-bytes');
  const vocabBytes = Buffer.from(VOCAB_TEXT);
  const files = [
    { name: 'model.onnx', sha256: '0'.repeat(64), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  const { fn } = fetchFrom({ 'model.onnx': modelBytes, 'vocab.txt': vocabBytes });
  const d = createDebouncer({
    dataDir: () => dir,
    fetchImpl: fn,
    files,
    sources: ['https://a.test/models'],
    log: { warn() {} },
  });
  const r = await d.install();
  assert.equal(r.ok, false);
  assert.match(r.error, /sha256 校验失败/);
  assert.equal(readFileSync(join(oldDir, 'model.onnx'), 'utf8'), 'old-model');
  assert.equal(readFileSync(join(oldDir, 'vocab.txt'), 'utf8'), 'old-vocab');
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.tmp')), []);
  assert.equal(d.status().installed, false);
});

test('install：下载抛错 → ok:false、清 .tmp、不留下半成品目录', async (t) => {
  const dir = tempDir(t);
  const files = [
    { name: 'model.onnx', sha256: sha(Buffer.from('x')), maxBytes: 1024 },
    { name: 'vocab.txt', sha256: sha(Buffer.from('y')), maxBytes: 1024 },
  ];
  const d = createDebouncer({
    dataDir: () => dir,
    fetchImpl: async () => { throw new Error('network down'); },
    files,
    sources: ['https://a.test/models'],
    log: { warn() {} },
  });
  const r = await d.install();
  assert.equal(r.ok, false);
  assert.match(r.error, /network down/);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.tmp')), []);
  assert.equal(existsSync(join(dir, 'debouncer-small')), false);
});

test('install：并发两次合并为同一个 in-flight Promise，只跑一轮请求', async (t) => {
  const dir = tempDir(t);
  const modelBytes = Buffer.from('fake-model-bytes');
  const vocabBytes = Buffer.from(VOCAB_TEXT);
  const files = [
    { name: 'model.onnx', sha256: sha(modelBytes), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  const { fn, calls } = fetchFrom({ 'model.onnx': modelBytes, 'vocab.txt': vocabBytes }, { delay: 20 });
  const d = createDebouncer({
    dataDir: () => dir,
    fetchImpl: fn,
    files,
    sources: ['https://a.test/models'],
    log: { info() {} },
  });
  const p1 = d.install();
  assert.equal(d.status().downloading, true);
  const p2 = d.install();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { ok: true });
  assert.deepEqual(r2, { ok: true });
  assert.equal(calls.length, 2, '两文件各一次，共 2 次请求');
  assert.equal(d.status().downloading, false);
  assert.equal(d.status().installed, true);
});

test('install：offline:true 不发起任何请求；已装则直接 ok', async (t) => {
  const dir = tempDir(t);
  const modelBytes = Buffer.from('fake-model-bytes');
  const vocabBytes = Buffer.from(VOCAB_TEXT);
  const files = [
    { name: 'model.onnx', sha256: sha(modelBytes), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  let calls = 0;
  const d = createDebouncer({
    dataDir: () => dir,
    offline: true,
    fetchImpl: async () => { calls += 1; return new Response(modelBytes); },
    files,
    sources: ['https://a.test/models'],
    log: { warn() {} },
  });
  const r = await d.install();
  assert.equal(r.ok, false);
  assert.match(r.error, /离线/);
  assert.equal(calls, 0);

  writeFakeModel(dir, { modelText: modelBytes.toString(), vocabText: VOCAB_TEXT });
  const d2 = createDebouncer({
    dataDir: () => dir,
    offline: true,
    fetchImpl: async () => { calls += 1; return new Response(modelBytes); },
    files,
    sources: ['https://a.test/models'],
  });
  assert.deepEqual(await d2.install(), { ok: true });
  assert.equal(calls, 0);
});

test('install 成功后 judge 可加载模型；旧 session 被释放', async (t) => {
  const dir = tempDir(t);
  const modelBytes = Buffer.from('fake-model-bytes');
  const vocabBytes = Buffer.from(VOCAB_TEXT);
  const files = [
    { name: 'model.onnx', sha256: sha(modelBytes), maxBytes: 1024 * 1024 },
    { name: 'vocab.txt', sha256: sha(vocabBytes), maxBytes: 1024 * 1024 },
  ];
  const { fn } = fetchFrom({ 'model.onnx': modelBytes, 'vocab.txt': vocabBytes });
  const { runtime, stats } = makeRuntime({ logits: [0, 0] });
  const d = createDebouncer({
    dataDir: () => dir,
    fetchImpl: fn,
    files,
    sources: ['https://a.test/models'],
    loadRuntime: async () => runtime,
    log: { info() {}, debug() {} },
  });
  assert.deepEqual(await d.install(), { ok: true });
  const r = await d.judge('你好');
  assert.equal(r.source, 'model');
  assert.equal(r.score, 0.5);
  assert.equal(r.incomplete, true);
  assert.equal(stats.runs, 1);
});
