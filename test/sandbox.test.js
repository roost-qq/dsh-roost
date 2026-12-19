import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  createSandboxServer,
  echoModel,
  splitSegments,
  ringPush,
  validateSendInput,
  isAllowedHost,
  isAllowedOrigin,
  SANDBOX_CSP,
  SANDBOX_LIMITS,
  SANDBOX_USERS,
} from '../scripts/sandbox-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'sandbox.mjs');
const SERVER_FILE = path.join(ROOT, 'scripts', 'sandbox-server.mjs');
const WEB_DIR = path.join(ROOT, 'scripts', 'sandbox-web');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(fn, timeout = 4000, step = 25) {
  const start = Date.now();
  for (;;) {
    if (await fn()) return true;
    if (Date.now() - start > timeout) return false;
    await sleep(step);
  }
}

function rawRequest(port, { method = 'GET', path: urlPath = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    const lower = {};
    for (const k of Object.keys(h)) lower[k.toLowerCase()] = k;
    let payload = null;
    if (body !== undefined) {
      payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      if (!lower['content-type']) h['Content-Type'] = 'application/json';
      if (!lower['content-length']) h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function authHeaders(port, extra = {}) {
  return {
    Origin: `http://127.0.0.1:${port}`,
    'X-Roost-Sandbox': '1',
    ...extra,
  };
}

async function doAuth(port, token, extra = {}) {
  const r = await rawRequest(port, {
    method: 'POST',
    path: '/api/auth',
    headers: authHeaders(port, extra),
    body: { token },
  });
  const sc = r.headers['set-cookie'];
  const first = Array.isArray(sc) ? sc[0] : sc || '';
  const cookie = first ? first.split(';')[0] : '';
  return { res: r, cookie, setCookie: first };
}

function postApi(port, cookie, urlPath, body, extraHeaders = {}) {
  return rawRequest(port, {
    method: 'POST',
    path: urlPath,
    headers: authHeaders(port, { Cookie: cookie, ...extraHeaders }),
    body,
  });
}

function openSse(port, cookie, headers = {}) {
  return new Promise((resolve, reject) => {
    const client = {
      status: 0,
      headers: {},
      events: [],
      waiters: [],
      closed: false,
      res: null,
      close() {
        try {
          if (this.res) this.res.destroy();
        } catch {
          /* ignore */
        }
        try {
          this.req.destroy();
        } catch {
          /* ignore */
        }
      },
      waitFor(pred, ms = 8000) {
        if (pred(client.events)) return Promise.resolve(client.events);
        return new Promise((res2, rej2) => {
          const w = { pred, resolve: res2, reject: rej2 };
          w.timer = setTimeout(() => {
            const idx = client.waiters.indexOf(w);
            if (idx >= 0) client.waiters.splice(idx, 1);
            rej2(new Error('sse wait timeout'));
          }, ms);
          client.waiters.push(w);
        });
      },
    };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: '/api/stream',
        headers: { Cookie: cookie, Accept: 'text/event-stream', ...headers },
      },
      (res) => {
        client.status = res.statusCode;
        client.headers = res.headers;
        client.res = res;
        if (res.statusCode !== 200) {
          res.resume();
          resolve(client);
          return;
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            let ev = 'message';
            const dataLines = [];
            for (const line of block.split('\n')) {
              if (line.startsWith('event:')) ev = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            }
            const item = dataLines.length
              ? { event: ev, data: JSON.parse(dataLines.join('\n')) }
              : { event: 'comment', data: block };
            client.events.push(item);
            for (const w of [...client.waiters]) {
              if (w.pred(client.events)) {
                client.waiters.splice(client.waiters.indexOf(w), 1);
                clearTimeout(w.timer);
                w.resolve(client.events);
              }
            }
          }
        });
        res.on('close', () => {
          client.closed = true;
          for (const w of [...client.waiters]) {
            client.waiters.splice(client.waiters.indexOf(w), 1);
            clearTimeout(w.timer);
            w.reject(new Error('sse closed'));
          }
        });
        resolve(client);
      }
    );
    client.req = req;
    req.on('error', (err) => {
      if (!client.res) reject(err);
    });
    req.end();
  });
}

async function startSandbox(extra = {}) {
  const s = await createSandboxServer({ port: 0, log: () => {}, ...extra });
  return s;
}

function listSandboxTmp() {
  try {
    return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('roost-sandbox-'));
  } catch {
    return [];
  }
}

function waitPortClosed(port, timeout = 4000) {
  const start = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const finish = (closed) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        if (closed) return resolve(true);
        if (Date.now() - start > timeout) return resolve(false);
        setTimeout(attempt, 80);
      };
      sock.once('connect', () => finish(false));
      sock.once('error', () => finish(true));
      sock.setTimeout(500, () => finish(true));
    };
    attempt();
  });
}

