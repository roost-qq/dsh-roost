// 039：`<await-reply>` 内部控制标记 / user openid 外发剥离 + 成功后记录等待状态。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  stripAwaitReply, parseAwaitReply, createDecider, DEFAULT_POLICY,
} from '../src/roost-decide.js';
import { cleanOutbound } from '../src/outbound-clean.js';
import { parseOutboundActions, createActionRunner } from '../src/outbound-actions.js';
import { createRoostHostChannel } from '../src/channel.js';
import { buildQqToolDefs } from '../src/qq-tools.js';
import { narrowMsgSend } from '../src/ext-roost.js';

const OPENID = 'OPENID_9f8e7d6c5b4a3210';

/* ---------------- 剥离 ---------------- */

test('stripAwaitReply：末尾/中间/大小写/属性顺序/空白/未闭合变体全部移除', () => {
  const cases = [
    [`好的<await-reply user="${OPENID}" kind="image"/>`, '好的'],
    [`好的<AWAIT-REPLY kind="message"   user="${OPENID}" />`, '好的'],
    [`< await-reply  user = '${OPENID}'  kind = 'image'  />你好`, '你好'],
    [`第一句\n\n<await-reply user="${OPENID}" kind="image"/>\n\n第二句`, '第一句\n\n第二句'],
    [`<message>正文</message>\n<await-reply user="${OPENID}" kind="message"/>`, '<message>正文</message>'],
    [`正文<await-reply user="${OPENID}" kind="image"`, '正文'],
    [`正文<await-reply user="${OPENID}" kind="image"></await-reply>`, '正文'],
    [`<await-reply user="${OPENID}" kind="image"/>`, ''],
  ];
  for (const [input, want] of cases) {
    const got = stripAwaitReply(input);
    assert.equal(got, want, `剥离结果不符：${input}`);
    assert.doesNotMatch(got, /await-reply|OPENID_/i, '不得残留标记或 openid');
  }
});

test('parseAwaitReply：既有合法/非法用例与位置规则保持不变（含空白/大小写变体）', () => {
  assert.deepEqual(parseAwaitReply(`好的<await-reply user="u1" kind="image"/>`, ['u1']), { uid: 'u1', kind: 'image' });
  assert.deepEqual(
    parseAwaitReply(`<message>hi</message>\n<await-reply user="u1" kind="message"/>`, ['u1']),
    { uid: 'u1', kind: 'message' },
  );
  assert.equal(parseAwaitReply(`好的<await-reply user="u2" kind="image"/>`, ['u1']), undefined, '非参与者不认');
  assert.equal(parseAwaitReply(`好的<await-reply user="u1" kind="voice"/>`, ['u1']), undefined, '非法 kind 不认');
  assert.equal(parseAwaitReply('普通回复', ['u1']), undefined);
  assert.deepEqual(
    parseAwaitReply(`<AWAIT-REPLY kind = "IMAGE" user = 'u1' />`, ['u1']),
    { uid: 'u1', kind: 'image' },
    '属性顺序/空白/大小写变体也认',
  );
  assert.equal(
    parseAwaitReply(`<await-reply user="u1" kind="image"/>\n<message>后面又来一段</message>`, ['u1']),
    undefined,
    '</message> 之后没有标记就不认（位置规则保持）',
  );
});

test('cleanOutbound：light/full 两档都剥离标记，仅剩标记时返回空串，不留空行', () => {
  for (const level of ['light', 'full']) {
    const out = cleanOutbound(`你好呀\n\n<await-reply user="${OPENID}" kind="image"/>\n\n`, { level });
    assert.equal(out, '你好呀');
    assert.doesNotMatch(out, /await-reply|OPENID_/i);
    assert.equal(cleanOutbound(`<await-reply user="${OPENID}" kind="image"/>`, { level }), '');
  }
  const mid = cleanOutbound(`前面<await-reply user="${OPENID}" kind="message"/>后面`, { level: 'light' });
  assert.equal(mid, '前面后面');
  assert.doesNotMatch(mid, /\n{3,}/);
});

/* ---------------- 通道 / Markdown ---------------- */

