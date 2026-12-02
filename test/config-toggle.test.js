/**
 * 开关口径 + 密钥身份键：两条都在「手改配置」这条路上才现形，所以测试也照那条路造。
 *
 * 背景（2026-12-02 复核）：
 *   · `speakUp.enabled` 写字符串 `"false"` 时，面板判关、调度器判开、nudge 判关 ——
 *     用户看到的是「明明关着，她还在主动发消息」。
 *   · 改 TTS 接口地址、Key 栏不动就保存，旧 Key 会被回填并发给新端点 ——
 *     既鉴权失败，又把上一家的凭据泄给了第三方。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isOff, isOn, isExplicitOn } from '../src/toggle.js';
import { readFeatures } from '../src/features.js';
import { shouldFire } from '../src/speakup.js';
import { invalidatedSecrets } from '../src/config.js';

test('isOff / isOn：字符串大小写与空白都认，undefined 算关', () => {
  assert.equal(isOff(false), true);
  assert.equal(isOff('false'), true);
  assert.equal(isOff(' FALSE '), true);
  assert.equal(isOff(true), false);
  assert.equal(isOn(undefined), false, '没写过 = 关，不是「取反」');
  assert.equal(isOn('true'), true);
  assert.equal(isOn('false'), false);
  /** 不认识的类型保持原口径，别把 0 / '' 当关（有些项 0 是合法值） */
  assert.equal(isOff(0), false);
  assert.equal(isOff(''), false);
  /** 显式开：默认关且有外部后果的项用它，认不出的真值一律当关 */
  assert.equal(isExplicitOn(true), true);
  assert.equal(isExplicitOn(' TRUE '), true);
  assert.equal(isExplicitOn(1), false);
  assert.equal(isExplicitOn('yes'), false);
  assert.equal(isExplicitOn(undefined), false);
});

test('调度器与面板对同一个字符串判定一致', () => {
  const cfg = { enabled: 'false', chatId: 'x', awakeFrom: 0, awakeTo: 24, minIntervalMinutes: 180, maxIntervalMinutes: 480, maxPerDay: 3 };
  const state = { nextAt: 0, todayCount: 0, day: '', lastOwnerAt: 0, lastBotAt: 0 };
  assert.equal(shouldFire(state, cfg, Date.now()).why, '没开', '调度器必须和面板一样判关');
  assert.equal(readFeatures({ speakUp: { enabled: 'false' } }).speakUp, false);
});

test('读盘兜底：字符串归一化成布尔，且不会把 1 当成开', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-toggle-'));
  process.env.DSH_ROOST_DATA = dir;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    speakUp: { enabled: 'false', chatId: 'abc', reminderEnabled: ' FALSE ', nudge: 'False' },
  }), 'utf8');
  /** 每次都要重新 import：config.js 在模块加载时缓存了路径相关的东西 */
  return import(`../src/config.js?t=${Date.now()}`).then((m) => {
    const cfg = m.loadConfig();
    assert.equal(typeof cfg.speakUp.enabled, 'boolean');
    assert.equal(cfg.speakUp.enabled, false);
    /** 兄弟键同样要折空白与大小写：面板判关、读盘判开，就是这次要消灭的分裂 */
    assert.equal(cfg.speakUp.reminderEnabled, false, '默认开的项，写成 " FALSE " 也要关');
    assert.equal(cfg.speakUp.nudge, false);

    /** 认不出的值走 DEFAULTS（false），不能被 fail-open 成开 */
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ speakUp: { enabled: 1 } }), 'utf8');
    return import(`../src/config.js?t=${Date.now() + 1}`).then((m2) => {
      assert.equal(m2.loadConfig().speakUp.enabled, false);
    });
  });
});

