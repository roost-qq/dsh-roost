// 「体检回来的论坛版块并入版块下拉」的纯函数测试。
//
// `/channel/post/diagnose` 只回论坛版块（服务端已按 type===10007 过滤），而 `subs`
// 来自 `/channel/post/subs`，还带着非论坛子频道（下拉里灰显「（分组，发不了）」）。
// 所以这里只能是**合并**：直接覆盖会让那些条目凭空消失，用户再想选就得整页重载。
//
// 为什么不测点击「重新体检」：那层是 runDiag 里的接线，需要真 harness 起组件、
// 拦 post、再等 setState，代价高且断言到的是"有没有调"，不是合并结果对不对。
// 合并语义全在 mergeForumChannels 里，纯函数断言更稳，UI 那一段留给真机。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function loadClient() {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  let mod = null
  const win = { __ModuleLoader__: { load: (cfg) => { mod = cfg.factory(() => ({})) } } }
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win)
  return mod
}

const mod = loadClient()
const merge = mod.mergeForumChannels

test('体检版块：空下拉时按论坛类型补齐', () => {
  const out = merge([], [{ id: '100', name: '日记本' }, { id: '200', name: '随笔' }])
  assert.equal(out.length, 2, '两个版块都要进来')
  for (const c of out) {
    assert.equal(c.isForum, true, '诊断回来的都是论坛版块，必须标成可发')
    /** 数字 10007，不是字符串：渲染里用 SUB_TYPE_NAME[c.type] 按数字查表 */
    assert.equal(c.type, 10007, '新补进来的类型要记 10007（论坛）')
  }
})

test('体检版块：同 id 只更新名字与 isForum，原有 type 不能被冲掉', () => {
  /** type: 4 是「分组」，下拉里靠它显示「（分组，发不了）」——覆盖掉就说不清为什么选不了 */
  const subs = [{ id: '100', name: '旧名字', type: 4, extra: 'keep' }]
  const out = merge(subs, [{ id: '100', name: '新名字' }])
  assert.equal(out.length, 1, '同 id 不该多出一条')
  assert.equal(out[0].name, '新名字', '名字要跟着服务端更新')
  assert.equal(out[0].isForum, true, '诊断说是论坛，就要标成可发')
  assert.equal(out[0].type, 4, '原有 type 必须保留，灰显文案依赖它')
  assert.equal(out[0].extra, 'keep', '其它字段也要原样带过来')
})

test('体检版块：不在诊断结果里的非论坛项原样保留、顺序不变', () => {
  const subs = [
    { id: '1', name: '闲聊', type: 4, isForum: false },
    { id: '2', name: '日记本', type: 10007, isForum: true },
    { id: '3', name: '语音房', type: 2, isForum: false },
  ]
  const out = merge(subs, [{ id: '2', name: '日记本' }])
  assert.equal(out.length, 3, '非论坛项一个都不能丢')
  assert.deepEqual(out.map((c) => c.id), ['1', '2', '3'], '顺序必须与原来一致')
  assert.equal(out[0].type, 4, '非论坛项的类型不能被改写')
  assert.equal(out[2].name, '语音房', '非论坛项的内容不能被改写')
})

test('体检版块：没有诊断结果时返回等长副本，不抛错', () => {
  const subs = [{ id: '1', name: '闲聊', type: 4 }]
  for (const empty of [[], undefined, null, 'x', 0]) {
    const out = merge(subs, empty)
    assert.equal(out.length, 1, `chans=${JSON.stringify(empty)} 时应原样返回一份`)
    assert.deepEqual(out, subs, `chans=${JSON.stringify(empty)} 时内容不变`)
    assert.notEqual(out, subs, '要是新数组，不能把调用方的状态对象直接递回来')
  }
})

test('体检版块：新增项追加在末尾，不插到前面', () => {
  const subs = [
    { id: '1', name: '闲聊', type: 4 },
    { id: '2', name: '公告', type: 0 },
  ]
  const out = merge(subs, [{ id: '9', name: '新论坛' }])
  assert.equal(out.length, 3)
  assert.deepEqual(out.map((c) => c.id), ['1', '2', '9'], '新条目只能排在最后')
  assert.equal(out[2].name, '新论坛')
})

test('体检版块：纯函数，调用后原 subs 数组未被修改', () => {
  const subs = [
    { id: '1', name: '闲聊', type: 4 },
    { id: '2', name: '日记本', type: 10007, isForum: false },
  ]
  const snapshot = JSON.parse(JSON.stringify(subs))
  const out = merge(subs, [{ id: '2', name: '改名了' }, { id: '9', name: '新论坛' }])
  assert.deepEqual(subs, snapshot, '入参必须原封不动（否则 React 里 prev 会被就地改）')
  assert.equal(out.length, 3, '结果里要有更新项与新增项')
  assert.equal(out[1].name, '改名了', '更新只落在返回的新数组上')
})
