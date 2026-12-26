/**
 * 去抖小模型 `debouncer-small`：独立模块，**不接入任何判定链路**（接线由 031 做）。
 *
 * 来源：aurabot V2 `packages/modules/chat/turn/completeness.ts`
 *   · 模型：advent259141/astrbot_debouncer_small（Apache-2.0），两文件
 *     `model.onnx`（sha256 07b3b3fc…47f9）+ `vocab.txt`（sha256 45bbac6b…291c）。
 *   · 推理：输入 `input_ids` / `attention_mask`（int64, [1, n]），输出 logits
 *     `[wait, send]`；V2 计算 `score = 1 / (1 + exp(wait - send))`，
 *     队列里 `score < 0.8` 判为「没说完，再等一会」。
 *   · 串行化：同一时刻只跑一个推理（V2 `inference` 链）；加载失败后 60s 内
 *     不再重试（V2 `retryAfter`）。
 *
 * ⚠️ score 方向说明：V2 的 score 是 **P(send) / 完整度**（越大越像说完了），
 * 不是任务书 §1.1 注释里写的「没说完概率」。为与 V2 判定完全一致（用户要求
 * 「做成和 aurabotV2 一样」），这里保留 V2 原始语义：
 *   incomplete = score < threshold，threshold 默认 0.8（V2 queue.ts 调用处）。
 *
 * 模型文件位置：`<dataDir>/debouncer-small/` 下的 `model.onnx` 与 `vocab.txt`
 * （与 `onnx-models/` 并列，不混进去）。
 * 运行时：复用 onnx-install 装到 `<dataDir>/onnx-runtime/node_modules` 的
 * `onnxruntime-node`（与 local-embed / local-rerank 同一加载范式：createRequire
 * 从该目录解析；拿不到再尝试动态 import），**不往 package.json 加依赖**。
 * 任何不可用情况（未配置 dataDir / 模型未装 / 运行时缺失 / 加载失败 / 已释放）
 * 一律回退 `ruleIncomplete`，`judge()` 绝不抛异常、不阻塞调用方。
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { parseVocab, wordPieceTokenize } from './debouncer-tokenizer.js';

export { parseVocab, wordPieceTokenize } from './debouncer-tokenizer.js';

export interface DebounceResult {
  incomplete: boolean;
  score?: number;
  source: 'model' | 'rule' | 'unavailable';
}

export interface Debouncer {
  judge(text: string): Promise<DebounceResult>;
  status(): { ready: boolean; installed: boolean; downloading: boolean; reason?: string };
  install(): Promise<{ ok: boolean; error?: string }>;
  dispose(): void;
}

export interface DebouncerFileSpec {
  name: string;
  sha256: string;
  maxBytes?: number;
}

/** V2 仓（aurabot upstream）与固定提交：路径钉死 sha，不指向会漂移的分支 */
export const DEBOUNCER_REPO = 'aureth-labs/dsh-aurabot-qq';
export const DEBOUNCER_COMMIT = 'b6658db40b6d7f139ac06727fba4412f3c37fae4';
const DEBOUNCER_REMOTE_DIR = 'data/models/debouncer-small';

/**
 * 候选下载源（顺序尝试）：GitHub raw 优先，jsDelivr 镜像兜底。
 * 两者都按 40 位 commit sha 固定版本，内容不会随上游分支漂移。
 */
export const DEBOUNCER_SOURCES: readonly string[] = Object.freeze([
  `https://raw.githubusercontent.com/${DEBOUNCER_REPO}/${DEBOUNCER_COMMIT}/${DEBOUNCER_REMOTE_DIR}`,
  `https://cdn.jsdelivr.net/gh/${DEBOUNCER_REPO}@${DEBOUNCER_COMMIT}/${DEBOUNCER_REMOTE_DIR}`,
]);

/** 模型资产与 V2 源码内写死的 sha256（必须逐字节校验） */
export const DEBOUNCER_FILES: readonly DebouncerFileSpec[] = Object.freeze([
  {
    name: 'model.onnx',
    sha256: '07b3b3fcfa3bed4f06cdf6acb0a0e31c1c5cc479c0347a40ed6856eca44347f9',
    maxBytes: 32 * 1024 * 1024,
  },
  {
    name: 'vocab.txt',
    sha256: '45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
    maxBytes: 4 * 1024 * 1024,
  },
]);