test('密钥身份键：换地址清空、只补尾斜杠/改大小写不清空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-secret-'));
  process.env.DSH_ROOST_DATA = dir;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    tts: { enabled: true, provider: 'openai', baseUrl: 'https://old.example/v1', model: 'tts-1', apiKey: 'sk-old' },
    backup: { remote: { gitee: { owner: 'o1', repo: 'r1', token: 'pat-1' } } },
  }), 'utf8');
  const m = await import(`../src/config.js?t=${Date.now()}`);

  const dropped = m.invalidatedSecrets(
    { tts: { baseUrl: 'https://new.example/v1', apiKey: '******' } },
    JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')),
  );
  assert.deepEqual(dropped, ['tts.apiKey']);

  /** 归一化：同一家的不同写法不算换服务商 */
  const same = m.invalidatedSecrets(
    { tts: { baseUrl: 'HTTPS://OLD.EXAMPLE/V1/', apiKey: '******' } },
    JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')),
  );
  assert.deepEqual(same, []);

  /** 端到端：存盘后旧 Key 不再被回填 */
  const out = m.saveConfig({ tts: { baseUrl: 'https://new.example/v1', apiKey: '******' } });
  assert.equal(out.tts.baseUrl, 'https://new.example/v1');
  assert.equal(out.tts.apiKey, '', '旧 Key 必须清空');

  /**
   * 备份换仓库同理。用 `patchConfig` 走面板真实路径（局部保存）：
   * `saveConfig` 的基线是 DEFAULTS，只提交 `{tts}` 会把 backup 整段打回默认值，
   * 那样测的就不是身份键了。
   */
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    ...JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')),
    backup: { remote: { gitee: { owner: 'o1', repo: 'r1', token: 'pat-1' } } },
  }), 'utf8');
  const kept = m.patchConfig({ backup: { remote: { gitee: { branch: 'dev', token: '******' } } } });
  assert.equal(kept.backup.remote.gitee.token, 'pat-1', '只换分支不算换目标，令牌保留');

  const gone = m.patchConfig({ backup: { remote: { gitee: { repo: 'r2', token: '******' } } } });
  assert.equal(gone.backup.remote.gitee.token, '', '换 repo 后令牌清空');
});

test('读盘兜底：同一个文件里另外几处布尔也归一化（commands / 群白名单）', async () => {
  /**
   * 这两处原本各写各的判据（`cmds.enabled !== false`、`g.enabled === false`），
   * 字符串 `"false"` 都判不出来。凡是从 `config.json` 读进来的开关都走
   * `toggle.js`，测试就在同一个文件里一起钉住。
   */
  const dir = mkdtempSync(join(tmpdir(), 'roost-toggle2-'));
  process.env.DSH_ROOST_DATA = dir;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    commands: { enabled: 'false', disabled: [] },
    awake: { groups: [{ chatId: 'g1', enabled: 'false' }] },
  }), 'utf8');
  const m = await import(`../src/config.js?t=${Date.now()}`);
  const cfg = m.loadConfig();
  assert.equal(cfg.commands.enabled, false, '字符串 "false" 的命令总开关必须关掉');
  assert.equal(cfg.awake.groups[0].enabled, 'false', '群白名单原样留在配置里，判定在消费端');
});

test('密钥身份键：换路径/换协议不算换服务，换主机才清空', () => {
  /**
   * 「地址一变就清 Key」太粗：同一台服务上换个路径（网关换渠道、
   * `/v1` → `/v1/audio/speech`）Key 照样能用，清掉等于把用户的语音当场弄断，
   * 还得回去翻那串 Key。真正该清的是「换了另一台服务」。
   */
  const stored = {
    tts: { provider: 'openai', baseUrl: 'http://relay.example.com/v1', apiKey: 'sk-old' },
    backup: { remote: { webdav: { url: 'https://dav.example.com/dav/a', user: 'u', pass: 'pw' } } },
  };
  const inv = (next) => invalidatedSecrets(next, stored);

  assert.deepEqual(inv({ tts: { baseUrl: 'https://relay.example.com/v1/other', apiKey: '******' } }), [],
    '同主机换路径 → 保留');
  assert.deepEqual(inv({ tts: { baseUrl: 'http://relay.example.com/v1/', apiKey: '******' } }), [],
    '同主机补尾斜杠 → 保留');
  assert.deepEqual(inv({ tts: { baseUrl: 'https://RELAY.example.com/v1', apiKey: '******' } }), [],
    'http 升 https、主机大小写 → 都是同一台服务');

  assert.deepEqual(inv({ tts: { baseUrl: 'https://api.other.com/v1', apiKey: '******' } }), ['tts.apiKey'],
    '换主机 → 清空');
  assert.deepEqual(inv({ tts: { baseUrl: 'https://relay.example.com:8443/v1', apiKey: '******' } }), ['tts.apiKey'],
    '换端口 → 清空');

  /** WebDAV 反过来：同一个服务商的 `/dav/张三` 与 `/dav/李四` 是两个账号，必须整段比 */
  assert.deepEqual(inv({ backup: { remote: { webdav: { url: 'https://dav.example.com/dav/b', pass: '******' } } } }),
    ['backup.remote.webdav.pass'], 'WebDAV 换目录 → 清空');
});
