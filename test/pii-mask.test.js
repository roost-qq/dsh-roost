// U42 批 A：PII 文本打码纯函数（5 类、等长可读、幂等、裸数字不误伤）。
// 覆盖子方案 §6 T01–T37；只有纯逻辑，不碰 IO / 配置。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PII_MASK_ORDER,
  maskPiiText,
  maskPiiTextCount,
  maskPiiDeep,
} from '../src/pii-mask.js';

const PHONE_1 = '13800138000';
const PHONE_2 = '13900139000';
const ID_X_UP = '11010120000229123X';
const ID_X_LOW = '11010120000229123x';
const ID_PLAIN = '110101199003071233';
const ID_BAD = '110101199003071234';
const CARD_19 = '6222021234567890128';
const CARD_16 = '6222021234567894';
const CARD_16_BAD = '6222021234567890';

/* ---------------- 正向：5 类各 ≥3（T01–T15） ---------------- */

test('T01 手机号：普通 11 位 → 前3 + **** + 后4', () => {
  assert.equal(maskPiiText(PHONE_1), '138****8000');
});

test('T02 手机号：夹在中文与标点里只打码号码', () => {
  assert.equal(maskPiiText(`电话${PHONE_1}。`), '电话138****8000。');
});

test('T03 手机号：斜杠分隔的两个号码都打码', () => {
  assert.equal(maskPiiText(`${PHONE_1}/${PHONE_2}`), '138****8000/139****9000');
});

test('T04 身份证：校验位通过（大写 X）→ 前6 + 10* + 后2', () => {
  assert.equal(maskPiiText(ID_X_UP), '110101**********3X');
  assert.equal(maskPiiText(ID_PLAIN), '110101**********33');
});

test('T05 身份证：小写 x 校验同样通过并保留原大小写', () => {
  assert.equal(maskPiiText(ID_X_LOW), '110101**********3x');
});

test('T06 身份证：校验位错误不命中（不误伤假号/手误）', () => {
  assert.equal(maskPiiText(ID_BAD), ID_BAD);
});

test('T07 邮箱：普通地址 → 首字符 + *** + @域名', () => {
  assert.equal(maskPiiText('alice@example.com'), 'a***@example.com');
});

test('T08 邮箱：带 + 子地址也整体打码本地部分', () => {
  assert.equal(maskPiiText('alice+tag@example.com'), 'a***@example.com');
});

test('T09 邮箱：多级子域保留域名', () => {
  assert.equal(maskPiiText('bob@mail.example.co.uk'), 'b***@mail.example.co.uk');
});

test('T10 银行卡：19 位 Luhn 通过 → 前部全 * + 后4', () => {
  assert.equal(maskPiiText(CARD_19), '***************0128');
});

test('T11 银行卡：16 位 Luhn 通过 → 12 个 * + 后4', () => {
  assert.equal(maskPiiText(CARD_16), '************7894');
});

test('T12 银行卡：16 位 Luhn 不过不命中', () => {
  assert.equal(maskPiiText(CARD_16_BAD), CARD_16_BAD);
});

test('T13 QQ 号：带「QQ：」标签保留前缀', () => {
  assert.equal(maskPiiText('QQ：123456789'), 'QQ：12*****89');
});

test('T14 QQ 号：带「qq号=」标签保留前缀', () => {
  assert.equal(maskPiiText('qq号=12345678'), 'qq号=12****78');
});

test('T15 QQ 号：带「扣扣」标签（5 位）', () => {
  assert.equal(maskPiiText('扣扣 12345'), '扣扣 12*45');
  assert.equal(maskPiiText('企鹅号: 9876543210'), '企鹅号: 98******10');
});

/* ---------------- 反向：裸数字/结构不误伤（T16–T26） ---------------- */

test('T16 反向：13 位毫秒时间戳不动', () => {
  assert.equal(maskPiiText('1765500000000'), '1765500000000');
});

test('T17 反向：10 位秒时间戳不动', () => {
  assert.equal(maskPiiText('1765500000'), '1765500000');
});

test('T18 反向：群号（无 QQ 标签）不动', () => {
  assert.equal(maskPiiText('群号 12345678'), '群号 12345678');
});

test('T19 反向：@ 号不动', () => {
  assert.equal(maskPiiText('@12345678'), '@12345678');
});

test('T20 反向：订单号（15 位纯数字）不动', () => {
  assert.equal(maskPiiText('订单号 202612170001234'), '订单号 202612170001234');
});

test('T21 反向：版本号不动', () => {
  assert.equal(maskPiiText('版本 1.2.3'), '版本 1.2.3');
});

test('T22 反向：已打码串再处理不变', () => {
  assert.equal(maskPiiText('138****8000'), '138****8000');
});

test('T23 反向：空串原样返回', () => {
  assert.equal(maskPiiText(''), '');
});

test('T24 反向：纯中文不动', () => {
  assert.equal(maskPiiText('主人住在杭州'), '主人住在杭州');
});

test('T25 反向：emoji 不动', () => {
  assert.equal(maskPiiText('😀🎉🐟'), '😀🎉🐟');
});

test('T26 反向：JSON 键名不动，只改字符串值', () => {
  const input = { '13800138000': '13800138000', 'alice@example.com': 'alice@example.com' };
  const out = maskPiiDeep(input);
  assert.deepEqual(Object.keys(out), ['13800138000', 'alice@example.com'], '键名不能被打码');
  assert.equal(out['13800138000'], '138****8000');
  assert.equal(out['alice@example.com'], 'a***@example.com');
});

/* ---------------- 幂等（T27–T31） ---------------- */