test('通道：Markdown 渲染前剥离标记，不泄露 openid；仅标记不发送且日志不落 openid', async () => {
  const calls = [];
  const logs = [];
  const host = { rpc: async (method, params) => { calls.push([method, params]); return { id: 'm1' }; } };
  const ch = createRoostHostChannel({
    host, markdownEnabled: () => true, dryRunOf: () => false, masterOffOf: () => false,
    log: (m) => logs.push(String(m)),
  });

  const r = await ch.send({
    scene: 'group', target: 'g1', text: `好的，看图\n\n<await-reply user="${OPENID}" kind="image"/>`,
    msgId: 'msg1',
  });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  const content = String(calls[0][1]?.markdown?.content ?? calls[0][1]?.content ?? '');
  assert.equal(content, '好的，看图');
  assert.doesNotMatch(content, /await-reply|OPENID_/i);
  assert.doesNotMatch(content, /<p>\s*<\/p>/);

  calls.length = 0;
  logs.length = 0;
  const empty = await ch.send({ scene: 'group', target: 'g1', text: `<await-reply user="${OPENID}" kind="image"/>` });
  assert.equal(empty.ok, false, '仅含标记的空正文不得发送');
  assert.equal(calls.length, 0, '不得打 msg.send');
  assert.ok(!logs.some((l) => l.includes(OPENID)), '日志不得出现完整 openid');
});

/* ---------------- 动作层 / 代发 ---------------- */