/** V2 queue.ts 调用处阈值：`score < 0.8` 判为没说完 */
export const DEFAULT_THRESHOLD = 0.8;
const LOAD_RETRY_MS = 60_000;
const MAX_TOKENS = 64;

/**
 * V2 原样正则（`isConversationLeadIn`，一字未改）。
 * 覆盖：哦对了 / 我想起来了 / 我想说(的是) / 是这样的 / 就是 / 比如(说) /
 * 还有一件事|个事 / 话说，允许前导语气词与尾部标点/空白，整句必须只有话头。
 */
const V2_LEAD_IN_RE =
  /^(?:[哦噢喔哎诶啊嗯][，,、 ]*)?(?:对了|我(?:突然|刚刚|刚才)?想起来了|我想说(?:的是)?|是这样的|就是|比如(?:说)?|还有(?:一件事|个事)|话说)[，,。.…：:\s]*$/u;

/**
 * 我方扩展（**非 V2**，保守补充常见中文话头，仍要求整句只有话头）：
 *   然后(呢/说/讲) / 接着(说/讲)? / 接下来 / 还有呢 / 顺便(说|问|提)(一下) /
 *   我(跟|和|对)你(说|讲)(个事|一件事) / (跟|和)你说(个事|一件事) /
 *   另外 / 再就是 / 就是说 / 怎么说呢
 * 不扩成「以话头开头就判没说完」——那会把「对了，我昨天去了公园。」误判。
 */
const EXT_LEAD_IN_RE =
  /^(?:[哦噢喔哎诶啊嗯呃额唔]+[，,、 ]*)?(?:(?:然后|接着|接下来)(?:呢|说|讲)?|还有呢|顺便(?:说|问|提)(?:一下)?|我(?:跟|和|对)你(?:说|讲)(?:个事|一件事)?|(?:跟|和)你说(?:个事|一件事)?|另外|再就是|就是说|怎么说呢)[，,。.…：:？！?!\s]*$/u;

/**
 * 纯规则回退：整句只是「话头」时返回 true（像没说完，再等一会）。
 * 空/纯空白返回 false。
 */