function assertErrorShape(res, status) {
  assert.equal(res.status, status);
  assert.equal(res.json && res.json.ok, false);
  assert.equal(typeof res.json.error, 'string');
  assert.equal(typeof res.json.message, 'string');
  assert.ok(res.json.message.length > 0);
}

/* ------------------------------------------------------------------ */
/* T1 绑定与 Host                                                      */
/* ------------------------------------------------------------------ */
test('T1 绑定与 Host：只监听 127.0.0.1，Host 白名单校验', async () => {
  const s = await startSandbox();
  try {
    const addr = s.server.address();
    assert.equal(addr.address, '127.0.0.1');
    assert.ok(addr.port > 0);
    assert.equal(s.port, addr.port);
    assert.equal(s.host, '127.0.0.1');
    assert.ok(isAllowedHost(`127.0.0.1:${s.port}`, s.port));
    assert.ok(isAllowedHost(`localhost:${s.port}`, s.port));
    assert.ok(!isAllowedHost(`127.0.0.1:${s.port + 1}`, s.port));
    assert.ok(!isAllowedHost('evil.example:1234', s.port));

    const bad = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Host: 'evil.example:1234' },
    });
    assertErrorShape(bad, 403);

    const badPort = await rawRequest(s.port, {
      path: '/',
      headers: { Host: `127.0.0.1:${s.port + 1}` },
    });
    assertErrorShape(badPort, 403);

    const okLocal = await rawRequest(s.port, { path: '/', headers: { Host: `localhost:${s.port}` } });
    assert.equal(okLocal.status, 200);
    const okIp = await rawRequest(s.port, { path: '/' });
    assert.equal(okIp.status, 200);

    const src = fs.readFileSync(SERVER_FILE, 'utf8');
    assert.ok(!src.includes('0.0.0.0'), '服务端源码不应出现 0.0.0.0 绑定');
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T2 一次性口令与会话                                                 */
/* ------------------------------------------------------------------ */
test('T2 一次性口令与会话：timingSafeEqual、首次消费失效、HttpOnly cookie', async () => {
  const s = await startSandbox();
  try {
    const wrong = await doAuth(s.port, '0'.repeat(64));
    assert.ok([401, 403].includes(wrong.res.status));
    assert.equal(wrong.res.json.ok, false);

    const good = await doAuth(s.port, s.token);
    assert.equal(good.res.status, 200);
    assert.equal(good.res.json.ok, true);
    assert.match(good.setCookie, /HttpOnly/i);
    assert.match(good.setCookie, /SameSite=Strict/i);
    assert.match(good.setCookie, /Path=\//i);
    assert.match(good.cookie, /^roost_sandbox=[0-9a-f]{64}$/);

    const reuse = await doAuth(s.port, s.token);
    assert.ok([401, 403].includes(reuse.res.status));
    assert.equal(reuse.res.json.ok, false);

    const noCookieState = await rawRequest(s.port, { path: '/api/state' });
    assertErrorShape(noCookieState, 401);

    const noCookieStream = await rawRequest(s.port, { path: '/api/stream' });
    assertErrorShape(noCookieStream, 401);

    const fakeSid = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Cookie: `roost_sandbox=${'a'.repeat(64)}` },
    });
    assertErrorShape(fakeSid, 401);

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: good.cookie } });
    assert.equal(state.status, 200);
    assert.equal(state.json.ok, true);
    assert.equal(state.json.self.name, '沙盒机器人');
    assert.equal(state.json.users.length, 3);
    assert.deepEqual(state.json.scenes, ['private', 'group']);
    assert.equal(state.json.model, 'echo');
    assert.ok(!state.text.includes(s.token), 'state 不应包含一次性口令');
    assert.ok(!state.text.includes('roost_sandbox'), 'state 不应包含 cookie/sid');
    assert.ok(!/Set-Cookie/i.test(JSON.stringify(state.headers)));
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T3 Origin / CSRF                                                    */
/* ------------------------------------------------------------------ */
test('T3 Origin/CSRF：跨站/缺 Origin/null/缺自定义头/错 Content-Type/跨站 Fetch 全拒且无 CORS 头', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const cookie = auth.cookie;
    const base = { kind: 'private', userId: 'owner', text: '正常一条' };

    const ok = await postApi(s.port, cookie, '/api/send', base);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);

    const crossOrigin = await postApi(s.port, cookie, '/api/send', base, {
      Origin: 'https://evil.example',
    });
    assertErrorShape(crossOrigin, 403);

    const noOrigin = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: { Cookie: cookie, 'X-Roost-Sandbox': '1', 'Content-Type': 'application/json' },
      body: base,
    });
    assertErrorShape(noOrigin, 403);

    const nullOrigin = await postApi(s.port, cookie, '/api/send', base, { Origin: 'null' });
    assertErrorShape(nullOrigin, 403);

    const hostMismatch = await postApi(s.port, cookie, '/api/send', base, {
      Origin: `http://localhost:${s.port}`,
    });
    assertErrorShape(hostMismatch, 403);

    const noHeader = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: {
        Cookie: cookie,
        Origin: `http://127.0.0.1:${s.port}`,
        'Content-Type': 'application/json',
      },
      body: base,
    });
    assertErrorShape(noHeader, 403);

    const textPlain = await postApi(s.port, cookie, '/api/send', base, {
      'Content-Type': 'text/plain',
    });
    assertErrorShape(textPlain, 415);

    const crossSite = await postApi(s.port, cookie, '/api/send', base, {
      'Sec-Fetch-Site': 'cross-site',
    });
    assertErrorShape(crossSite, 403);

    const crossSiteGet = await rawRequest(s.port, {
      path: '/api/state',
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' },
    });
    assertErrorShape(crossSiteGet, 403);

    assert.ok(isAllowedOrigin(`http://127.0.0.1:${s.port}`, `127.0.0.1:${s.port}`));
    assert.ok(!isAllowedOrigin('null', `127.0.0.1:${s.port}`));
    assert.ok(!isAllowedOrigin('', `127.0.0.1:${s.port}`));

    for (const r of [ok, crossOrigin, noOrigin, nullOrigin, noHeader, textPlain, crossSite, crossSiteGet]) {
      assert.equal(r.headers['access-control-allow-origin'], undefined);
      assert.equal(r.headers['access-control-allow-credentials'], undefined);
    }
    const page = await rawRequest(s.port, { path: '/' });
    assert.equal(page.headers['access-control-allow-origin'], undefined);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T4 安全头与静态                                                     */
