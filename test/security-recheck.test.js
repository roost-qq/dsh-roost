/**
 * U62 配置作用域与主人复核（D62-1/2/3）。
 *
 * 覆盖子方案 §2.6 的 T62-1..T62-12：
 *   · 放行前直读盘配置 + fail-closed（坏文件不改名、不写回默认）
 *   · 确认只认主人私聊（c2c + sender==owner + 非 api-），群聊/非主人不生效且 pending 保留
 *   · 指纹绑定、一次性消费、失败即作废防重放
 *   · per-bot 作用域与跨 bot 票据拒绝
 *   · profileConfirm 结算复核 owner 与 selfExpression.confirm
 *   · 旧行为兼容（老夹具不传注入仍可用；正常确认→消费放行一次）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isDangerousCommand, createConfirmGate } from '../src/safety.js';
import {
  recheckConfirm,
  RECHECK_MESSAGES,
} from '../src/security-recheck.js';
import {
  loadConfig, loadConfigForRecheck, configRevision, setActiveBotId, currentBotId,
} from '../src/config.js';
import {
  createProfileConfirm, CONFIRM_BUTTON_TAG, CONFIRM_TTL_MS,
} from '../src/profile-confirm.js';
import { decodeButtonData } from '../src/roost-interaction.js';

function tempDir(prefix = 'roost-u62-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 临时覆盖 DSH_ROOST_DATA，结束后恢复（dataDir() 每次现读 env） */
function withDataDir(dir, fn) {
  const old = process.env.DSH_ROOST_DATA;
  process.env.DSH_ROOST_DATA = dir;
  try { return fn(); } finally {
    if (old === undefined) delete process.env.DSH_ROOST_DATA;
    else process.env.DSH_ROOST_DATA = old;
  }
}

function writeCfg(dir, obj) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(obj, null, 2), 'utf8');
}

const RM_ROOT = () => isDangerousCommand('bash', { command: 'rm -rf /' });

/** 造一个严格口径的闸门：owner/bot/readCfg 每次现取 */
function strictGate(state, extra = {}) {
  const sent = [];
  const gate = createConfirmGate({
    send: (id, text) => sent.push([id, text]),
    now: () => state.now ?? 10_000,
    ttlMs: 60_000,
    ownerOf: () => state.owner,
    botIdOf: () => state.bot ?? 'bot-A',
    readCfg: () => (state.cfgRead ? state.cfgRead() : (state.cfg || { security: { dangerousConfirm: true } })),
    ...extra,
  });
  return { gate, sent };
}

function confirmAsOwner(gate, state, chatId = state.owner, text = '确认', extra = {}) {
  return gate.onMessage(chatId, text, {
    senderId: state.owner,
    kind: 'c2c',
    fromApi: false,
    ownerNow: state.owner,
    ...extra,
  });
}