test('动作层：解析动作前剥离标记，正文与语音都不残留；onSent 带分段元信息', async () => {
  const parsed = parseOutboundActions(`说一句<await-reply user="${OPENID}" kind="message"/> <<say: 念这句>>`);
  assert.equal(parsed.text, '说一句');
  assert.equal(parsed.actions.find((a) => a.type === 'say')?.value, '念这句');
  assert.doesNotMatch(JSON.stringify(parsed), /await-reply|OPENID_/i);

  const sent = [];
  const onSent = [];
  const ch = {
    send: async (payload) => { sent.push(payload); return { ok: true, id: 'm2' }; },
  };
  const run = createActionRunner({ channel: () => ch, log: () => {} });
  await run({
    text: `好<await-reply user="${OPENID}" kind="message"/>`, scene: 'group', target: 'g1',
    onSent: (meta) => onSent.push(meta),
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '好');
  assert.doesNotMatch(String(sent[0].rawText), /await-reply|OPENID_/i);
  assert.deepEqual(onSent, [{ seg: 'body', dryRun: false }]);
});

test('动作层：发送失败/仅标记空正文不触发 onSent（不记录等待状态）', async () => {
  let calls = 0;
  const ch = {
    send: async () => { calls += 1; return { ok: false, message: '网络错误' }; },
  };
  const run = createActionRunner({ channel: () => ch, log: () => {} });
  let noted = 0;
  const r = await run({
    text: `好<await-reply user="${OPENID}" kind="message"/>`, scene: 'group', target: 'g1',
    onSent: () => { noted += 1; },
  });
  assert.equal(r.ok, false);
  assert.equal(calls, 1);
  assert.equal(noted, 0, '发送失败不得记录');

  calls = 0;
  noted = 0;
  const ch2 = { send: async () => { calls += 1; return { ok: true, id: 'x' }; } };
  const run2 = createActionRunner({ channel: () => ch2, log: () => {} });
  const r2 = await run2({
    text: `<await-reply user="${OPENID}" kind="image"/>`, scene: 'group', target: 'g1',
    onSent: () => { noted += 1; },
  });
  assert.equal(r2.sent, false);
  assert.equal(calls, 0, '仅标记不得调用通道发送');
  assert.equal(noted, 0, '空正文不得记录');
});

test('qq_send：工具参数里的标记被剥离，原始文本仅作为 rawText 传给宿主解析', async () => {
  let captured = null;
  const defs = buildQqToolDefs({
    callerOf: () => ({ chatId: 'g1', kind: 'group', said: '', hasPayload: true, bucket: 'member' }),
    sendOf: async (text, opts) => { captured = { text, opts }; return { ok: true }; },
    closeOf: () => ({ ok: true }),
    cfgOf: () => ({}),
    stateOf: () => ({ parts: 0 }),
  });
  const tool = defs.find((d) => d.name === 'qq_send');
  assert.ok(tool, 'qq_send 应注册');
  const raw = `好的<await-reply user="${OPENID}" kind="image"/>`;
  const r = await tool.execute({ text: raw });
  assert.equal(r.ok, true);
  assert.equal(captured.text, '好的');
  assert.doesNotMatch(captured.text, /await-reply|OPENID_/i);
  assert.equal(captured.opts.rawText, raw, '原始文本留给 expect 解析');
});

test('扩展 roost.call msg.send：正文与 markdown 内容同样剥离标记', () => {
  const r = narrowMsgSend({
    content: `你好<await-reply user="${OPENID}" kind="image"/>`,
  }, { scene: 'c2c', target: 'u1' });
  assert.equal(r.ok, true);
  assert.equal(r.params.content, '你好');
  assert.doesNotMatch(JSON.stringify(r.params), /await-reply|OPENID_/i);

  const m = narrowMsgSend({
    markdown: { content: `**好**<await-reply user="${OPENID}" kind="message"/>` },
  }, { scene: 'c2c', target: 'u1' });
  assert.equal(m.ok, true);
  assert.equal(m.params.markdown.content, '**好**');

  const empty = narrowMsgSend({ content: `<await-reply user="${OPENID}" kind="image"/>` }, { scene: 'c2c', target: 'u1' });
  assert.equal(empty.ok, false, '仅标记不得当成有效正文发出去');
});

/* ---------------- 等待状态记录 ---------------- */

function probeDecider() {
  let t = new Date(2026, 0, 1, 12, 0, 0).getTime();
  const cfg = {
    enabled: true,
    roostHost: {
      decide: {
        _schema: 2,
        policy: { ...DEFAULT_POLICY, quietHours: [], engagedEnabled: true, interjectChance: 0 },
        triggers: { private: true, mention: true, quote: true, name: true, poke: false },
        responseMode: 'chat',
        ignoreWords: ['/'],
        wakeWords: [],
        overrides: {},
        merge: { waitSec: 1.5, maxSec: 10, adaptive: true },
      },
    },
  };
  const d = createDecider({ cfg: () => cfg, ownerIds: () => [], now: () => t, log: () => {} });
  return { d, tick: (ms = 1000) => { t += ms; } };
}

const groupMsg = (mid, content, mentioned = false) => ({
  chat: { chatId: 'g1', kind: 'group' },
  sender: { openid: 'u1', name: '小明' },
  content, mentioned, msgId: mid,
});

test('noteReplied：从原始文本解析 expect 并写入场景；入场景正文已剥离标记', () => {
  const { d, tick } = probeDecider();
  const v = d.check(groupMsg('m1', '在吗', true));
  assert.equal(v.go, true);
  const raw = `好的<await-reply user="u1" kind="message"/>`;
  d.noteReplied('g1', { text: stripAwaitReply(raw), rawText: raw });
  const rows = d.scenes.context('g1', v.sceneId);
  const botRow = rows.find((x) => x.text === '好的');
  assert.ok(botRow, '场景里应记录剥离后的正文');
  assert.doesNotMatch(JSON.stringify(rows), /await-reply|u1" kind/i);

  tick();
  const v2 = d.check(groupMsg('m2', '嗯'));
  assert.equal(v2.kind, 'continue');
  assert.match(String(v2.reason), /等/, '等待状态生效：对方回应了正在等的消息');
});

test('noteReplied：无原始文本（空正文/未成功）不记录等待状态', () => {
  const { d, tick } = probeDecider();
  const v = d.check(groupMsg('m1', '在吗', true));
  assert.equal(v.go, true);
  d.noteReplied('g1', { text: '', rawText: '' });
  tick();
  const v2 = d.check(groupMsg('m2', '嗯'));
  assert.doesNotMatch(String(v2.reason), /等/, '空正文不得写入等待状态');
});