/* ------------------------------------------------------------------ */
test('T4 安全头与静态：CSP/nosniff/no-store/no-referrer、无内联脚本/on*、无外部资源', async () => {
  const s = await startSandbox();
  try {
    for (const p of ['/', '/sandbox.css', '/sandbox.js']) {
      const r = await rawRequest(s.port, { path: p });
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.headers['referrer-policy'], 'no-referrer');
      const csp = r.headers['content-security-policy'];
      assert.ok(csp, `${p} 缺少 CSP`);
      assert.ok(csp.includes("default-src 'none'"));
      assert.ok(csp.includes("script-src 'self'"));
      assert.ok(csp.includes("style-src 'self'"));
      assert.ok(csp.includes("connect-src 'self'"));
      assert.ok(csp.includes("frame-ancestors 'none'"));
      assert.ok(csp.includes("object-src 'none'"));
      assert.ok(!csp.includes('unsafe-inline'));
      assert.ok(!csp.includes('unsafe-eval'));
      assert.equal(csp, SANDBOX_CSP);
    }

    const html = (await rawRequest(s.port, { path: '/' })).text;
    assert.ok(!/<script(?![^>]*\bsrc\s*=)/i.test(html), 'HTML 不应有内联脚本');
    assert.ok(!/<style/i.test(html), 'HTML 不应有内联样式块');
    assert.ok(!/\son[a-z]+\s*=/i.test(html), 'HTML 不应有 on* 事件属性');
    assert.ok(!/https?:\/\//i.test(html), 'HTML 不应引用外部资源');

    const css = fs.readFileSync(path.join(WEB_DIR, 'sandbox.css'), 'utf8');
    const js = fs.readFileSync(path.join(WEB_DIR, 'sandbox.js'), 'utf8');
    assert.ok(!/https?:\/\//i.test(css), 'CSS 不应引用外部资源');
    assert.ok(!/https?:\/\//i.test(js), '页面脚本不应引用外部资源');
    assert.ok(!/innerHTML/i.test(js), '页面脚本不应使用 innerHTML');
    assert.ok(!/@import/i.test(css));

    const unknown = await rawRequest(s.port, { path: '/nope' });
    assertErrorShape(unknown, 404);
    const traversal = await rawRequest(s.port, { path: '/..%2fpackage.json' });
    assertErrorShape(traversal, 404);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T5 P0 全流程                                                        */
/* ------------------------------------------------------------------ */
test('T5 假入站 + 流式 SSE 全流程：snapshot → 入站 message → deltas → out message → done', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    assert.equal(sse.status, 200);
    assert.ok(String(sse.headers['content-type']).includes('text/event-stream'));
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));
    const snap = sse.events.find((e) => e.event === 'snapshot').data;
    assert.equal(snap.model, 'echo');
    assert.equal(snap.users.length, 3);
    assert.equal(snap.messages.length, 0);

    const text = '在吗，今天天气不错';
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text,
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.json.ok, true);
    assert.equal(typeof sent.json.id, 'string');
    const replyId = sent.json.replyId;
    assert.ok(replyId);

    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === replyId), 10000);

    const inMsg = sse.events.find(
      (e) => e.event === 'message' && e.data.direction === 'in' && e.data.id === sent.json.id
    );
    const outMsg = sse.events.find(
      (e) => e.event === 'message' && e.data.direction === 'out' && e.data.id === replyId
    );
    const deltas = sse.events.filter((e) => e.event === 'delta' && e.data.id === replyId);
    const doneIdx = sse.events.findIndex((e) => e.event === 'done' && e.data.id === replyId);
    assert.ok(inMsg, '应收到入站 message');
    assert.ok(outMsg, '应收到出站 message');
    assert.ok(deltas.length >= 12 && deltas.length <= 24, `分段数应在 12-24：${deltas.length}`);

    const firstDeltaIdx = sse.events.findIndex((e) => e.event === 'delta' && e.data.id === replyId);
    const outIdx = sse.events.indexOf(outMsg);
    const inIdx = sse.events.indexOf(inMsg);
    assert.ok(inIdx < firstDeltaIdx, '入站 message 应在 delta 之前');
    assert.ok(firstDeltaIdx < outIdx, 'delta 应在 out message 之前');
    assert.ok(outIdx < doneIdx, 'out message 应在 done 之前');

    const joined = deltas.map((e) => e.data.delta).join('');
    assert.equal(joined, outMsg.data.text);
    assert.equal(outMsg.data.userName, '沙盒机器人');
    assert.equal(outMsg.data.direction, 'out');
    assert.ok(joined.includes('（沙盒假模型回显）'));
    assert.ok(joined.includes(text.slice(0, 80)));
    assert.equal(outMsg.data.text, echoModel(text, { kind: 'private', userName: '主人' }));

    const state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.messages.length, 2);
    assert.deepEqual(
      state.json.messages.map((m) => m.direction),
      ['in', 'out']
    );
    assert.deepEqual(
      state.json.messages.map((m) => m.seq),
      [1, 2]
    );
    assert.equal(state.json.messages[0].text, text);
    assert.equal(state.json.messages[1].text, outMsg.data.text);
    assert.equal(state.json.messages[1].userName, '沙盒机器人');

    // 纯函数：分段数与拼接守恒
    const full = echoModel('x'.repeat(300), { kind: 'group', userName: '小群友' });
    const parts = splitSegments(full);
    assert.ok(parts.length >= 12 && parts.length <= 24);
    assert.equal(parts.join(''), full);
    assert.equal(echoModel('a'.repeat(200), { kind: 'private', userName: '主人' }).includes('a'.repeat(80)), true);
    assert.ok(!echoModel('a'.repeat(200), { kind: 'private', userName: '主人' }).includes('a'.repeat(81)));

    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T6 群聊 / 点名 / 排队 / 清空                                        */
