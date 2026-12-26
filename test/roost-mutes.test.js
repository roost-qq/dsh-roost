// 028：时长静音 + pace 临时档（roost-mutes.ts，照 aurabot V2 mutes.ts 语义）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMutes, MAX_MUTE_MINUTES } from '../src/roost-mutes.js';
import { createChatCommands } from '../src/chat-commands.js';

test('时长静音：落盘 mutes.json，到期自动失效并清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mutes-'));
  const file = join(dir, 'mutes.json');
  let t = 1_000_000;
  const mutes = createMutes({ file: () => file, now: () => t });
  assert.equal(mutes.muted('G'), false);
  assert.equal(mutes.set('G', 2), 2);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(raw.G, t + 2 * 60_000);
  assert.equal(mutes.muted('G'), true);
  t += 2 * 60_000 - 1;
  assert.equal(mutes.muted('G'), true, '到期前一毫秒仍静音');
  t += 1;
  assert.equal(mutes.muted('G'), false, '到期自动失效');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {}, '过期条目顺手清掉');
});

test('时长静音：上限 7 天；0 解除；clear 解除；写盘失败抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mutes2-'));
  const file = join(dir, 'mutes.json');
  let t = 1_000_000;
  const mutes = createMutes({ file: () => file, now: () => t });
  assert.equal(mutes.set('G', 999999), MAX_MUTE_MINUTES, '超过 7 天夹到 7 天');
  assert.equal(mutes.until('G'), t + MAX_MUTE_MINUTES * 60_000);
  assert.equal(mutes.set('G', 0), 0, '0 = 解除');
  assert.equal(mutes.muted('G'), false);
  assert.equal(mutes.until('G'), undefined);
  mutes.set('G', 5);
  mutes.clear('G');
  assert.equal(mutes.muted('G'), false);
  /** 写盘失败必须抛错（调用方据此不报成功）：父路径被同名文件占住 */
  writeFileSync(join(dir, 'blocker'), 'x', 'utf8');
  const bad = createMutes({ file: () => join(dir, 'blocker', 'mutes.json') });
  assert.throws(() => bad.set('G', 5));
});

test('pace：进程内临时档（quiet / chatty），clear 一并清掉', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mutes3-'));
  const file = join(dir, 'mutes.json');
  const mutes = createMutes({ file: () => file });
  assert.equal(mutes.pace('G'), undefined);
  mutes.setPace('G', 'quiet');
  assert.equal(mutes.pace('G'), 'quiet');
  mutes.setPace('G', 'chatty');
  assert.equal(mutes.pace('G'), 'chatty');
  assert.equal(mutes.muted('G'), false, 'pace 不影响静音');
  mutes.set('G', 10);
  mutes.clear('G');
  assert.equal(mutes.pace('G'), undefined, 'clear 一并清 pace');
  assert.equal(mutes.muted('G'), false);
});

test('手改 mutes.json 为非法 JSON：读不出来按空表处理（fail-open）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mutes4-'));
  const file = join(dir, 'mutes.json');
  writeFileSync(file, '{bad json', 'utf8');
  const mutes = createMutes({ file: () => file });
  assert.equal(mutes.muted('G'), false);
  assert.equal(mutes.set('G', 1), 1, '仍可写回合法 JSON');
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).G > 0);
});

test('命令接线：/silent 30 落盘 → 到期失效；/silent 0、/active 解除；/quiet /chatty /normal 改 pace', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mutes-cmd-'));
  const file = join(dir, 'mutes.json');
  let t = 1_000_000;
  const mutes = createMutes({ file: () => file, now: () => t });
  const api = {
    setResponseMode: () => null,
    setMuteMinutes: (chatId, n) => { try { return { ok: true, minutes: mutes.set(chatId, n) }; } catch (e) { return { ok: false, message: e.message }; } },
    clearMute: (chatId) => { try { mutes.clear(chatId); return { ok: true }; } catch (e) { return { ok: false, message: e.message }; } },
    setPace: (chatId, mode) => { mutes.setPace(chatId, mode); return { ok: true }; },
  };
  const cmds = createChatCommands({ prefix: () => '/', api });
  const msg = (args) => ({ chat: { chatId: 'G', kind: 'group' }, sender: { openid: 'U' }, args, content: '/x' });
  const r = await cmds.run({ name: 'silent', msg: msg(['30']) });
  assert.match(r, /安静 30 分钟/);
  assert.equal(mutes.muted('G'), true);
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).G > t);
  t += 30 * 60_000;
  assert.equal(mutes.muted('G'), false, '到期自动失效');
  await cmds.run({ name: 'silent', msg: msg(['10']) });
  assert.equal(mutes.muted('G'), true);
  await cmds.run({ name: 'silent', msg: msg(['0']) });
  assert.equal(mutes.muted('G'), false, '/silent 0 解除');
  await cmds.run({ name: 'quiet', msg: msg([]) });
  assert.equal(mutes.pace('G'), 'quiet');
  await cmds.run({ name: 'chatty', msg: msg([]) });
  assert.equal(mutes.pace('G'), 'chatty');
  await cmds.run({ name: 'normal', msg: msg([]) });
  assert.equal(mutes.pace('G'), undefined, '/normal 复原 pace');
});
