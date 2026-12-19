/**
 * U66 P0/P1 本地聊天沙盒 · 独立回环服务端
 * =========================================
 *
 * 这是给开发/联调用的**独立开发工具**，与生产默认彻底解耦：
 *   · 只监听 127.0.0.1，不提供 --host，不设任何 CORS 许可头；
 *   · 不 import 任何宿主/通道/扩展 API 模块，
 *     不读写宿主数据目录环境变量、~/.dsh、仓库与生产 dataDir，不发任何外部网络请求；
 *   · 消息只在内存环形缓冲（≤300 条）里，临时目录只用于隔离验证，退出即删；
 *   · 假模型只按固定模板复述输入，不是 LLM，不读 API Key，不调工具。
 *
 * 安全模型（P0 全量 + P1 扩展）：
 *   1. Host 必须是 127.0.0.1:<port> 或 localhost:<port>（端口一致），否则 403；
 *   2. 启动生成一次性 32 字节口令，POST /api/auth 用 timingSafeEqual 比对，
 *      首次消费立即失效；成功后发 HttpOnly + SameSite=Strict 会话 cookie；
 *   3. 所有 POST 必须有同源 Origin、X-Roost-Sandbox: 1、application/json；
 *      Sec-Fetch-Site: cross-site 一律 403；
 *   4. 所有响应 nosniff / no-store / no-referrer；静态页加严格 CSP；
 *   5. 假入站复用纯模块 src/simulate.js（buildFakeEvent / SIM_PERSONAS）与
 *      src/inbound.js（chatOf / renderInbound）整形，不触碰真实发送路径；
 *   6. P1 图片附件：data URL 正则 + magic 双重校验（仅 PNG/JPEG/GIF/WebP），
 *      单条 ≤5 个、合计 ≤5MB，只存内存；GET /api/assets/<id> 需 cookie、
 *      id 白名单校验、资产 CSP default-src 'none'; sandbox + nosniff + no-store；
 *   7. P1 SSE ?since=<seq> / Last-Event-ID 仅重放窗口内后续消息，非法/越界回落全量 snapshot。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFakeEvent, SIM_PERSONAS } from '../src/simulate.js';
import { chatOf, renderInbound } from '../src/inbound.js';

const LOOPBACK = '127.0.0.1';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_WEB_DIR = path.join(SCRIPT_DIR, 'sandbox-web');

/** 页面/静态资源 CSP：无内联脚本、无外部资源、不可被嵌入 */
export const SANDBOX_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; font-src 'none'";

export const SANDBOX_LIMITS = Object.freeze({
  maxText: 4000,
  maxBody: 8 * 1024 * 1024,
  maxTextBody: 64 * 1024,
  maxMessages: 300,
  maxSse: 8,
  maxUsers: 10,
  maxAttachments: 5,
  maxAttachmentBytes: 5 * 1024 * 1024,
  authPerSec: 5,
  heartbeatMs: 15000,
  deltaMs: 35,
  minSegments: 12,
  maxSegments: 24,
  authBody: 8 * 1024,
});

/** 资产响应 CSP（与页面 CSP 分离：只允许作为不透明图片/沙盒资源） */
export const SANDBOX_ASSET_CSP = "default-src 'none'; sandbox";

/** 允许的图片 MIME 子类型（白名单，明确排除 SVG/HTML） */
export const SANDBOX_IMAGE_TYPES = Object.freeze(['png', 'jpeg', 'gif', 'webp']);

export const SANDBOX_SCENES = Object.freeze(['private', 'group']);

/**
 * 内置假用户（P1：保留 P0 的 owner/member/stranger，扩充至 8 个，上限 10）。
 * 名字/头像占位/身份标签全部本地生成，无外呼；persona 只用于内部映射
 * SIM_PERSONAS（owner=私聊主人 / member=群聊 @ / stranger=群聊没 @），
 * 不通过 /api/state 暴露。
 */
const AVATAR_TONES = 6;
function avatarToneOf(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % AVATAR_TONES;
}
function rawUser(id, name, label, kind, persona, role) {
  return Object.freeze({
    id,
    name,
    label,
    kind,
    persona,
    role,
    avatar: Object.freeze({ text: [...name][0] || '?', tone: avatarToneOf(id) }),
  });
}

