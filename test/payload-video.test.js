/**
 * 207 · U33 可做小项：视频附件描述补 size/时长元信息（不下载、不抽帧、不联网）。
 * 无可用元信息时必须保持原文案「（发了一段视频）」逐字不变。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { describeAttachments, videoNote } from '../src/roost-payload.js';

const notes = (attachments) => describeAttachments({ attachments }, []);

test('B1 视频 size 元信息：KB/MB 换算、去尾 .0、上限夹取；无/非法保持原文案', () => {
  assert.deepEqual(notes([{ type: 'video' }]), ['（发了一段视频）'], '无字段原文案逐字不变');
  assert.equal(videoNote({}), '（发了一段视频）');
  assert.equal(videoNote({ size: 0 }), '（发了一段视频）', '0 非法');
  assert.equal(videoNote({ size: -1 }), '（发了一段视频）', '负数非法');
  assert.equal(videoNote({ size: NaN }), '（发了一段视频）', 'NaN 非法');
  assert.equal(videoNote({ size: Infinity }), '（发了一段视频）', 'Infinity 非法');
  assert.equal(videoNote({ size: '123456' }), '（发了一段视频）', '字符串非法');
  assert.equal(videoNote({ size: 512000 }), '（发了一段视频，约 500KB）');
  assert.equal(videoNote({ size: 1048576 }), '（发了一段视频，约 1MB）', '1.0 去尾 .0');
  assert.equal(videoNote({ size: 1572864 }), '（发了一段视频，约 1.5MB）');
  assert.equal(videoNote({ size: 2621440 }), '（发了一段视频，约 2.5MB）');
  assert.equal(videoNote({ size: 2097152 }), '（发了一段视频，约 2MB）');
  assert.equal(videoNote({ size: 5 * 1024 * 1024 * 1024 }), '（发了一段视频，约 4096MB）', '超 4GB 夹取');
  assert.equal(videoNote({ size: 1024 * 1024 * 1024 * 1024 }), '（发了一段视频，约 4096MB）');
});

test('B2 视频时长元信息：duration / durationSec 正数秒、上限夹取；两者组合与非法值', () => {
  assert.equal(videoNote({ duration: 12 }), '（发了一段视频，约 12 秒）');
  assert.equal(videoNote({ durationSec: 8 }), '（发了一段视频，约 8 秒）');
  assert.equal(videoNote({ duration: 12.6 }), '（发了一段视频，约 13 秒）', '四舍五入秒');
  assert.equal(videoNote({ duration: 0 }), '（发了一段视频）', '0 非法');
  assert.equal(videoNote({ duration: -5 }), '（发了一段视频）', '负数非法');
  assert.equal(videoNote({ duration: NaN }), '（发了一段视频）', 'NaN 非法');
  assert.equal(videoNote({ duration: '12' }), '（发了一段视频）', '字符串非法');
  assert.equal(videoNote({ duration: 999999 }), '（发了一段视频，约 86400 秒）', '超 24h 夹取');
  assert.equal(videoNote({ duration: 0, durationSec: 5 }), '（发了一段视频，约 5 秒）', 'duration 非法回落 durationSec');
  assert.equal(videoNote({ size: 1572864, duration: 12 }), '（发了一段视频，约 1.5MB，约 12 秒）');
  assert.equal(videoNote({ size: 512000, durationSec: 30 }), '（发了一段视频，约 500KB，约 30 秒）');
  assert.equal(videoNote({ size: 'bad', duration: 7 }), '（发了一段视频，约 7 秒）', 'size 非法仍保留时长');
  assert.equal(videoNote({ size: 1572864, duration: 'bad' }), '（发了一段视频，约 1.5MB）', '时长非法仍保留大小');
});

test('B3 describeAttachments：视频描述与其它附件并列、file 分支文案未变', () => {
  const out = describeAttachments({
    attachments: [
      { type: 'video', size: 2097152, durationSec: 9 },
      { type: 'video' },
      { type: 'file', filename: 'a.pdf', size: 2048 },
    ],
  }, []);
  assert.deepEqual(out, [
    '（发了一段视频，约 2MB，约 9 秒）',
    '（发了一段视频）',
    '（发了个文件：a.pdf，2KB）',
  ]);
});