/* ------------------------------------------------------------------ */
test('T6 群聊/点名/排队/清空：mentioned 区分、FIFO 不串 id、reset 清空并取消进行中回复', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'snapshot'));

    const m1 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'member',
      text: '群里点名测试',
      mentioned: true,
    });
    assert.equal(m1.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === m1.json.replyId), 10000);

    const m2 = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'group',
      userId: 'stranger',
      text: '群里没点名',
      mentioned: false,
    });
    assert.equal(m2.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === m2.json.replyId), 10000);

    let state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    const ins = state.json.messages.filter((m) => m.direction === 'in');
    assert.equal(ins.length, 2);
    assert.equal(ins[0].mentioned, true);
    assert.equal(ins[0].kind, 'group');
    assert.equal(ins[0].userId, 'member');
    assert.equal(ins[0].userName, '小群友');
    assert.equal(ins[1].mentioned, false);
    assert.equal(ins[1].userId, 'stranger');
    assert.equal(ins[1].userName, '路人');

    // 快速连发 2 条：FIFO、各自完整、不串 id
    const [q1, q2] = await Promise.all([
      postApi(s.port, auth.cookie, '/api/send', { kind: 'private', userId: 'owner', text: '排队一' }),
      postApi(s.port, auth.cookie, '/api/send', { kind: 'private', userId: 'owner', text: '排队二' }),
    ]);
    assert.equal(q1.status, 200);
    assert.equal(q2.status, 200);
    assert.notEqual(q1.json.replyId, q2.json.replyId);
    await sse.waitFor(
      (ev) =>
        ev.some((e) => e.event === 'done' && e.data.id === q1.json.replyId) &&
        ev.some((e) => e.event === 'done' && e.data.id === q2.json.replyId),
      12000
    );

    const outOf = (id) => sse.events.find((e) => e.event === 'message' && e.data.id === id).data;
    const deltasOf = (id) => sse.events.filter((e) => e.event === 'delta' && e.data.id === id);
    const out1 = outOf(q1.json.replyId);
    const out2 = outOf(q2.json.replyId);
    assert.equal(deltasOf(q1.json.replyId).map((e) => e.data.delta).join(''), out1.text);
    assert.equal(deltasOf(q2.json.replyId).map((e) => e.data.delta).join(''), out2.text);
    assert.ok(out1.text.includes('排队一') && !out1.text.includes('排队二'));
    assert.ok(out2.text.includes('排队二') && !out2.text.includes('排队一'));
    const idx = (pred) => sse.events.findIndex(pred);
    const lastDelta1 = sse.events.map((e, i) => ({ e, i })).filter(({ e }) => e.event === 'delta' && e.data.id === q1.json.replyId).pop().i;
    const firstDelta2 = idx((e) => e.event === 'delta' && e.data.id === q2.json.replyId);
    assert.ok(lastDelta1 < firstDelta2, 'FIFO：第一条回复完成后才开始第二条');
    assert.ok(
      idx((e) => e.event === 'done' && e.data.id === q1.json.replyId) < firstDelta2,
      '第一条 done 应在第二条 delta 之前'
    );

    // 消息环上限 300
    const ring = [];
    for (let i = 0; i < 305; i++) ringPush(ring, i, SANDBOX_LIMITS.maxMessages);
    assert.equal(ring.length, 300);
    assert.equal(ring[0], 5);
    assert.equal(ring[299], 304);

    // reset：取消进行中回复、清空环与序号、广播 reset
    const beforeReset = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '重置前发送',
    });
    assert.equal(beforeReset.status, 200);
    const resetRes = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.json.ok, true);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'reset'));
    const resetIndex = sse.events.findIndex((e) => e.event === 'reset');
    await sleep(650);
    assert.ok(
      !sse.events.slice(resetIndex).some((e) => e.event === 'done' && e.data.id === beforeReset.json.replyId),
      'reset 后旧回复不应再发 done'
    );
    assert.ok(
      !sse.events.slice(resetIndex).some((e) => e.event === 'message'),
      'reset 后旧回复不应再发 message'
    );
    state = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
    assert.equal(state.json.messages.length, 0);
    assert.equal(state.json.seq, 0);
    assert.equal(s.stats().replyTimers, 0);
    assert.equal(s.stats().messages, 0);

    sse.close();
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T7 SSE 管理                                                         */
/* ------------------------------------------------------------------ */
test('T7 SSE 管理：未认证 401、上限 8 第 9 个 503、断开计数回落、心跳与定时器清理', async () => {
  const s = await startSandbox();
  try {
    const unauth = await rawRequest(s.port, { path: '/api/stream' });
    assertErrorShape(unauth, 401);
    const auth = await doAuth(s.port, s.token);
    const clients = [];
    for (let i = 0; i < 8; i++) {
      const c = await openSse(s.port, auth.cookie);
      assert.equal(c.status, 200, `第 ${i + 1} 个连接应成功`);
      clients.push(c);
    }
    await waitUntil(() => s.stats().sse === 8, 2000);
    assert.equal(s.stats().sse, 8);

    const ninth = await rawRequest(s.port, {
      path: '/api/stream',
      headers: { Cookie: auth.cookie, Accept: 'text/event-stream' },
    });
    assertErrorShape(ninth, 503);
    assert.equal(ninth.json.error, 'too_many_connections');

    clients[0].close();
    assert.ok(await waitUntil(() => s.stats().sse === 7, 3000), '断开后连接计数应回落');
    for (const c of clients.slice(1)) c.close();
    assert.ok(await waitUntil(() => s.stats().sse === 0, 3000));
  } finally {
    await s.close();
  }
  assert.equal(s.stats().timers, 0, 'stop 后不应残留定时器');
  assert.equal(s.stats().heartbeats, 0);
  assert.equal(s.stats().sse, 0);

  const hb = await startSandbox({ heartbeatMs: 60 });
  try {
    const auth = await doAuth(hb.port, hb.token);
    const sse = await openSse(hb.port, auth.cookie);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'comment' && String(e.data).includes('ping')), 2000);
    sse.close();
  } finally {
    await hb.close();
  }
  assert.equal(hb.stats().timers, 0, '关闭后心跳定时器应清空');
});