export function ruleIncomplete(text: string): boolean {
  const s = String(text ?? '').trim();
  if (!s) return false;
  return V2_LEAD_IN_RE.test(s) || EXT_LEAD_IN_RE.test(s);
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function pickRuntime(mod: any): any {
  const ort = mod?.default ?? mod;
  return ort?.InferenceSession?.create ? ort : null;
}

function requireInstalledRuntime(runtimeDir: string): any {
  try {
    const req = createRequire(join(runtimeDir, 'noop.cjs'));
    return pickRuntime(req('onnxruntime-node'));
  } catch {
    return null;
  }
}

/** 默认运行时加载：先按 local-embed 范式从数据目录的 onnx-runtime 解析，再动态 import */
async function defaultLoadRuntime(baseDir: string): Promise<any> {
  const installed = requireInstalledRuntime(join(baseDir, 'onnx-runtime'));
  if (installed) return installed;
  try {
    /** 变量名动态 import：包不在 package.json 依赖里，tsc 不做静态解析 */
    const specifier = 'onnxruntime-node';
    const imported = pickRuntime(await import(specifier));
    if (imported) return imported;
  } catch {}
  throw new Error('ONNX 运行时不可用（未安装 onnxruntime-node）');
}

/** 把自定义可迭代响应体收成 Buffer（`readResponseBytes` 的流式分支） */
async function readStreamBody(body: any): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** 读取 fetch 响应字节：优先 Response.arrayBuffer()，兼容自定义可迭代 body */
async function readResponseBytes(res: any): Promise<Buffer> {
  if (res && typeof res.arrayBuffer === 'function') {
    return Buffer.from(await res.arrayBuffer());
  }
  if (Buffer.isBuffer(res)) return res;
  if (res instanceof Uint8Array) return Buffer.from(res);
  const body = res?.body;
  if (!body) throw new Error('下载响应没有内容');
  return readStreamBody(body);
}

/** 下载字节校验：非空 → 大小上限 → sha256 逐字节比对（顺序与错误文案保持原样） */
function verifyDownloadedBytes(file: DebouncerFileSpec, bytes: Buffer): void {
  if (!bytes.length) throw new Error(`${file.name} 下载为空`);
  if (file.maxBytes && bytes.length > file.maxBytes) {
    throw new Error(`${file.name} 超出大小上限（${bytes.length} > ${file.maxBytes}）`);
  }
  const got = sha256Hex(bytes);
  if (got !== file.sha256) {
    throw new Error(`${file.name} sha256 校验失败（期望 ${file.sha256}，实际 ${got}）`);
  }
}

export function createDebouncer(
  opts: {
    dataDir?: () => string;
    fetchImpl?: typeof fetch;
    log?: { info?: (m: string) => void; warn?: (m: string) => void; debug?: (m: string) => void };
    threshold?: number;
    offline?: boolean;
    /** 以下为内部/测试注入项，031 无需传 */
    files?: readonly DebouncerFileSpec[];
    sources?: readonly string[];
    loadRuntime?: (baseDir: string) => Promise<any>;
    now?: () => number;
  } = {},
): Debouncer {
  const dataDir = typeof opts.dataDir === 'function' ? opts.dataDir : () => '';
  const fetchImpl: any = opts.fetchImpl ?? ((...args: any[]) => (fetch as any)(...args));
  const rawLog: any = opts.log ?? {};
  const logger = typeof rawLog === 'function' ? { info: rawLog } : rawLog;
  const safeLog = (level: 'info' | 'warn' | 'debug', message: string) => {
    try { logger?.[level]?.(message); } catch {}
  };
  const info = (m: string) => safeLog('info', m);
  const warn = (m: string) => safeLog('warn', m);
  const debug = (m: string) => safeLog('debug', m);

  const rawThreshold = Number(opts.threshold);
  const threshold = Number.isFinite(rawThreshold) && rawThreshold >= 0 && rawThreshold <= 1
    ? rawThreshold
    : DEFAULT_THRESHOLD;
  const offline = opts.offline === true;
  const files: readonly DebouncerFileSpec[] = Array.isArray(opts.files) && opts.files.length
    ? opts.files
    : DEBOUNCER_FILES;
  const sources: readonly string[] = Array.isArray(opts.sources) && opts.sources.length
    ? opts.sources
    : DEBOUNCER_SOURCES;
  const runtimeLoader = typeof opts.loadRuntime === 'function' ? opts.loadRuntime : defaultLoadRuntime;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  let ort: any = null;
  let session: any = null;
  let vocab: Map<string, number> | null = null;
  let loadingPromise: Promise<any> | null = null;
  let lastLoadError = '';
  let retryAfter = 0;
  let inference: Promise<void> = Promise.resolve();
  let installing: Promise<{ ok: boolean; error?: string }> | null = null;
  let disposed = false;
  /** 文件 sha 校验缓存：key = mtimeMs:size，避免每次 status() 重读 12MB 模型 */
  let hashCache = new Map<string, { key: string; ok: boolean }>();

  const baseDir = () => {
    try { return String(dataDir() || '').trim(); } catch { return ''; }
  };
  const modelDir = () => {
    const base = baseDir();
    return base ? join(base, 'debouncer-small') : '';
  };
  const filePath = (name: string) => {
    const dir = modelDir();
    return dir ? join(dir, name) : '';
  };

  function fileMatches(path: string, spec: DebouncerFileSpec): boolean {
    if (!path) return false;
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size === 0) return false;
      const key = `${st.mtimeMs}:${st.size}`;
      const cached = hashCache.get(path);
      if (cached && cached.key === key) return cached.ok;
      const digest = sha256Hex(readFileSync(path));
      const ok = digest === spec.sha256;
      hashCache.set(path, { key, ok });
      return ok;
    } catch {
      return false;
    }
  }

  function isInstalled(): boolean {
    const dir = modelDir();
    if (!dir) return false;
    return files.every((f) => fileMatches(join(dir, f.name), f));
  }

  function releaseQuietly(target: any): Promise<void> {
    if (!target) return Promise.resolve();
    try {
      if (typeof target.release === 'function') {
        return Promise.resolve(target.release()).then(() => {}, () => {});
      }
      if (typeof target.dispose === 'function') {
        return Promise.resolve(target.dispose()).then(() => {}, () => {});
      }
    } catch {}
    return Promise.resolve();
  }

  async function releaseSession(): Promise<void> {
    const old = session;
    session = null;
    vocab = null;
    ort = null;
    await releaseQuietly(old);
  }

  async function fetchOne(url: string, file: DebouncerFileSpec): Promise<Buffer> {
    const res = await fetchImpl(url, { redirect: 'follow' });
    if (!res?.ok) throw new Error(`下载失败（HTTP ${Number(res?.status) || 0}）`);
    const bytes = await readResponseBytes(res);
    verifyDownloadedBytes(file, bytes);
    return bytes;
  }

  async function downloadVerified(file: DebouncerFileSpec, dest: string): Promise<void> {
    const urls = sources.map((s) => `${String(s).replace(/\/+$/, '')}/${file.name}`);
    let lastErr: any = null;
    for (let i = 0; i < urls.length; i += 1) {
      const url = urls[i];
      let host = url;
      try { host = new URL(url).host; } catch {}
      try {
        if (i > 0) info(`去抖小模型下载失败，换源重试：${host}`);
        const bytes = await fetchOne(url, file);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, bytes);
        if (i > 0) info(`去抖小模型换源成功：${host}`);
        return;
      } catch (err) {
        lastErr = err;
        rmSync(dest, { force: true });
      }
    }
    throw lastErr ?? new Error('所有下载源都失败了');
  }

  /** 先落 `.tmp-*`（target 的兄弟目录，不能放它里面），全部校验通过再整体 rename 顶替 */
  async function runInstall(): Promise<void> {
    const dir = modelDir();
    const parent = dirname(dir);
    const tmp = join(parent, `.tmp-debouncer-small-${process.pid}-${randomBytes(4).toString('hex')}`);
    mkdirSync(parent, { recursive: true });
    mkdirSync(tmp, { recursive: true });
    try {
      for (const file of files) {
        await downloadVerified(file, join(tmp, file.name));
      }
      /** 先释放旧 session，避免 Windows 上旧模型文件被占用；再顶替目录 */
      await releaseSession();
      rmSync(dir, { recursive: true, force: true });
      renameSync(tmp, dir);
      hashCache = new Map();
      loadingPromise = null;
      retryAfter = 0;
      lastLoadError = '';
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  }

  function installBlockedReason(): string | null {
    if (!baseDir()) return '未配置数据目录';
    if (offline) return '离线模式不下载模型';
    return null;
  }

  async function runInstallFlow(): Promise<{ ok: boolean; error?: string }> {
    try {
      await runInstall();
      info(`去抖小模型安装完成：${modelDir()}`);
      return { ok: true };
    } catch (err: any) {
      const error = String(err?.message || err);
      warn(`去抖小模型安装失败：${error}`);
      return { ok: false, error };
    } finally {
      installing = null;
    }
  }

  function install(): Promise<{ ok: boolean; error?: string }> {
    if (disposed) return Promise.resolve({ ok: false, error: '已释放' });
    if (installing) return installing;
    if (isInstalled()) return Promise.resolve({ ok: true });
    const blocked = installBlockedReason();
    if (blocked) return Promise.resolve({ ok: false, error: blocked });
    installing = runInstallFlow();
    return installing;
  }

  function createSession(runtime: any, modelPath: string): Promise<any> {
    if (!runtime?.InferenceSession?.create) throw new Error('ONNX 运行时缺少 InferenceSession');
    return Promise.resolve(
      runtime.InferenceSession.create(modelPath, { executionProviders: ['cpu'] }),
    ).then((created: any) => {
      if (!created || typeof created.run !== 'function') throw new Error('ONNX session 创建失败');
      return created;
    });
  }

  async function loadModel(): Promise<{ ort: any; session: any; vocab: Map<string, number> }> {
    const base = baseDir();
    if (!base) throw new Error('未配置数据目录');
    const dir = modelDir();
    if (!isInstalled()) throw new Error('模型未安装或文件校验失败');
    const parsedVocab = parseVocab(readFileSync(join(dir, 'vocab.txt'), 'utf8'));
    const runtime = await runtimeLoader(base);
    const created = await createSession(runtime, join(dir, 'model.onnx'));
    return { ort: runtime, session: created, vocab: parsedVocab };
  }

  async function loadAndCache(): Promise<{ ort: any; session: any; vocab: Map<string, number> }> {
    const loaded = await loadModel();
    if (disposed) {
      void releaseQuietly(loaded.session);
      throw new Error('已释放');
    }
    ort = loaded.ort;
    session = loaded.session;
    vocab = loaded.vocab;
    lastLoadError = '';
    return loaded;
  }

  function rememberLoadFailure(err: any): any {
    loadingPromise = null;
    retryAfter = now() + LOAD_RETRY_MS;
    lastLoadError = String(err?.message || err);
    return err;
  }

  async function ensureLoaded(): Promise<{ ort: any; session: any; vocab: Map<string, number> }> {
    if (disposed) throw new Error('已释放');
    if (session && vocab) return { ort, session, vocab };
    if (now() < retryAfter) throw new Error(lastLoadError || '模型加载失败，稍后重试');
    if (!loadingPromise) {
      loadingPromise = loadAndCache().catch((err) => {
        throw rememberLoadFailure(err);
      });
    }
    return loadingPromise;
  }

  function tensorOf(runtime: any, values: number[]): any {
    const data = BigInt64Array.from(values.map((v) => BigInt(v)));
    return new runtime.Tensor('int64', data, [1, values.length]);
  }

  /** 取模型输出里的 logits 数据（缺省取第一个输出），维度不足抛原错误文案 */
  function logitsDataOf(output: any): any {
    const logits = output?.logits ?? output?.[Object.keys(output || {})[0]];
    const data = logits?.data;
    if (!data || data.length < 2) throw new Error('模型输出维度不对（需要 2 个 logits）');
    return data;
  }

  function readLogits(output: any): [number, number] {
    const data = logitsDataOf(output);
    const wait = Number(data[0]);
    const send = Number(data[1]);
    if (!Number.isFinite(wait) || !Number.isFinite(send)) throw new Error('模型输出不是有限数');
    return [wait, send];
  }

  async function predict(
    model: { ort: any; session: any; vocab: Map<string, number> },
    ids: number[],
  ): Promise<number> {
    const feeds = {
      input_ids: tensorOf(model.ort, ids),
      attention_mask: tensorOf(model.ort, ids.map(() => 1)),
    };
    const output = await model.session.run(feeds);
    const [wait, send] = readLogits(output);
    /** 与 V2 completeness.ts 完全一致：P(send) = sigmoid(send - wait) */
    return 1 / (1 + Math.exp(wait - send));
  }

  function judge(text: string): Promise<DebounceResult> {
    const raw = typeof text === 'string' ? text : String(text ?? '');
    if (!raw.trim()) return Promise.resolve({ incomplete: false, source: 'rule' as const });
    const run = async (): Promise<DebounceResult> => {
      try {
        const model = await ensureLoaded();
        const ids = wordPieceTokenize(raw, model.vocab, MAX_TOKENS);
        const score = await predict(model, ids);
        const incomplete = score < threshold;
        debug(`去抖小模型判定：${incomplete ? '没说完' : '说完了'}（score=${score.toFixed(3)}）`);
        return { incomplete, score, source: 'model' as const };
      } catch (err: any) {
        debug(`去抖小模型不可用，回退规则：${String(err?.message || err)}`);
        return { incomplete: ruleIncomplete(raw), source: 'unavailable' as const };
      }
    };
    const result = inference.then(run, run);
    inference = result.then(() => {}, () => {});
    return result;
  }

  function statusReason(installed: boolean): string {
    if (disposed) return 'disposed';
    if (!baseDir()) return 'no-data-dir';
    if (!installed) return 'not-installed';
    if (lastLoadError) return `load-failed: ${lastLoadError}`;
    if (loadingPromise) return 'loading';
    if (now() < retryAfter) return `retry-after: ${lastLoadError || 'load-failed'}`;
    return 'not-loaded';
  }

  function status(): { ready: boolean; installed: boolean; downloading: boolean; reason?: string } {
    const ready = !disposed && Boolean(session && vocab);
    const installed = isInstalled();
    const out: { ready: boolean; installed: boolean; downloading: boolean; reason?: string } = {
      ready,
      installed,
      downloading: Boolean(installing),
    };
    if (!ready) out.reason = statusReason(installed);
    return out;
  }

  function dispose(): void {
    disposed = true;
    loadingPromise = null;
    retryAfter = 0;
    inference = Promise.resolve();
    hashCache.clear();
    void releaseSession();
  }

  return { judge, status, install, dispose };
}