export const SANDBOX_USERS = Object.freeze([
  rawUser('owner', '主人', '主人（私聊）', 'private', 'owner', '主人'),
  rawUser('member', '小群友', '群友（@ 她）', 'group', 'member', '群友'),
  rawUser('stranger', '路人', '群友（没 @）', 'group', 'stranger', '路人'),
  rawUser('alice', '阿狸', '测试员（私聊）', 'private', 'owner', '测试员'),
  rawUser('bob', '老白', '群友（@ 她）', 'group', 'member', '群友'),
  rawUser('carol', '小满', '群友（没 @）', 'group', 'stranger', '群友'),
  rawUser('dave', '阿哲', '同事（私聊）', 'private', 'owner', '同事'),
  rawUser('erin', '小鹿', '群友（@ 她）', 'group', 'member', '群友'),
]);

/** 公开的假用户元数据（脱敏：不含 persona / token / cookie / 内部路径） */
export function publicUsers() {
  return SANDBOX_USERS.map((u) => ({
    id: u.id,
    name: u.name,
    label: u.label,
    kind: u.kind,
    role: u.role,
    avatar: { text: u.avatar.text, tone: u.avatar.tone },
  }));
}

/** 会话标识：群聊共用 group，私聊按假用户独立分栏 */
export function conversationIdOf(kind, userId) {
  return kind === 'group' ? 'group' : `private:${userId}`;
}

/** 公开的会话列表（私聊按假用户分栏 + 测试群） */
export function publicConversations() {
  const list = SANDBOX_USERS.filter((u) => u.kind === 'private').map((u) => ({
    id: conversationIdOf('private', u.id),
    kind: 'private',
    userId: u.id,
    name: `${u.name} 私聊`,
  }));
  list.push({ id: 'group', kind: 'group', name: '测试群' });
  return list;
}

function userOf(id) {
  return SANDBOX_USERS.find((u) => u.id === id) || null;
}

function personaOf(user) {
  return SIM_PERSONAS.find((p) => p.id === user.persona) || SIM_PERSONAS[0];
}

/** Host 头白名单：只接受本机回环且端口与监听端口一致 */
export function isAllowedHost(hostHeader, port) {
  const h = String(hostHeader ?? '').trim().toLowerCase();
  if (!h) return false;
  const p = String(port);
  return h === `${LOOPBACK}:${p}` || h === `localhost:${p}`;
}

/** 把 POST 的 Origin 与已校验的 Host 对齐（同源） */
export function isAllowedOrigin(origin, hostHeader) {
  const o = String(origin ?? '').trim().toLowerCase();
  if (!o || o === 'null') return false;
  return o === `http://${String(hostHeader ?? '').trim().toLowerCase()}`;
}

/** 假模型确定性回显模板（不是 LLM，不联网） */
export function echoModel(text, meta = {}) {
  const excerpt = [...String(text ?? '')].slice(0, 80).join('');
  const scene = meta.kind === 'group' ? '群聊' : '私聊';
  const speaker = [...String(meta.userName ?? '未知')].slice(0, 40).join('');
  let out = `（沙盒假模型回显）收到你这句话：「${excerpt}」。当前场景：${scene}，发言人：${speaker}。`;
  const images = Number.isInteger(meta.images) && meta.images > 0 ? meta.images : 0;
  if (images > 0) out += `（含 ${images} 张图片：[图片]）`;
  if (meta.quote && typeof meta.quote === 'object') {
    const qName = [...String(meta.quote.userName ?? '未知')].slice(0, 40).join('');
    const qText = [...String(meta.quote.text ?? '')].slice(0, 80).join('');
    out += `（引用 ${qName}：「${qText}」）`;
  }
  return out;
}

/** 按长度切成 12–24 段（按码点切，避免劈开代理对） */
export function splitSegments(text, min = SANDBOX_LIMITS.minSegments, max = SANDBOX_LIMITS.maxSegments) {
  const chars = [...String(text ?? '')];
  const len = chars.length;
  if (!len) return [''];
  const lo = Math.max(1, Math.min(min, max));
  const hi = Math.max(lo, max);
  let n = Math.ceil(len / 8);
  if (n < lo) n = lo;
  if (n > hi) n = hi;
  if (n > len) n = len;
  const base = Math.floor(len / n);
  const extra = len % n;
  const out = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const size = base + (i < extra ? 1 : 0);
    out.push(chars.slice(at, at + size).join(''));
    at += size;
  }
  return out;
}

/** 内存环：超过上限丢弃最旧 */
export function ringPush(list, item, max = SANDBOX_LIMITS.maxMessages) {
  list.push(item);
  while (list.length > max) list.shift();
  return list;
}