/* ------------------------------------------------------------------ */
/* T8 输入校验与限流                                                   */
/* ------------------------------------------------------------------ */
test('T8 输入校验与限流：空白/超长/非法 JSON/未知用户/超体/错类型 400/413/415，auth 超频 429', async () => {
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const cookie = auth.cookie;

    const blank = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '   ',
    });
    assertErrorShape(blank, 400);
    assert.equal(blank.json.error, 'empty_text');

    const tooLong = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: 'a'.repeat(4001),
    });
    assertErrorShape(tooLong, 413);
    assert.equal(tooLong.json.error, 'text_too_long');

    const unknownUser = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'nobody',
      text: '你好',
    });
    assertErrorShape(unknownUser, 400);
    assert.equal(unknownUser.json.error, 'unknown_user');

    const badKind = await postApi(s.port, cookie, '/api/send', {
      kind: 'guild',
      userId: 'owner',
      text: '你好',
    });
    assertErrorShape(badKind, 400);

    const badJson = await rawRequest(s.port, {
      method: 'POST',
      path: '/api/send',
      headers: authHeaders(s.port, { Cookie: cookie, 'Content-Type': 'application/json' }),
      body: '{bad',
    });
    assertErrorShape(badJson, 400);
    assert.equal(badJson.json.error, 'bad_json');

    const wrongType = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '你好',
    }, { 'Content-Type': 'text/plain' });
    assertErrorShape(wrongType, 415);

    const huge = await postApi(s.port, cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: 'x'.repeat(70 * 1024),
    });
    assertErrorShape(huge, 413);
    assert.equal(huge.json.error, 'payload_too_large');

    // 校验函数纯函数边界
    assert.equal(validateSendInput({ kind: 'private', userId: 'owner', text: 'ok' }).ok, true);
    assert.equal(validateSendInput({ kind: 'group', userId: 'owner', text: 'ok', mentioned: true }).value.mentioned, true);
    assert.equal(validateSendInput({ kind: 'private', userId: 'owner', text: 'ok', mentioned: true }).value.mentioned, false);
    assert.equal(SANDBOX_USERS.length, 3);
  } finally {
    await s.close();
  }

  // auth 限速：同一秒 6 次尝试 → 5 个 401 + 1 个 429
  const s2 = await startSandbox();
  try {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => doAuth(s2.port, 'f'.repeat(64)))
    );
    const statuses = results.map((r) => r.res.status).sort();
    assert.equal(statuses.filter((x) => x === 429).length, 1, `应有 1 个 429：${statuses}`);
    assert.equal(statuses.filter((x) => x === 401 || x === 403).length, 5);
    const limited = results.find((r) => r.res.status === 429);
    assertErrorShape(limited.res, 429);
    assert.equal(limited.res.json.error, 'rate_limited');
  } finally {
    await s2.close();
  }
});