test('T62-1 冷读盘：放行前盘上 dangerousConfirm=false（不经过内存）→ E_CONFIRM_OFF', () => {
  const dir = tempDir();
  try {
    withDataDir(dir, () => {
      writeCfg(dir, { security: { dangerousConfirm: true } });
      const state = { owner: 'owner-A', bot: 'bot-A', cfgRead: () => loadConfig() };
      const { gate } = strictGate(state);
      const d = RM_ROOT();
      gate.ask(state.owner, d);
      assert.equal(confirmAsOwner(gate, state), true);
      /** 直接写盘把开关关掉：进程内没有刷新任何缓存 */
      writeCfg(dir, { security: { dangerousConfirm: false } });
      const r = gate.consume(state.owner, d.key, d.fingerprint);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'E_CONFIRM_OFF', '必须按盘上最新配置拒掉');
      assert.equal(gate.hasPending(state.owner), false, '失败后不留 pending');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('T62-2 热改：进程内开关关掉同拒，改回 true 新发起可正常消费', () => {
  const state = { owner: 'owner-A', bot: 'bot-A', cfg: { security: { dangerousConfirm: true } } };
  const { gate } = strictGate(state);
  const d = RM_ROOT();
  gate.ask(state.owner, d);
  assert.equal(confirmAsOwner(gate, state), true);
  state.cfg.security.dangerousConfirm = false;
  const off = gate.consume(state.owner, d.key, d.fingerprint);
  assert.equal(off.ok, false);
  assert.equal(off.code, 'E_CONFIRM_OFF');

  state.cfg.security.dangerousConfirm = true;
  gate.ask(state.owner, d);
  assert.equal(confirmAsOwner(gate, state), true);
  const ok = gate.consume(state.owner, d.key, d.fingerprint);
  assert.equal(ok.ok, true, '改回 true 后重新走确认应能放行');
});

test('T62-3 等待期间切 owner → E_OWNER_CHANGED；旧 owner 也不能再确认', () => {
  const state = { owner: 'owner-A', bot: 'bot-A' };
  const { gate } = strictGate(state);
  const d = RM_ROOT();
  gate.ask(state.owner, d);
  assert.equal(confirmAsOwner(gate, state), true);
  state.owner = 'owner-B';
  /** 票据仍挂在原 chatId（owner-A）上，现读 owner 已变成 B */
  const r = gate.consume('owner-A', d.key, d.fingerprint);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_OWNER_CHANGED');

  /** await 确认期间换 owner：旧 owner 回「确认」不算，pending 保留 */
  state.owner = 'owner-A';
  gate.ask(state.owner, d);
  state.owner = 'owner-B';
  assert.equal(gate.onMessage('owner-A', '确认', {
    senderId: 'owner-A', kind: 'c2c', ownerNow: 'owner-B', fromApi: false,
  }), false, '旧主人回确认不算');
  assert.equal(gate.hasPending('owner-A'), true, 'pending 保留（等当前主人）');
  const r2 = gate.consume('owner-A', d.key, d.fingerprint);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'E_SETTLED', '没批准过，批准表为空');
});

test('T62-4 owner 被清空 → E_OWNER_MISSING，绝不按默认放行', () => {
  const state = { owner: 'owner-A', bot: 'bot-A' };
  const { gate } = strictGate(state);
  const d = RM_ROOT();
  gate.ask(state.owner, d);
  assert.equal(confirmAsOwner(gate, state), true);
  state.owner = '';
  const r = gate.consume('owner-A', d.key, d.fingerprint);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_OWNER_MISSING');

  /** ask 时 owner 就是空：复核一律拒，不当作「无主人默认放行」 */
  const pure = recheckConfirm({
    ask: { key: d.key, fp: d.fingerprint, at: 0, ownerAtAsk: '', botId: 'bot-A' },
    nowCfg: { security: { dangerousConfirm: true } },
    ownerNow: '',
    botId: 'bot-A',
    key: d.key,
    fingerprint: d.fingerprint,
    approvedNow: true,
    now: 0,
    ttlMs: 60_000,
  });
  assert.equal(pure.ok, false);
  assert.equal(pure.code, 'E_OWNER_MISSING');
});

test('T62-5 群聊 / 非主人 / api- 来源 / 普通聊天都不算确认，pending 保留', () => {
  const state = { owner: 'owner-A', bot: 'bot-A' };
  const { gate } = strictGate(state);
  const d = RM_ROOT();
  gate.ask(state.owner, d);

  assert.equal(gate.onMessage('owner-A', '确认', {
    senderId: 'owner-A', kind: 'group', ownerNow: 'owner-A', fromApi: false,
  }), false, '群聊里的确认不算');
  assert.equal(gate.hasPending('owner-A'), true);

  assert.equal(gate.onMessage('owner-A', '确认', {
    senderId: 'someone-else', kind: 'c2c', ownerNow: 'owner-A', fromApi: false,
  }), false, '非主人发送者不算');
  assert.equal(gate.hasPending('owner-A'), true);

  assert.equal(gate.onMessage('owner-A', '确认', {
    senderId: 'owner-A', kind: 'c2c', ownerNow: 'owner-A', fromApi: true,
  }), false, '扩展 api- 来源不算');
  assert.equal(gate.hasPending('owner-A'), true);

  assert.equal(gate.onMessage('owner-A', '今天吃什么', {
    senderId: 'owner-A', kind: 'c2c', ownerNow: 'owner-A', fromApi: false,
  }), false, '正常聊天不被吞，也不清 pending');
  assert.equal(gate.hasPending('owner-A'), true);

  /** 仍可被真正的确认消费 */
  assert.equal(confirmAsOwner(gate, state), true);
  assert.equal(gate.consume('owner-A', d.key, d.fingerprint).ok, true);
});

test('T62-6 fingerprint 绑定：A 的确认消费 B → E_FINGERPRINT，不匹配只拒本次不毁 A 票', () => {
  const state = { owner: 'owner-A', bot: 'bot-A' };
  const { gate } = strictGate(state);
  const a = isDangerousCommand('bash', { command: 'rm -rf /' });
  const b = isDangerousCommand('bash', { command: 'rm -rf /*' });
  assert.equal(a.key, b.key, '两条同 key，靠指纹区分');
  assert.notEqual(a.fingerprint, b.fingerprint);

  gate.ask(state.owner, a);
  assert.equal(confirmAsOwner(gate, state), true);
  const r = gate.consume(state.owner, b.key, b.fingerprint);
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_FINGERPRINT');
  assert.equal(gate.consume(state.owner, a.key, a.fingerprint).ok, true,
    '不匹配只拒本次，A 的合法票不被误删（新契约）');
  assert.equal(gate.consume(state.owner, a.key, a.fingerprint).code, 'E_SETTLED',
    '消费一次后作废，防重放');

  gate.ask(state.owner, a);
  assert.equal(confirmAsOwner(gate, state), true);
  const r2 = gate.consume(state.owner, a.key, 'another-fp');
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'E_FINGERPRINT');
  assert.equal(gate.consume(state.owner, a.key, a.fingerprint).ok, true, '错误指纹的试探不销毁真票');
});

test('T62-7 单次消费：首次 ok、二次 E_SETTLED、无残留', () => {
  const state = { owner: 'owner-A', bot: 'bot-A' };
  const { gate } = strictGate(state);
  const d = RM_ROOT();
  gate.ask(state.owner, d);
  assert.equal(confirmAsOwner(gate, state), true);
  const first = gate.consume(state.owner, d.key, d.fingerprint);
  assert.equal(first.ok, true);
  const second = gate.consume(state.owner, d.key, d.fingerprint);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'E_SETTLED');
  assert.equal(gate.hasPending(state.owner), false);
  assert.equal(gate.size, 0, 'pending 无残留');
});

test('T62-8 per-bot 作用域与 E_BOT_MISMATCH', () => {
  const root = tempDir();
  try {
    withDataDir(root, () => {
      mkdirSync(join(root, 'bots', 'A'), { recursive: true });
      mkdirSync(join(root, 'bots', 'B'), { recursive: true });
      writeFileSync(join(root, 'bots', 'A', 'config.json'), JSON.stringify({ security: { dangerousConfirm: true } }), 'utf8');
      writeFileSync(join(root, 'bots', 'B', 'config.json'), JSON.stringify({ security: { dangerousConfirm: false } }), 'utf8');

      setActiveBotId('A');
      assert.equal(currentBotId(), 'A');
      const stateA = { owner: 'owner-A', bot: currentBotId(), cfgRead: () => loadConfig() };
      const { gate: gateA } = strictGate(stateA);
      const d = RM_ROOT();
      gateA.ask(stateA.owner, d);
      assert.equal(confirmAsOwner(gateA, stateA), true);
      assert.equal(gateA.consume(stateA.owner, d.key, d.fingerprint).ok, true, 'bot A 默认开 → 放行');

      setActiveBotId('B');
      assert.equal(currentBotId(), 'B');
      assert.equal(loadConfig().security.dangerousConfirm, false, 'bot B 自己盘上关掉了');
      const stateB = { owner: 'owner-A', bot: currentBotId(), cfgRead: () => loadConfig() };
      const { gate: gateB } = strictGate(stateB);
      gateB.ask(stateB.owner, d);
      assert.equal(confirmAsOwner(gateB, stateB), true);
      const rb = gateB.consume(stateB.owner, d.key, d.fingerprint);
      assert.equal(rb.ok, false);
      assert.equal(rb.code, 'E_CONFIRM_OFF', 'B 只认自己的盘上配置');

      /** 票据本身绑定 botId：A 的票在 B 上消费 → E_BOT_MISMATCH */
      setActiveBotId('');
      const state = { owner: 'owner-A', bot: 'A', cfg: { security: { dangerousConfirm: true } } };
      const { gate } = strictGate(state);
      gate.ask(state.owner, d);
      assert.equal(confirmAsOwner(gate, state), true);
      state.bot = 'B';
      const rm = gate.consume(state.owner, d.key, d.fingerprint);
      assert.equal(rm.ok, false);
      assert.equal(rm.code, 'E_BOT_MISMATCH');
    });
  } finally {
    setActiveBotId('');
    rmSync(root, { recursive: true, force: true });
  }
});

test('T62-9 读盘失败/损坏 JSON → E_CONFIG_UNREADABLE 且坏文件原样保留、不写回默认', () => {
  const dir = tempDir();
  try {
    withDataDir(dir, () => {
      writeCfg(dir, { security: { dangerousConfirm: true } });
      const state = { owner: 'owner-A', bot: 'bot-A', cfgRead: () => loadConfigForRecheck() };
      const { gate } = strictGate(state);
      const d = RM_ROOT();
      gate.ask(state.owner, d);
      assert.equal(confirmAsOwner(gate, state), true);

      const broken = '{ "security": { "dangerousConfirm": false ';
      writeFileSync(join(dir, 'config.json'), broken, 'utf8');
      const r = gate.consume(state.owner, d.key, d.fingerprint);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'E_CONFIG_UNREADABLE');
      assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), broken, '坏文件必须原样保留');
      assert.deepEqual(readdirSync(dir).sort(), ['config.json'], '不许生成 .bad-* 备份/重命名，也不写回默认');

      /** readCfg 直接抛错同样 fail-closed */
      const state2 = { owner: 'owner-A', bot: 'bot-A', cfgRead: () => { throw new Error('EACCES'); } };
      const { gate: gate2 } = strictGate(state2);
      gate2.ask(state2.owner, d);
      assert.equal(confirmAsOwner(gate2, state2), true);
      assert.equal(gate2.consume(state2.owner, d.key, d.fingerprint).code, 'E_CONFIG_UNREADABLE');

      /** 纯复核：配置为 null 同样拒 */
      const pure = recheckConfirm({
        ask: { key: d.key, fp: d.fingerprint, at: 0, ownerAtAsk: 'owner-A', botId: 'bot-A' },
        nowCfg: null,
        ownerNow: 'owner-A',
        botId: 'bot-A',
        key: d.key,
        fingerprint: d.fingerprint,
        approvedNow: true,
        now: 0,
        ttlMs: 60_000,
      });
      assert.equal(pure.ok, false);
      assert.equal(pure.code, 'E_CONFIG_UNREADABLE');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('T62-10 复核不写盘：consume 前后 config.json 内容 / mtime / revision 不变', () => {
  const dir = tempDir();
  try {
    withDataDir(dir, () => {
      writeCfg(dir, { server: { port: 17321 }, security: { dangerousConfirm: true } });
      const file = join(dir, 'config.json');
      const beforeText = readFileSync(file, 'utf8');
      const beforeMtime = statSync(file).mtimeMs;
      const beforeRev = configRevision();
      const state = { owner: 'owner-A', bot: 'bot-A', cfgRead: () => loadConfigForRecheck() };
      const { gate } = strictGate(state);
      const d = RM_ROOT();
      gate.ask(state.owner, d);
      assert.equal(confirmAsOwner(gate, state), true);
      assert.equal(gate.consume(state.owner, d.key, d.fingerprint).ok, true);
      assert.equal(readFileSync(file, 'utf8'), beforeText, '配置内容不变');
      assert.equal(statSync(file).mtimeMs, beforeMtime, 'mtime 不变（只读校验）');
      assert.equal(configRevision(), beforeRev, 'revision 不变');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function buttonOf(msg) {
  return decodeButtonData(msg.keyboard.content.rows[0].buttons[0].action.data);
}

test('T62-11 profileConfirm 结算复核：关开关或换 owner → 按钮/文本都不结算并清请求；未变正常', async () => {
  const sent = [];
  const state = { owner: 'owner-A', on: true };
  const c = createProfileConfirm({
    send: async (p) => { sent.push(p); return { ok: true }; },
    ownerOf: () => state.owner,
    confirmOn: (kind) => state.on && kind !== 'menu',
    now: () => 1_000_000,
    log: () => {},
  });

  /** 按钮：ask 后关开关 → 拒并清请求（不结算） */
  await c.ask({ kind: 'sign', payload: { text: '新简介' }, summary: '「新简介」' });
  const b1 = buttonOf(sent[sent.length - 1]);
  state.on = false;
  let r = c.handleInteraction({
    buttonData: JSON.stringify({ t: CONFIRM_BUTTON_TAG, n: b1.n, v: 'y' }),
    operatorId: 'owner-A',
  });
  assert.equal(r.ok, false);
  assert.equal(r.stale, true);
  assert.equal(r.denied, true);
  assert.equal(r.code, 'E_CONFIRM_OFF');
  assert.equal(c.hasPending(), false, '复核失败必须清掉请求');

  /** 文本：ask 后关开关 → 拒并清请求 */
  state.on = true;
  await c.ask({ kind: 'name', payload: { name: '小蓝' }, summary: '改成「小蓝」' });
  state.on = false;
  let t = c.take('确认');
  assert.equal(t && t.ok, false, '文本兜底也不能结算');
  assert.equal(t.code, 'E_CONFIRM_OFF');
  assert.equal(c.hasPending(), false, '文本复核失败也清请求');

  /** 按钮：ask 后换 owner → 旧 owner 点了也算 stale/denied，不执行 */
  state.on = true;
  state.owner = 'owner-A';
  await c.ask({ kind: 'avatar', payload: { src: { url: 'https://x' } }, summary: '一张图' });
  const b2 = buttonOf(sent[sent.length - 1]);
  state.owner = 'owner-B';
  r = c.handleInteraction({
    buttonData: JSON.stringify({ t: CONFIRM_BUTTON_TAG, n: b2.n, v: 'y' }),
    operatorId: 'owner-A',
  });
  assert.equal(r.ok, false);
  assert.equal(r.stale, true);
  assert.equal(r.denied, true);
  assert.equal(r.code, 'E_OWNER_CHANGED');
  assert.equal(c.hasPending(), false);

  /** 文本：ask 后换 owner → 拒并清请求 */
  await c.ask({ kind: 'sign', payload: { text: 'y' }, summary: 'y' });
  state.owner = 'owner-C';
  t = c.take('确认');
  assert.equal(t && t.ok, false);
  assert.equal(t.code, 'E_OWNER_CHANGED');
  assert.equal(c.hasPending(), false);

  /** 未变正常：按钮与文本两条路都照常结算 */
  state.owner = 'owner-D';
  await c.ask({ kind: 'sign', payload: { text: 'z' }, summary: 'z' });
  const b3 = buttonOf(sent[sent.length - 1]);
  r = c.handleInteraction({
    buttonData: JSON.stringify({ t: CONFIRM_BUTTON_TAG, n: b3.n, v: 'y' }),
    operatorId: 'owner-D',
  });
  assert.equal(r.ok, true);
  assert.equal(r.approve, true);
  assert.equal(c.hasPending(), false);

  await c.ask({ kind: 'name', payload: { name: 'w' }, summary: 'w' });
  t = c.take('确认');
  assert.ok(t && t.ok !== false, '正常确认仍取出请求');
  assert.equal(t.kind, 'name');
  assert.equal(c.hasPending(), false);
});

test('T62-12 旧行为兼容：正常确认→立即消费放行一次；ask 仍发「确认」文案', () => {
  /** 老夹具：不传 ownerOf/readCfg/botIdOf 仍按旧行为可用 */
  const sent = [];
  let now = 1000;
  const gate = createConfirmGate({ send: (id, t) => sent.push([id, t]), now: () => now, ttlMs: 100 });
  const d = RM_ROOT();
  gate.ask('CHAT_A', d);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'CHAT_A');
  assert.match(sent[0][1], /确认/);
  assert.equal(gate.onMessage('CHAT_A', '确认'), true);
  const r = gate.consume('CHAT_A', d.key, d.fingerprint);
  assert.equal(r.ok, true, '正常路径返回 {ok:true}');
  assert.equal(gate.consume('CHAT_A', d.key, d.fingerprint).code, 'E_SETTLED');
  /** 兼容旧调用：不传 fingerprint 仍按 key 消费（老测试/旧调用点） */
  gate.ask('CHAT_A', d);
  assert.equal(gate.onMessage('CHAT_A', '确认'), true);
  assert.equal(gate.consume('CHAT_A', d.key).ok, true);
  now = 1000;
});

test('T62-13 纯复核 recheckConfirm：顺序为票据/TTL → key/fp → 配置可读 → 开关 → owner → bot', () => {
  const base = {
    ask: { key: 'k', fp: 'fp', at: 100, ownerAtAsk: 'owner-A', botId: 'bot-A' },
    nowCfg: { security: { dangerousConfirm: true } },
    ownerNow: 'owner-A',
    botId: 'bot-A',
    key: 'k',
    fingerprint: 'fp',
    approvedNow: true,
    now: 200,
    ttlMs: 1000,
  };
  assert.equal(recheckConfirm(base).ok, true);
  assert.equal(recheckConfirm({ ...base, approvedNow: false }).code, 'E_SETTLED');
  assert.equal(recheckConfirm({ ...base, now: 2000 }).code, 'E_EXPIRED');
  /** key/fp 在配置可读之前 */
  assert.equal(recheckConfirm({ ...base, nowCfg: null, fingerprint: 'other' }).code, 'E_FINGERPRINT');
  assert.equal(recheckConfirm({ ...base, nowCfg: null }).code, 'E_CONFIG_UNREADABLE');
  /** 开关 → owner → bot 顺序 */
  assert.equal(
    recheckConfirm({ ...base, nowCfg: { security: { dangerousConfirm: false } }, ownerNow: '', botId: 'bot-B' }).code,
    'E_CONFIRM_OFF',
  );
  assert.equal(recheckConfirm({ ...base, ownerNow: '', botId: 'bot-B' }).code, 'E_OWNER_MISSING');
  assert.equal(recheckConfirm({ ...base, botId: 'bot-B' }).code, 'E_BOT_MISMATCH');
  /** 缺省 security 段 = 默认开；消息表覆盖所有错误码 */
  assert.equal(recheckConfirm({ ...base, nowCfg: {} }).ok, true);
  for (const code of Object.keys(RECHECK_MESSAGES)) {
    assert.ok(RECHECK_MESSAGES[code].length > 0, `${code} 要有中文说明`);
  }
});