/** 校验 /api/send 的 JSON 体；返回统一 { ok, status, error, message, value } */
export function validateSendInput(body, limits = SANDBOX_LIMITS, options = {}) {
  const fail = (status, error, message) => ({ ok: false, status, error, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return fail(400, 'bad_request', '请求体必须是 JSON 对象');
  }
  const kind = body.kind;
  if (kind !== 'private' && kind !== 'group') {
    return fail(400, 'bad_kind', 'kind 只能是 private 或 group');
  }
  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
  const user = userOf(userId);
  if (!user) return fail(400, 'unknown_user', '未知的假用户（仅支持内置假用户列表）');
  if (typeof body.text !== 'string') return fail(400, 'bad_text', 'text 必须是字符串');
  const text = body.text.trim();
  const allowEmptyText = !!(options && options.allowEmptyText === true);
  if (!text && !allowEmptyText) return fail(400, 'empty_text', '文本不能为空');
  if ([...text].length > limits.maxText) {
    return fail(413, 'text_too_long', `文本不能超过 ${limits.maxText} 字`);
  }
  let userName = user.name;
  if (typeof body.userName === 'string' && body.userName.trim()) {
    userName = [...body.userName.trim()].slice(0, 40).join('');
  }
  const mentioned = kind === 'group' ? body.mentioned === true : false;
  return { ok: true, value: { kind, userId, user, userName, text, mentioned } };
}

/** 从请求体提取附件原始项（支持 attachments / files 数组与 image 单张） */
export function rawAttachmentItems(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'bad_request', message: '请求体必须是 JSON 对象' };
  }
  const items = [];
  for (const key of ['attachments', 'files']) {
    if (body[key] === undefined) continue;
    if (!Array.isArray(body[key])) {
      return { ok: false, error: 'bad_attachments', message: `${key} 必须是数组` };
    }
    for (const it of body[key]) items.push(it);
  }
  if (body.image !== undefined) items.push(body.image);
  return { ok: true, items };
}

/** 图片 magic 字节检测（仅 PNG/JPEG/GIF/WebP；不信任 data URL 声明的 MIME） */
export function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf)) return '';
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 6) {
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return '';
}

/**
 * 校验并解码附件（P1）：data URL 正则白名单 + magic 双重校验；
 * 拒绝 SVG/HTML/伪造 magic/类型不符/空内容/超限；返回解码后的内存字节。
 */
export function validateAttachments(list, limits = SANDBOX_LIMITS) {
  const fail = (status, error, message) => ({ ok: false, status, error, message });
  if (!Array.isArray(list)) return fail(400, 'bad_attachments', 'attachments 必须是数组');
  if (list.length > limits.maxAttachments) {
    return fail(400, 'too_many_attachments', `单条消息最多 ${limits.maxAttachments} 个附件`);
  }
  const out = [];
  let total = 0;
  for (const item of list) {
    const dataUrl =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof item.dataUrl === 'string'
          ? item.dataUrl
          : null;
    if (!dataUrl) return fail(400, 'bad_attachment', '附件缺少 dataUrl');
    if (dataUrl.length > Math.ceil((limits.maxAttachmentBytes * 4) / 3) + 64) {
      return fail(400, 'attachments_too_large', '附件过大');
    }
    const m = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    if (!m) {
      if (/^data:image\/svg\+xml/i.test(dataUrl)) {
        return fail(400, 'unsupported_image_type', '不接受 SVG 图片');
      }
      return fail(400, 'bad_attachment', '附件仅支持 PNG/JPEG/GIF/WebP 的 base64 data URL');
    }
    const declared = m[1];
    const b64 = m[2];
    if (b64.length % 4 !== 0) return fail(400, 'bad_attachment', '附件 base64 不合法');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return fail(400, 'bad_attachment', '附件内容为空');
    if (buf.toString('base64') !== b64) return fail(400, 'bad_attachment', '附件 base64 不合法');
    const detected = detectImageMime(buf);
    if (!detected) return fail(400, 'bad_magic', '附件内容不是受支持的图片（magic 校验失败）');
    if (detected !== declared) return fail(400, 'mime_mismatch', '附件声明类型与实际内容不一致');
    total += buf.length;
    if (total > limits.maxAttachmentBytes) {
      return fail(
        400,
        'attachments_too_large',
        `附件合计不能超过 ${Math.floor(limits.maxAttachmentBytes / (1024 * 1024))}MB`
      );
    }
    out.push({ mime: `image/${declared}`, buf, size: buf.length });
  }
  return { ok: true, value: out };
}

function baseHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  };
}

function sendJson(res, status, payload, extra = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...baseHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

function sendError(res, status, error, message, extra = {}) {
  sendJson(res, status, { ok: false, error, message }, extra);
}

function tokenMatches(given, expected) {
  if (typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function readCookie(req, name) {
  const raw = req.headers?.cookie;
  if (!raw) return '';
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

/** 有界读取请求体；超过上限立即返回 413（并继续排空，避免客户端写入卡死） */
function readBody(req, limit) {
  return new Promise((resolve) => {
    const cl = Number(req.headers['content-length']);
    if (Number.isFinite(cl) && cl > limit) {
      req.resume();
      resolve({ ok: false, status: 413, error: 'payload_too_large', message: '请求体过大' });
      return;
    }
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      resolve(result);
    };
    const onData = (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limit) {
        chunks.length = 0;
        finish({ ok: false, status: 413, error: 'payload_too_large', message: '请求体过大' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      finish({ ok: true, raw: Buffer.concat(chunks).toString('utf8') });
    };
    const onError = () => {
      finish({ ok: false, status: 400, error: 'bad_request', message: '读取请求体失败' });
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function parseJsonObject(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: true, value: {} };
  try {
    const v = JSON.parse(s);
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return { ok: false, error: 'bad_json', message: '请求体必须是 JSON 对象' };
    }
    return { ok: true, value: v };
  } catch {
    return { ok: false, error: 'bad_json', message: '请求体不是合法 JSON' };
  }
}

/**
 * 创建并启动沙盒服务。
 * @param {object} [options]
 * @param {number} [options.port] 监听端口，默认 0（由系统分配）；只绑 127.0.0.1
 * @param {string} [options.webDir] 静态页目录，默认 scripts/sandbox-web
 * @param {(msg:string)=>void} [options.log] 日志回调（默认静默）
 * @param {boolean} [options.keepData] 关闭时是否保留临时目录（默认删）
 * @param {number} [options.deltaMs] 假模型每段间隔（默认 35ms）
 * @param {number} [options.heartbeatMs] SSE 心跳间隔（默认 15000ms）
 * @param {number} [options.maxSse] SSE 连接上限（默认 8）
 * @param {number} [options.maxMessages] 消息环上限（默认 300）
 * @returns {Promise<object>} { server, host, port, origin, token, tmpDir, close, stats, ... }
 */
export async function createSandboxServer(options = {}) {
  const opts = {
    port: 0,
    webDir: DEFAULT_WEB_DIR,
    log: () => {},
    keepData: false,
    deltaMs: SANDBOX_LIMITS.deltaMs,
    heartbeatMs: SANDBOX_LIMITS.heartbeatMs,
    maxSse: SANDBOX_LIMITS.maxSse,
    maxMessages: SANDBOX_LIMITS.maxMessages,
    authPerSec: SANDBOX_LIMITS.authPerSec,
  };
  for (const key of Object.keys(opts)) {
    if (options[key] !== undefined) opts[key] = options[key];
  }
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const webDir = path.resolve(opts.webDir);

  const token = crypto.randomBytes(32).toString('hex');
  let tokenConsumed = false;
  const sessions = new Set();
  const authAttempts = [];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-sandbox-'));
  let closed = false;

  /** @type {Array<object>} 消息环（≤maxMessages） */
  const messages = [];
  /** @type {Map<string,{id:string,mime:string,buf:Buffer,size:number,at:number}>} 附件资产（仅内存） */
  const assets = new Map();
  let assetCounter = 0;
  let seqCounter = 0;
  let idCounter = 0;
  let replyCounter = 0;

  /** @type {Array<{res:import('node:http').ServerResponse, heartbeat:any, cleanup:()=>void}>} */
  const sseClients = new Set();
  const replyTimers = new Set();
  const heartbeatTimers = new Set();
  const queue = [];
  let activeJob = null;

  function broadcast(event, data) {
    const idLine =
      event === 'message' && data && Number.isInteger(data.seq) ? `id: ${data.seq}\n` : '';
    const frame = `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...sseClients]) {
      try {
        if (!client.res.writableEnded && !client.res.destroyed) client.res.write(frame);
      } catch {
        /* 单个连接写失败不影响其它连接 */
      }
    }
  }

  function pushMessage(msg) {
    ringPush(messages, msg, opts.maxMessages);
    return msg;
  }

  function cancelReplies() {
    for (const t of replyTimers) clearTimeout(t);
    replyTimers.clear();
    for (const job of queue) job.cancelled = true;
    queue.length = 0;
    if (activeJob) {
      activeJob.cancelled = true;
      activeJob = null;
    }
  }

  function pumpReplies() {
    if (activeJob || !queue.length) return;
    const job = queue.shift();
    activeJob = job;
    const full = echoModel(job.text, {
      kind: job.kind,
      userName: job.userName,
      images: job.images || 0,
      quote: job.quote || null,
    });
    const parts = splitSegments(full);
    let index = 0;
    const step = () => {
      if (job.timer) {
        replyTimers.delete(job.timer);
        job.timer = null;
      }
      if (job.cancelled) return;
      if (index < parts.length) {
        const delta = parts[index++];
        broadcast('delta', { id: job.replyId, delta, conversationId: job.convId });
        const timer = setTimeout(step, opts.deltaMs);
        replyTimers.add(timer);
        job.timer = timer;
        return;
      }
      const outMsg = {
        id: job.replyId,
        seq: ++seqCounter,
        direction: 'out',
        kind: job.kind,
        conversationId: job.convId,
        userId: 'bot',
        userName: '沙盒机器人',
        text: full,
        mentioned: false,
        replyTo: null,
        quote: null,
        attachments: [],
        at: Date.now(),
      };
      pushMessage(outMsg);
      broadcast('message', outMsg);
      broadcast('done', { id: job.replyId, conversationId: job.convId });
      if (activeJob === job) activeJob = null;
      pumpReplies();
    };
    const first = setTimeout(() => {
      step();
    }, opts.deltaMs);
    replyTimers.add(first);
    job.timer = first;
  }

  function enqueueReply(job) {
    queue.push(job);
    pumpReplies();
  }

  function doReset() {
    cancelReplies();
    messages.length = 0;
    assets.clear();
    assetCounter = 0;
    seqCounter = 0;
    idCounter = 0;
    replyCounter = 0;
    broadcast('reset', { seq: 0 });
  }

  function sessionOf(req) {
    const sid = readCookie(req, 'roost_sandbox');
    if (!sid) return '';
    if (!/^[0-9a-f]{64}$/.test(sid)) return '';
    return sessions.has(sid) ? sid : '';
  }

  let listenPort = Number(opts.port) || 0;

  const staticMap = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/sandbox.css': ['sandbox.css', 'text/css; charset=utf-8'],
    '/sandbox.js': ['sandbox.js', 'text/javascript; charset=utf-8'],
  };

  async function handle(req, res) {
    const hostHeader = String(req.headers.host ?? '').trim().toLowerCase();
    if (!isAllowedHost(hostHeader, listenPort)) {
      sendError(res, 403, 'forbidden_host', 'Host 必须是本机回环地址且端口一致');
      return;
    }
    const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      sendError(res, 403, 'forbidden_cross_site', '拒绝跨站请求');
      return;
    }

    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', `http://${hostHeader}`).pathname;
    } catch {
      sendError(res, 400, 'bad_url', '请求地址不合法');
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'POST') {
      const origin = req.headers.origin;
      if (!isAllowedOrigin(origin, hostHeader)) {
        sendError(res, 403, 'forbidden_origin', 'Origin 缺失、为 null 或与本机不同源');
        return;
      }
      if (req.headers['x-roost-sandbox'] !== '1') {
        sendError(res, 403, 'forbidden_header', '缺少 X-Roost-Sandbox: 1');
        return;
      }
      const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') {
        sendError(res, 415, 'unsupported_media_type', 'Content-Type 必须是 application/json');
        return;
      }
    }

    /* ---------- 静态页（无鉴权，只含骨架与公开脚本） ---------- */
    if (pathname === '/' || pathname === '/sandbox.css' || pathname === '/sandbox.js') {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', '静态资源只支持 GET');
        return;
      }
      const [file, type] = staticMap[pathname];
      let buf;
      try {
        buf = fs.readFileSync(path.join(webDir, file));
      } catch {
        sendError(res, 404, 'not_found', '静态文件不存在');
        return;
      }
      res.writeHead(200, {
        ...baseHeaders(),
        'Content-Security-Policy': SANDBOX_CSP,
        'Content-Type': type,
        'Content-Length': buf.length,
      });
      res.end(buf);
      return;
    }

    /* ---------- POST /api/auth：一次性口令换会话 cookie ---------- */
    if (pathname === '/api/auth') {
      if (method !== 'POST') {
        sendError(res, 405, 'method_not_allowed', '/api/auth 只支持 POST');
        return;
      }
      const now = Date.now();
      while (authAttempts.length && now - authAttempts[0] > 1000) authAttempts.shift();
      if (authAttempts.length >= opts.authPerSec) {
        sendError(res, 429, 'rate_limited', '认证尝试过于频繁，请稍后再试');
        return;
      }
      authAttempts.push(now);
      const body = await readBody(req, SANDBOX_LIMITS.authBody);
      if (!body.ok) {
        sendError(res, body.status, body.error, body.message);
        return;
      }
      const parsed = parseJsonObject(body.raw);
      if (!parsed.ok) {
        sendError(res, 400, parsed.error, parsed.message);
        return;
      }
      const given = parsed.value.token;
      if (tokenConsumed || !tokenMatches(given, token)) {
        sendError(res, 401, 'unauthorized', '口令无效或已使用');
        return;
      }
      tokenConsumed = true;
      const sid = crypto.randomBytes(32).toString('hex');
      sessions.add(sid);
      log('sandbox: 会话已建立（一次性口令已失效）');
      sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `roost_sandbox=${sid}; HttpOnly; SameSite=Strict; Path=/`,
      });
      return;
    }

    /* ---------- 需要会话 cookie 的 API ---------- */
    const needsSession =
      pathname === '/api/state' ||
      pathname === '/api/stream' ||
      pathname === '/api/send' ||
      pathname === '/api/reset' ||
      pathname === '/api/assets' ||
      pathname.startsWith('/api/assets/');
    if (needsSession) {
      if (!sessionOf(req)) {
        sendError(res, 401, 'unauthorized', '需要有效会话（请先 POST /api/auth）');
        return;
      }
    }

    /* ---------- P1 资产端点：GET /api/assets/<id>（仅内存字节） ---------- */
    if (pathname === '/api/assets' || pathname.startsWith('/api/assets/')) {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', '/api/assets/<id> 只支持 GET');
        return;
      }
      const assetId = pathname.startsWith('/api/assets/') ? pathname.slice('/api/assets/'.length) : '';
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(assetId)) {
        sendError(res, 404, 'not_found', '资产不存在');
        return;
      }
      const asset = assets.get(assetId);
      if (!asset) {
        sendError(res, 404, 'not_found', '资产不存在');
        return;
      }
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, {
        ...baseHeaders(),
        'Content-Security-Policy': SANDBOX_ASSET_CSP,
        'Content-Type': asset.mime,
        'Content-Length': asset.buf.length,
        'Content-Disposition': 'inline',
      });
      res.end(asset.buf);
      return;
    }

    if (pathname === '/api/state') {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', '/api/state 只支持 GET');
        return;
      }
      sendJson(res, 200, {
        ok: true,
        self: { name: '沙盒机器人' },
        users: publicUsers(),
        scenes: [...SANDBOX_SCENES],
        conversations: publicConversations(),
        messages: messages.map((m) => ({ ...m })),
        seq: seqCounter,
        assets: assets.size,
        model: 'echo',
        limits: {
          maxText: SANDBOX_LIMITS.maxText,
          maxBody: SANDBOX_LIMITS.maxBody,
          maxTextBody: SANDBOX_LIMITS.maxTextBody,
          maxMessages: opts.maxMessages,
          maxSse: opts.maxSse,
          maxUsers: SANDBOX_LIMITS.maxUsers,
          maxAttachments: SANDBOX_LIMITS.maxAttachments,
          maxAttachmentBytes: SANDBOX_LIMITS.maxAttachmentBytes,
          deltaMs: opts.deltaMs,
          minSegments: SANDBOX_LIMITS.minSegments,
          maxSegments: SANDBOX_LIMITS.maxSegments,
        },
      });
      return;
    }

    if (pathname === '/api/stream') {
      if (method !== 'GET') {
        sendError(res, 405, 'method_not_allowed', '/api/stream 只支持 GET');
        return;
      }
      if (sseClients.size >= opts.maxSse) {
        sendError(res, 503, 'too_many_connections', `SSE 连接已达上限（${opts.maxSse}）`);
        return;
      }
      let sinceRaw = null;
      try {
        const u = new URL(req.url || '/', `http://${hostHeader}`);
        sinceRaw = u.searchParams.get('since');
      } catch {
        sinceRaw = null;
      }
      if (sinceRaw === null || sinceRaw === '') {
        const hdr = req.headers['last-event-id'];
        if (hdr !== undefined && hdr !== null && String(hdr).trim() !== '') {
          sinceRaw = String(hdr).trim();
        }
      }
      let since = null;
      if (sinceRaw !== null && /^\d{1,12}$/.test(String(sinceRaw).trim())) {
        const n = Number(String(sinceRaw).trim());
        if (Number.isSafeInteger(n) && n >= 0 && n <= seqCounter) since = n;
      }
      res.writeHead(200, {
        ...baseHeaders(),
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      const client = { res, heartbeat: null, cleanup: () => {} };
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (client.heartbeat) {
          clearInterval(client.heartbeat);
          heartbeatTimers.delete(client.heartbeat);
          client.heartbeat = null;
        }
        sseClients.delete(client);
      };
      client.cleanup = cleanup;
      sseClients.add(client);
      if (since === null) {
        const snapshot = {
          self: { name: '沙盒机器人' },
          users: publicUsers(),
          scenes: [...SANDBOX_SCENES],
          conversations: publicConversations(),
          messages: messages.map((m) => ({ ...m })),
          seq: seqCounter,
          model: 'echo',
        };
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
      } else {
        const missed = messages
          .filter((m) => m.seq > since)
          .sort((a, b) => a.seq - b.seq);
        const snapshot = {
          self: { name: '沙盒机器人' },
          users: publicUsers(),
          scenes: [...SANDBOX_SCENES],
          conversations: publicConversations(),
          messages: [],
          seq: seqCounter,
          model: 'echo',
          since,
          replayed: missed.length,
        };
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);
        for (const m of missed) {
          res.write(`id: ${m.seq}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
        }
      }
      const heartbeat = setInterval(() => {
        try {
          if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
        } catch {
          cleanup();
        }
      }, opts.heartbeatMs);
      client.heartbeat = heartbeat;
      heartbeatTimers.add(heartbeat);
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);
      return;
    }

    if (pathname === '/api/send') {
      if (method !== 'POST') {
        sendError(res, 405, 'method_not_allowed', '/api/send 只支持 POST');
        return;
      }
      const body = await readBody(req, SANDBOX_LIMITS.maxBody);
      if (!body.ok) {
        sendError(res, body.status, body.error, body.message, { Connection: 'close' });
        return;
      }
      const parsed = parseJsonObject(body.raw);
      if (!parsed.ok) {
        sendError(res, 400, parsed.error, parsed.message);
        return;
      }
      const rawAtt = rawAttachmentItems(parsed.value);
      if (!rawAtt.ok) {
        sendError(res, 400, rawAtt.error, rawAtt.message);
        return;
      }
      if (
        Buffer.byteLength(body.raw, 'utf8') > SANDBOX_LIMITS.maxTextBody &&
        rawAtt.items.length === 0
      ) {
        sendError(res, 413, 'payload_too_large', '请求体过大', { Connection: 'close' });
        return;
      }
      const checkedAtt = validateAttachments(rawAtt.items, SANDBOX_LIMITS);
      if (!checkedAtt.ok) {
        sendError(res, checkedAtt.status, checkedAtt.error, checkedAtt.message);
        return;
      }
      const checked = validateSendInput(parsed.value, SANDBOX_LIMITS, {
        allowEmptyText: checkedAtt.value.length > 0,
      });
      if (!checked.ok) {
        sendError(res, checked.status, checked.error, checked.message);
        return;
      }
      const { kind, userId, user, userName, text, mentioned } = checked.value;
      const convId = conversationIdOf(kind, userId);

      let replyTo = null;
      let quote = null;
      const rawReply = parsed.value.replyTo;
      if (rawReply !== undefined && rawReply !== null && rawReply !== '') {
        if (typeof rawReply !== 'string' || rawReply.length > 64) {
          sendError(res, 400, 'bad_reply', 'replyTo 必须是消息 id 字符串');
          return;
        }
        const target = messages.find((m) => m.id === rawReply);
        if (!target || target.conversationId !== convId) {
          sendError(res, 400, 'unknown_reply', '引用的消息不存在或不在当前会话');
          return;
        }
        replyTo = target.id;
        quote = {
          id: target.id,
          direction: target.direction,
          userId: target.userId,
          userName: target.userName,
          text: [...String(target.text ?? '')].slice(0, 120).join(''),
        };
      }

      const attachments = checkedAtt.value.map((a) => {
        const id = `a${(++assetCounter).toString(36)}_${crypto.randomBytes(8).toString('hex')}`;
        assets.set(id, { id, mime: a.mime, buf: a.buf, size: a.size, at: Date.now() });
        return { id, url: `/api/assets/${id}`, mime: a.mime, size: a.size };
      });

      const evtText = text || (attachments.length ? '[图片]' : text);
      const persona = personaOf(user);
      const evt = buildFakeEvent({
        kind: kind === 'private' ? 'c2c' : 'group',
        chatId: kind === 'private' ? `sandbox:c2c:${userId}` : 'sandbox:group',
        chatName: kind === 'private' ? '' : '测试群',
        name: userName,
        openid: `SBX_${persona.id.toUpperCase()}`,
        text: evtText,
        mentioned,
      });
      const chat = chatOf(evt);
      const rendered = renderInbound(evt);
      const msg = {
        id: `m${++idCounter}`,
        seq: ++seqCounter,
        direction: 'in',
        kind: chat.scene === 'c2c' ? 'private' : 'group',
        conversationId: convId,
        userId: user.id,
        userName,
        text: rendered,
        mentioned,
        replyTo,
        quote,
        attachments,
        at: Date.now(),
      };
      pushMessage(msg);
      broadcast('message', msg);
      const replyId = `r${++replyCounter}`;
      enqueueReply({
        replyId,
        kind: msg.kind,
        convId,
        userId: user.id,
        userName,
        text: evtText,
        images: attachments.length,
        quote,
        replyTo,
      });
      sendJson(res, 200, { ok: true, id: msg.id, msgId: msg.id, replyId, attachments });
      return;
    }

    if (pathname === '/api/reset') {
      if (method !== 'POST') {
        sendError(res, 405, 'method_not_allowed', '/api/reset 只支持 POST');
        return;
      }
      const body = await readBody(req, SANDBOX_LIMITS.maxTextBody);
      if (!body.ok) {
        sendError(res, body.status, body.error, body.message, { Connection: 'close' });
        return;
      }
      const parsed = parseJsonObject(body.raw);
      if (!parsed.ok) {
        sendError(res, 400, parsed.error, parsed.message);
        return;
      }
      doReset();
      sendJson(res, 200, { ok: true });
      return;
    }

    sendError(res, 404, 'not_found', '未找到该路径');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log(`sandbox: 请求处理异常 ${err?.message ?? err}`);
      if (!res.headersSent) {
        sendError(res, 500, 'internal_error', '沙盒内部错误');
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    });
  });
  server.on('clientError', (_err, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } catch {
      /* ignore */
    }
  });

  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    server.once('error', onErr);
    server.listen(listenPort, LOOPBACK, () => {
      server.off('error', onErr);
      resolve();
    });
  });
  const addr = server.address();
  listenPort = typeof addr === 'object' && addr ? addr.port : listenPort;

  async function close() {
    if (closed) return;
    closed = true;
    cancelReplies();
    for (const iv of heartbeatTimers) clearInterval(iv);
    heartbeatTimers.clear();
    for (const client of [...sseClients]) {
      try {
        client.cleanup();
        if (!client.res.writableEnded) client.res.end();
      } catch {
        /* ignore */
      }
    }
    sseClients.clear();
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    if (!opts.keepData) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  function stats() {
    return {
      sse: sseClients.size,
      replyTimers: replyTimers.size,
      heartbeats: heartbeatTimers.size,
      timers: replyTimers.size + heartbeatTimers.size,
      messages: messages.length,
      assets: assets.size,
      seq: seqCounter,
      sessions: sessions.size,
      tokenConsumed,
      closed,
    };
  }

  return {
    server,
    host: LOOPBACK,
    port: listenPort,
    origin: `http://${LOOPBACK}:${listenPort}`,
    token,
    tmpDir,
    close,
    stats,
    reset: doReset,
    /** 供测试/诊断用的内部句柄（只读） */
    _timers: replyTimers,
    _heartbeats: heartbeatTimers,
    _sessions: sessions,
    _messages: messages,
    _assets: assets,
    _webDir: webDir,
  };
}

export default createSandboxServer;