/* ------------------------------------------------------------------ */
/* T10 数据隔离                                                        */
/* ------------------------------------------------------------------ */
test('T10 数据隔离：不碰 DSH_ROOST_DATA 哨兵目录、临时目录默认删、keepData 保留', async () => {
  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-sentinel-'));
  const marker = path.join(sentinelDir, 'marker.txt');
  const cfg = path.join(sentinelDir, 'config.json');
  fs.writeFileSync(marker, 'sentinel-content-188');
  fs.writeFileSync(cfg, '{"sentinel":true}');
  const before = {
    entries: fs.readdirSync(sentinelDir).sort(),
    markerText: fs.readFileSync(marker, 'utf8'),
    markerMtime: fs.statSync(marker).mtimeMs,
    cfgText: fs.readFileSync(cfg, 'utf8'),
    cfgMtime: fs.statSync(cfg).mtimeMs,
  };
  const oldEnv = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = sentinelDir;
  let s;
  let kept;
  try {
    s = await startSandbox();
    assert.ok(s.tmpDir.startsWith(path.join(os.tmpdir(), 'roost-sandbox-')));
    assert.notEqual(path.resolve(s.tmpDir), path.resolve(sentinelDir));
    const auth = await doAuth(s.port, s.token);
    const send = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '隔离检查',
    });
    assert.equal(send.status, 200);
    const finished = await waitUntil(async () => {
      const st = await rawRequest(s.port, { path: '/api/state', headers: { Cookie: auth.cookie } });
      return st.json.messages.length === 2;
    }, 8000);
    assert.ok(finished, '假回复应完成');
    const reset = await postApi(s.port, auth.cookie, '/api/reset', {});
    assert.equal(reset.status, 200);
    const tmpDir = s.tmpDir;
    await s.close();
    assert.equal(fs.existsSync(tmpDir), false, '默认 close 后应删除临时目录');

    assert.deepEqual(fs.readdirSync(sentinelDir).sort(), before.entries);
    assert.equal(fs.readFileSync(marker, 'utf8'), before.markerText);
    assert.equal(fs.statSync(marker).mtimeMs, before.markerMtime);
    assert.equal(fs.readFileSync(cfg, 'utf8'), before.cfgText);
    assert.equal(fs.statSync(cfg).mtimeMs, before.cfgMtime);

    kept = await startSandbox({ keepData: true });
    assert.equal(fs.existsSync(kept.tmpDir), true);
    await kept.close();
    assert.equal(fs.existsSync(kept.tmpDir), true, 'keepData 应保留临时目录');
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = oldEnv;
    if (s && fs.existsSync(s.tmpDir)) fs.rmSync(s.tmpDir, { recursive: true, force: true });
    if (kept && fs.existsSync(kept.tmpDir)) fs.rmSync(kept.tmpDir, { recursive: true, force: true });
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* T11 零外呼                                                          */
/* ------------------------------------------------------------------ */
test('T11 零外呼：静态扫描无宿主依赖/无外呼 API，运行时替换 fetch 为抛错桩仍走通', async () => {
  const files = [
    SERVER_FILE,
    CLI,
    path.join(WEB_DIR, 'sandbox.js'),
    path.join(WEB_DIR, 'index.html'),
    path.join(WEB_DIR, 'sandbox.css'),
  ];
  const importRe = /(?:from|import)\s*\(?\s*['"][^'"]*(?:host\.js|roost-host\.js|channel\.js|api-v1\.js)['"]/;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!importRe.test(src), `${path.basename(file)} 不应 import 宿主/通道模块`);
    assert.ok(!src.includes('fetch('), `${path.basename(file)} 不应出现 fetch(`);
    assert.ok(!src.includes('http.request'), `${path.basename(file)} 不应出现 http.request`);
    assert.ok(!src.includes('WebSocket'), `${path.basename(file)} 不应出现 WebSocket`);
  }
  const serverSrc = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.ok(!serverSrc.includes('DSH_ROOST_DATA'), '服务端不应读取 DSH_ROOST_DATA');
  assert.ok(!serverSrc.includes('roost-host'), '服务端不应引用 roost-host');

  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('沙盒不应发起网络请求');
  };
  const s = await startSandbox();
  try {
    const auth = await doAuth(s.port, s.token);
    const sse = await openSse(s.port, auth.cookie);
    const sent = await postApi(s.port, auth.cookie, '/api/send', {
      kind: 'private',
      userId: 'owner',
      text: '无外呼测试',
    });
    assert.equal(sent.status, 200);
    await sse.waitFor((ev) => ev.some((e) => e.event === 'done' && e.data.id === sent.json.replyId), 10000);
    const out = sse.events.find((e) => e.event === 'message' && e.data.id === sent.json.replyId);
    assert.ok(out.data.text.includes('无外呼测试'));
    sse.close();
  } finally {
    globalThis.fetch = oldFetch;
    await s.close();
  }
});