test('T27 幂等：5 类逐一双跑结果相等', () => {
  const samples = [
    `电话 ${PHONE_1}`,
    `邮箱 alice@example.com`,
    `身份证 ${ID_X_UP}`,
    `卡号 ${CARD_19}`,
    'QQ：123456789',
  ];
  for (const s of samples) {
    const once = maskPiiText(s);
    assert.equal(maskPiiText(once), once, `不幂等：${s}`);
  }
});

test('T28 幂等：混合长文本双跑相等', () => {
  const long = `联系人：电话${PHONE_1}，邮箱 alice@example.com，身份证${ID_PLAIN}，卡号${CARD_16}，QQ：123456789；备注：群号 12345678，版本 1.2.3`;
  const once = maskPiiText(long);
  assert.equal(maskPiiText(once), once);
});

test('T29 幂等：maskPiiDeep 双跑相等', () => {
  const obj = {
    note: `13800138000 alice@example.com ${ID_X_LOW} ${CARD_19} QQ：123456789`,
    nested: [{ about: '13800138000', text: '13900139000' }],
  };
  const once = maskPiiDeep(obj);
  assert.deepEqual(maskPiiDeep(once), once);
});

test('T30 幂等：已打码产物再次处理全部不变', () => {
  const masked = [
    '138****8000',
    'a***@example.com',
    '110101**********3X',
    '***************0128',
    'QQ：12*****89',
  ];
  for (const s of masked) assert.equal(maskPiiText(s), s);
});

test('T31 幂等：多种 PII 混排双跑相等且全部命中', () => {
  const s = `${PHONE_1} alice@example.com ${ID_PLAIN} ${CARD_16} QQ：123456789`;
  const once = maskPiiText(s);
  assert.equal(
    once,
    '138****8000 a***@example.com 110101**********33 ************7894 QQ：12*****89',
  );
  assert.equal(maskPiiText(once), once);
});

/* ---------------- 契约（T32–T37） ---------------- */

test('T32 契约：等长（手机 11 / 身份证 18 / 银行卡原长 / QQ 原位数），仅邮箱变短', () => {
  assert.equal(maskPiiText(PHONE_1).length, 11);
  assert.equal(maskPiiText(ID_PLAIN).length, 18);
  assert.equal(maskPiiText(CARD_19).length, 19);
  assert.equal(maskPiiText(CARD_16).length, 16);
  assert.equal(maskPiiText('QQ：123456789').length, 'QQ：123456789'.length);
  assert.ok(maskPiiText('alice@example.com').length < 'alice@example.com'.length);
});

test('T33 契约：maskPiiDeep 跳过 chatId/about/at/id，且不改键名', () => {
  const input = {
    chatId: PHONE_1,
    about: PHONE_2,
    at: 1765500000123,
    id: PHONE_1,
    text: PHONE_1,
    nested: [{ about: PHONE_1, text: 'alice@example.com' }],
  };
  const out = maskPiiDeep(input);
  assert.deepEqual(Object.keys(out), Object.keys(input));
  assert.deepEqual(Object.keys(out.nested[0]), ['about', 'text']);
  assert.equal(out.chatId, PHONE_1);
  assert.equal(out.about, PHONE_2);
  assert.equal(out.at, 1765500000123);
  assert.equal(out.id, PHONE_1);
  assert.equal(out.text, '138****8000');
  assert.equal(out.nested[0].about, PHONE_1);
  assert.equal(out.nested[0].text, 'a***@example.com');
  assert.equal(input.text, PHONE_1, '不改原对象');
});

test('T34 契约：非字符串值原样返回', () => {
  assert.equal(maskPiiText(null), null);
  assert.equal(maskPiiText(undefined), undefined);
  assert.equal(maskPiiText(13800138000), 13800138000);
  assert.equal(maskPiiDeep(42), 42);
  assert.equal(maskPiiDeep(null), null);
  assert.equal(maskPiiDeep(true), true);
  const buf = Buffer.from('13800138000');
  assert.equal(maskPiiDeep({ bin: buf }).bin, buf);
  assert.equal(maskPiiDeep({ n: 1765500000000 }).n, 1765500000000);
});

test('T35 契约：顺序（身份证→手机→银行卡；18 位身份证不被当银行卡/手机）', () => {
  const s = `身份证${ID_PLAIN} 手机${PHONE_1} 卡${CARD_16} 邮箱alice@example.com QQ：123456789`;
  assert.equal(
    maskPiiText(s),
    '身份证110101**********33 手机138****8000 卡************7894 邮箱a***@example.com QQ：12*****89',
  );
});

test('T36 契约：maskPiiTextCount 返回命中处数且文本与 maskPiiText 一致', () => {
  const s = `${PHONE_1} 和 ${PHONE_2}，QQ：123456789`;
  const r = maskPiiTextCount(s);
  assert.equal(r.count, 3);
  assert.equal(r.text, maskPiiText(s));
  assert.deepEqual(maskPiiTextCount(''), { text: '', count: 0 });
  assert.deepEqual(PII_MASK_ORDER, ['email', 'idcard', 'phone', 'bankcard', 'qq']);
});

test('T37 契约：QQ 标签边界（超 11 位不命中；大小写/号码字标签；无标签裸号码不命中）', () => {
  assert.equal(maskPiiText('QQ：123456789012'), 'QQ：123456789012');
  assert.equal(maskPiiText('Qq 12345678'), 'Qq 12****78');
  assert.equal(maskPiiText('QQ号码 12345678'), 'QQ号码 12****78');
  assert.equal(maskPiiText('12345678'), '12345678');
});