/* ------------------------------------------------------------------ */
/* T12 CLI 生命周期                                                    */
/* ------------------------------------------------------------------ */
test('T12 CLI 生命周期：--host 拒绝、URL 打印与认证、优雅退出码 0、临时目录清理、端口释放', async () => {
  const hostRejected = spawnSync(process.execPath, [CLI, '--host', '0.0.0.0'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.notEqual(hostRejected.status, 0, '--host 应非 0 退出');
  assert.match(String(hostRejected.stderr), /--host/);

  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: ROOT, encoding: 'utf8', timeout: 8000 });
  assert.equal(help.status, 0);
  assert.match(String(help.stdout), /用法/);

  const parseUrl = (text) => {
    const m = String(text).match(/http:\/\/127\.0\.0\.1:(\d+)\/#token=([0-9a-f]{64})/);
    return m ? { port: Number(m[1]), token: m[2] } : null;
  };

  // 直接 spawn：验证 URL 打印与 token 认证
  const beforeTmp = new Set(listSandboxTmp());
  const child = spawn(process.execPath, [CLI, '--port', '0'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c) => {
    out += c;
  });
  let parsed = null;
  const gotUrl = await waitUntil(() => {
    parsed = parseUrl(out);
    return !!parsed;
  }, 8000);
  assert.ok(gotUrl, `CLI 应打印入口 URL，实际 stdout=${JSON.stringify(out)}`);
  const directAuth = await doAuth(parsed.port, parsed.token);
  assert.equal(directAuth.res.status, 200);
  const directState = await rawRequest(parsed.port, {
    path: '/api/state',
    headers: { Cookie: directAuth.cookie },
  });
  assert.equal(directState.status, 200);
  const exitPromise = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const exit = await exitPromise;
  if (process.platform === 'win32') {
    // Windows 上 child.kill 是强制终止，不触发 JS 信号处理器；清理本次残留并让下面的 wrapper 验证优雅路径
    assert.ok(exit.code !== 0 || exit.signal);
    for (const name of listSandboxTmp()) {
      if (!beforeTmp.has(name)) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
    }
  } else {
    assert.equal(exit.code, 0, `SIGTERM 后退出码应为 0（实际 ${JSON.stringify(exit)}）`);
    assert.ok(await waitPortClosed(parsed.port), '退出后端口应释放');
    const after = listSandboxTmp().filter((n) => !beforeTmp.has(n));
    assert.equal(after.length, 0, `退出后不应残留临时目录：${after.join(',')}`);
  }

  // 优雅关闭路径（Windows 用 IPC 触发同一 SIGTERM 处理器；POSIX 用真实 SIGTERM 由上面覆盖）
  const wrapperCode = [
    'const u = process.argv[1];',
    'const extra = process.argv.slice(2);',
    'process.argv = [process.argv[0], "sandbox.mjs", ...extra];',
    'process.on("message", (m) => { if (m === "term") process.emit("SIGTERM"); });',
    'import(u);',
  ].join(' ');
  const runWrapper = (extraArgs = []) => {
    const c = spawn(process.execPath, ['-e', wrapperCode, pathToFileURL(CLI).href, ...extraArgs], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '';
    let stderr = '';
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d) => {
      stdout += d;
    });
    c.stderr.on('data', (d) => {
      stderr += d;
    });
    return { c, getOut: () => stdout, getErr: () => stderr };
  };

  const beforeGraceful = new Set(listSandboxTmp());
  const g = runWrapper(['--port', '0']);
  let gParsed = null;
  const gReady = await waitUntil(() => {
    gParsed = parseUrl(g.getOut());
    return !!gParsed;
  }, 8000);
  assert.ok(gReady, `优雅路径应打印入口 URL，实际 stdout=${JSON.stringify(g.getOut())}`);
  const gAuth = await doAuth(gParsed.port, gParsed.token);
  assert.equal(gAuth.res.status, 200);
  const gExitP = new Promise((resolve) => g.c.once('exit', (code, signal) => resolve({ code, signal })));
  g.c.send('term');
  const gExit = await gExitP;
  assert.equal(gExit.code, 0, `优雅退出码应为 0（实际 ${JSON.stringify(gExit)}）`);
  assert.ok(await waitPortClosed(gParsed.port), '优雅退出后端口应释放');
  assert.ok(
    await waitUntil(() => listSandboxTmp().filter((n) => !beforeGraceful.has(n)).length === 0, 3000),
    '优雅退出后应清理临时目录'
  );

  // --keep-data：保留临时目录并在 stderr 打印路径
  const k = runWrapper(['--port', '0', '--keep-data']);
  let kParsed = null;
  const kReady = await waitUntil(() => {
    kParsed = parseUrl(k.getOut());
    return !!kParsed;
  }, 8000);
  assert.ok(kReady, '--keep-data 应正常启动');
  const kAuth = await doAuth(kParsed.port, kParsed.token);
  assert.equal(kAuth.res.status, 200);
  const keptMatch = await waitUntil(() => /临时目录保留：(.+)/.test(k.getErr()), 3000);
  assert.ok(keptMatch, `--keep-data 应打印临时目录：${k.getErr()}`);
  const keptDir = k.getErr().match(/临时目录保留：(.+)/)[1].trim();
  const kExitP = new Promise((resolve) => k.c.once('exit', (code, signal) => resolve({ code, signal })));
  k.c.send('term');
  const kExit = await kExitP;
  assert.equal(kExit.code, 0);
  assert.equal(fs.existsSync(keptDir), true, '--keep-data 应保留临时目录');
  fs.rmSync(keptDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* T13 回归                                                            */
/* ------------------------------------------------------------------ */
test('T13 回归：node --check、check-lifecycle、check:ts-sync、pack 不含 scripts/sandbox*', async () => {
  for (const file of [SERVER_FILE, CLI, path.join(WEB_DIR, 'sandbox.js')]) {
    const r = spawnSync(process.execPath, ['--check', file], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, `node --check 失败：${file}\n${r.stderr}`);
  }

  const lifecycle = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'check-lifecycle.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(lifecycle.status, 0, `check-lifecycle 失败：\n${lifecycle.stdout}\n${lifecycle.stderr}`);

  const tsSync = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-ts.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  });
  assert.equal(tsSync.status, 0, `check:ts-sync 失败：\n${tsSync.stdout}\n${tsSync.stderr}`);

  const pack = spawnSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    timeout: 120000,
  });
  assert.equal(pack.status, 0, `npm pack --dry-run 失败：\n${pack.stdout}\n${pack.stderr}`);
  const text = String(pack.stdout);
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  assert.ok(start >= 0 && end > start, `无法解析 npm pack 输出：${text.slice(0, 400)}`);
  const data = JSON.parse(text.slice(start, end + 1));
  const files = data[0].files.map((f) => f.path);
  assert.equal(files.length, 353, `打包文件数应为 353（含 184 新增 src/security-recheck.js、189 新增 src/approval-relay.js、190 新增 src/ext-scope.js 与 191 新增 src/similar-text.js），实际 ${files.length}`);
  assert.ok(!files.some((f) => f.startsWith('scripts/sandbox')), 'scripts/sandbox* 不应进包');
  assert.ok(!files.some((f) => f.startsWith('test/sandbox')), 'test/sandbox* 不应进包');
});
