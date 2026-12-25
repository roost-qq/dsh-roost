// 011：按群人格 / 按会话模型的目标选择器（纯面板 UX）。
//
// 这一层只保证前端行为：候选项整理、过滤、显示、草稿与已保存值分离、
// 空候选/失败时手填兜底，以及底层仍只写原来的 chatId 字符串。
// 不改后端设置/解析，也不引入新持久化键。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** 极简 React：够 TargetPicker 这几个 hook 用，state 会保留供再次渲染 */
function makeReact() {
  const hooks = []
  let cursor = 0
  return {
    reset() { hooks.length = 0; cursor = 0 },
    rewind() { cursor = 0 },
    React: {
      createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
      useState: (init) => {
        const k = cursor++
        if (!(k in hooks)) hooks[k] = typeof init === 'function' ? init() : init
        return [hooks[k], (v) => { hooks[k] = typeof v === 'function' ? v(hooks[k]) : v }]
      },
      useEffect: (fn) => { cursor++; return fn },
      useCallback: (fn) => { cursor++; return fn },
      useRef: (v) => {
        const k = cursor++
        if (!(k in hooks)) hooks[k] = { current: v }
        return hooks[k]
      },
      Fragment: 'fragment',
    },
  }
}

function loadClient(react) {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  let mod = null
  const win = {
    __ModuleLoader__: {
      load: (cfg) => { mod = cfg.factory((name) => (name === 'react' ? react : {})) },
    },
  }
  // eslint-disable-next-line no-new-func
  new Function('window', src)(win)
  return mod
}

/** 把 vnode 树摊平成字符串（只看纯元素节点，TargetPicker 没用函数子组件） */
function textOf(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  const kids = node.props?.children
  return kids != null ? (Array.isArray(kids) ? kids.map(textOf).join('') : textOf(kids)) : ''
}

function findNodes(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const n of node) findNodes(n, pred, out); return out }
  if (pred(node)) out.push(node)
  findNodes(node.props?.children, pred, out)
  return out
}

const SAMPLE_CHATS = [
  { chatId: 'G_GROUP_1', title: '倦飞之鸟', kind: 'group' },
  { chatId: 'U_PRIVATE_1', title: '小栖私聊', kind: 'c2c' },
  { chatId: 'G_GROUP_1', title: '', kind: 'group' },
  { chatId: 'guild:10001:ch:20002', title: '频道大厅', kind: 'guild' },
]

test('011 buildTargetOptions：去重、字段齐全、无名称降级显示 chatId', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)

  const opts = mod.buildTargetOptions(SAMPLE_CHATS, { botName: '小号', botId: 'bot-9' })
  assert.equal(opts.length, 3, '重复 chatId 只保留一项')
  const g1 = opts.find((o) => o.chatId === 'G_GROUP_1')
  assert.equal(g1.groupName, '倦飞之鸟', '先出现的带名称行保留下来')
  assert.equal(g1.kind, 'group')
  assert.equal(g1.platform, 'QQ', 'QQ 群能推断出平台')
  assert.equal(g1.botName, '小号')
  assert.equal(g1.botId, 'bot-9')
  assert.ok(g1.label.includes('倦飞之鸟（群）'), '显示名带群类型')
  assert.ok(g1.label.includes('QQ'), '显示所属平台')
  assert.ok(g1.label.includes('小号'), '显示所属机器人')
  assert.equal(g1.chatId, 'G_GROUP_1', '底层仍是原 chatId 字符串')

  const guild = opts.find((o) => o.chatId === 'guild:10001:ch:20002')
  assert.equal(guild.platform, 'QQ频道')

  const unnamed = mod.buildTargetOptions([{ chatId: 'G_NO_NAME', kind: 'group' }])
  assert.equal(unnamed.length, 1)
  assert.equal(unnamed[0].groupName, 'G_NO_NAME', '无名称降级成 chatId')
  assert.ok(unnamed[0].label.includes('G_NO_NAME'), '显示也用 chatId 兜底')
  assert.equal(unnamed[0].botName, '', '没有机器人信息就留空，不编造')
  assert.equal(unnamed[0].online, undefined, '在线态未知时不硬塞 false')
})

test('011 buildTargetOptions：行级 platform / bot / online 优先于外部兜底', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions([
    { chatId: 'G_1', title: '甲群', kind: 'group', platform: 'QQ', botName: '行内机器人', botId: 'b2', online: false },
  ], { botName: '兜底', botId: 'b0', online: true })
  assert.equal(opts[0].botName, '行内机器人')
  assert.equal(opts[0].botId, 'b2')
  assert.equal(opts[0].online, false)
  assert.ok(opts[0].label.includes('行内机器人'))
})

test('011 filterTargetOptions：按名称 / chatId / 平台 / 机器人过滤，大小写不敏感，空 query 返回全部', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions(SAMPLE_CHATS, { botName: '小号', botId: 'Bot-X' })

  assert.equal(mod.filterTargetOptions(opts, '').length, 3, '空 query 不丢项')
  assert.equal(mod.filterTargetOptions(opts, '   ').length, 3, '纯空白也当空 query')
  assert.deepEqual(mod.filterTargetOptions(opts, '倦飞').map((o) => o.chatId), ['G_GROUP_1'])
  assert.deepEqual(mod.filterTargetOptions(opts, 'g_group_1').map((o) => o.chatId), ['G_GROUP_1'], 'chatId 大小写不敏感')
  assert.deepEqual(mod.filterTargetOptions(opts, '小栖').map((o) => o.chatId), ['U_PRIVATE_1'])
  assert.deepEqual(mod.filterTargetOptions(opts, '频道').map((o) => o.chatId), ['guild:10001:ch:20002'])
  assert.deepEqual(mod.filterTargetOptions(opts, '不存在的词'), [])
  const withRowBot = mod.buildTargetOptions([
    { chatId: 'G_A', title: '甲群', kind: 'group', botName: '小号', botId: 'Bot-X' },
    { chatId: 'G_B', title: '乙群', kind: 'group', botName: '大号', botId: 'Bot-Y' },
  ])
  assert.deepEqual(mod.filterTargetOptions(withRowBot, 'bot-x').map((o) => o.chatId), ['G_A'], '机器人 id 也可搜')
  assert.equal(mod.filterTargetOptions(null, 'x').length, 0, '脏输入不抛错')
  const original = opts.map((o) => o.chatId)
  mod.filterTargetOptions(opts, '')
  assert.deepEqual(opts.map((o) => o.chatId), original, '过滤不改原数组')
})

test('011 resolveTargetLabel：命中带平台/机器人，未命中返回原 chatId +（未在列表中）', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions(SAMPLE_CHATS, { botName: '小号', botId: 'bot-9' })

  const hit = mod.resolveTargetLabel(opts, 'U_PRIVATE_1')
  assert.ok(hit.includes('小栖私聊（私聊）'), '命中显示群名与类型')
  assert.ok(hit.includes('QQ'))
  assert.ok(hit.includes('小号'))

  assert.equal(mod.resolveTargetLabel(opts, 'GONE_CHAT'), 'GONE_CHAT（未在列表中）')
  assert.equal(mod.resolveTargetLabel(opts, ''), '', '空值不显示假名字')
  assert.equal(mod.resolveTargetLabel(null, 'X1'), 'X1（未在列表中）')
})

test('011 commitTargetDraft：产出原 chatId 或 no-op；手填必须显式确认', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions(SAMPLE_CHATS)

  assert.equal(mod.commitTargetDraft('', []), null, '空 query 且空候选时无可提交内容')
  assert.equal(mod.commitTargetDraft('', opts, { activeIndex: -1 }), null, '负 activeIndex 且空 query = no-op')
  const exact = mod.commitTargetDraft('G_GROUP_1', opts)
  assert.deepEqual(exact, { chatId: 'G_GROUP_1' }, '只返回原 chatId 字段')
  assert.deepEqual(Object.keys(exact), ['chatId'], '不夹带 schema / kind / 展示字段')

  const filtered = mod.filterTargetOptions(opts, '频道')
  assert.deepEqual(mod.commitTargetDraft('频道', filtered, { activeIndex: 0 }), {
    chatId: 'guild:10001:ch:20002',
  }, '回车选中高亮候选项')

  assert.equal(mod.commitTargetDraft('MANUAL_ID', [], { allowManual: false }), null, '不允许手填时空候选就是 no-op')
  assert.deepEqual(mod.commitTargetDraft(' MANUAL_ID ', [], { allowManual: true }), {
    chatId: 'MANUAL_ID',
  }, '空候选手填回车后去掉首尾空白')
})

test('011 草稿与已保存值隔离：输入/聚焦不改值，Esc 丢弃草稿，点选或回车才回调 chatId', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions(SAMPLE_CHATS)
  const picked = []
  const props = {
    options: opts,
    value: 'G_GROUP_1',
    onSelect: (id) => picked.push(id),
    ariaLabel: '测试目标',
  }
  const render = () => { rt.rewind(); return mod.TargetPicker(props) }
  let tree = render()
  let input = findNodes(tree, (n) => n.type === 'input')[0]
  assert.ok(input, '应有搜索输入框（role=combobox）')
  assert.equal(input.props.type, 'text')
  assert.equal(input.props.role, 'combobox')
  assert.ok(input.props.value.includes('倦飞之鸟'), '未编辑时显示当前已保存目标的解析名')
  assert.equal(picked.length, 0)

  input.props.onFocus()
  tree = render()
  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onChange({ target: { value: '私聊' } })
  tree = render()
  assert.equal(picked.length, 0, '只输入过滤词不能改已保存值')
  assert.equal(props.value, 'G_GROUP_1', '外部 value 原样未动')
  const optionsShown = findNodes(tree, (n) => n.props?.role === 'option')
  assert.equal(optionsShown.length, 1, '过滤后只剩匹配项')
  assert.ok(textOf(optionsShown[0]).includes('小栖私聊'))

  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onKeyDown({ key: 'Escape', preventDefault() {} })
  tree = render()
  assert.equal(picked.length, 0, 'Esc 放弃草稿不写值')
  assert.ok(findNodes(tree, (n) => n.type === 'input')[0].props.value.includes('倦飞之鸟'),
    '取消后回到已保存目标的显示')

  // 点击候选项才写入
  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onFocus()
  tree = render()
  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onChange({ target: { value: '私聊' } })
  tree = render()
  const optBtn = findNodes(tree, (n) => n.type === 'button' && n.props?.role === 'option')[0]
  optBtn.props.onClick()
  assert.deepEqual(picked, ['U_PRIVATE_1'], '点选只回调原 chatId')

  // 回车确认（键盘可达）
  picked.length = 0
  tree = render()
  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onFocus()
  tree = render()
  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onChange({ target: { value: '频道' } })
  tree = render()
  input = findNodes(tree, (n) => n.type === 'input')[0]
  input.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(picked, ['guild:10001:ch:20002'], '回车选中高亮项并提交原 chatId')
})

test('011 空候选 / 加载中 / 读取失败：有明确提示且仍可手填保存', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const renderWith = (props) => {
    const picked = []
    const rt2 = makeReact()
    const mod2 = loadClient(rt2.React)
    const base = { options: [], value: '', onSelect: (id) => picked.push(id), allowManual: true, ...props }
    const render = () => { rt2.rewind(); return mod2.TargetPicker(base) }
    let tree = render()
    const input = findNodes(tree, (n) => n.type === 'input')[0]
    input.props.onFocus()
    tree = render()
    return { tree, input: findNodes(tree, (n) => n.type === 'input')[0], picked, render, base }
  }

  const empty = renderWith({})
  assert.ok(textOf(empty.tree).includes('还没有可选的会话'), '空候选有提示')
  assert.ok(textOf(empty.tree).includes('直接输入 chatId 后回车'), '空候选提示可手填')
  const inp = empty.input
  inp.props.onChange({ target: { value: 'G_MANUAL_1' } })
  const afterChange = empty.render()
  assert.ok(textOf(afterChange).includes('没有匹配'), '输入后无匹配有提示')
  const input2 = findNodes(afterChange, (n) => n.type === 'input')[0]
  input2.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(empty.picked, ['G_MANUAL_1'], '空候选下回车把手填 chatId 作为确认值')

  const loading = renderWith({ loading: true, options: mod.buildTargetOptions(SAMPLE_CHATS) })
  assert.ok(textOf(loading.tree).includes('正在读取会话列表'), '加载中有提示')

  const failed = renderWith({ error: '接口 500', options: [] })
  assert.ok(textOf(failed.tree).includes('会话列表读取失败：接口 500'), '读取失败有原话')
  assert.ok(textOf(failed.tree).includes('直接输入 chatId 后回车'), '失败时仍允许手填')
})

test('011 已保存目标失效 / 机器人离线：显示标注与提示，且不阻塞保留原值', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions(SAMPLE_CHATS)
  const tree = mod.TargetPicker({
    options: opts,
    value: 'STALE_CHAT',
    onSelect: () => {},
  })
  const input = findNodes(tree, (n) => n.type === 'input')[0]
  assert.equal(input.props.value, 'STALE_CHAT（未在列表中）', '已保存目标不在候选中仍显示原 chatId 并标注')
  const txt = textOf(tree)
  assert.ok(txt.includes('可能已失效'), '标明可能已失效')
  assert.equal(findNodes(tree, (n) => n.type === 'button').length, 0, '未展开时没有候选按钮')

  const offline = mod.TargetPicker({
    options: opts,
    value: 'G_GROUP_1',
    onSelect: () => {},
    statusHint: '目标机器人当前不在线（连接已断开，正在重连）；仍可保存，恢复连接后生效',
  })
  const otxt = textOf(offline)
  assert.ok(otxt.includes('目标机器人当前不在线'), '离线时给轻量提示')
  assert.ok(otxt.includes('仍可保存'), '提示不阻塞保存')

  const botOnline = mod.targetBotContextOf({ roost: { state: 'online', bot: { id: 'b1' } } }, { bots: [{ id: 'b1', name: '小号' }] })
  assert.equal(botOnline.online, true)
  assert.equal(botOnline.botName, '小号')
  assert.equal(mod.targetOfflineHintOf(botOnline), '', '在线不提示')

  const botDown = mod.targetBotContextOf({ roost: { state: 'reconnecting' } }, { bots: { length: 0 } })
  assert.equal(botDown.online, false)
  assert.ok(mod.targetOfflineHintOf(botDown).includes('连接已断开'))

  const botUnknown = mod.targetBotContextOf(null, null)
  assert.equal(botUnknown.online, undefined, '无数据不猜离线')
  assert.equal(mod.targetOfflineHintOf(botUnknown), '', '数据不可得不做假提示')
})

test('011 组件与样式：有搜索框、提示文案；新代码不写死颜色', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const opts = mod.buildTargetOptions(SAMPLE_CHATS)
  const tree = mod.TargetPicker({ options: opts, value: 'G_GROUP_1', onSelect: () => {}, placeholder: '搜索群名或 chatId' })
  assert.ok(findNodes(tree, (n) => n.type === 'input' && n.props.placeholder.includes('搜索')).length === 1)

  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const tpStart = src.indexOf('function TargetPicker(')
  const tpEnd = src.indexOf('const Row = ', tpStart)
  assert.ok(tpStart > 0 && tpEnd > tpStart, '能定位 TargetPicker 实现')
  const tpSrc = src.slice(tpStart, tpEnd)
  assert.equal(/color\s*:\s*['"]#[0-9a-fA-F]{3,8}/.test(tpSrc), false, '组件里不写死颜色')
  assert.equal(/background\s*:\s*['"]#[0-9a-fA-F]{3,8}/.test(tpSrc), false, '组件里不写死背景色')
  assert.ok(tpSrc.includes('roost-tp-pop') && tpSrc.includes('roost-tp-opt'), '走现有 roost-* 样式族')

  const cssA = src.indexOf('.roost-tp{')
  const cssB = src.indexOf('@media (hover:none)', cssA)
  assert.ok(cssA > 0 && cssB > cssA, '新样式规则存在')
  const tpCss = src.slice(cssA, cssB + 80)
  assert.equal(/#[0-9a-fA-F]{3,8}/.test(tpCss), false, '新样式不写死色值（走 --dsw-alias-* / --accent 派生）')
  assert.ok(tpCss.includes('var(--accent)') || tpCss.includes('var(--tone-foam)'))
})

test('011 接线：模型页展开「单个 QQ / 群的例外」后，目标输入真的是 TargetPicker', () => {
  const rt = makeReact()
  const mod = loadClient(rt.React)
  const expand = (node) => {
    if (node == null || node === false || node === true) return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') {
      rt.rewind()
      return expand(node.type(node.props || {}))
    }
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } }
  }
  const props = {
    toast: () => {},
    currentChatId: 'G_GROUP_1',
    config: { model: {} },
    saveCfg: async () => ({ ok: true }),
    chats: SAMPLE_CHATS,
    status: { roost: { state: 'online' } },
  }
  rt.reset()
  let tree = expand(mod.ModelTab(props))
  const btn = findNodes(tree, (n) => n.type === 'button' && textOf(n).includes('展开单个 QQ / 群的例外'))[0]
  assert.ok(btn, '应有展开单个例外的按钮')
  btn.props.onClick()
  rt.rewind()
  tree = expand(mod.ModelTab(props))
  const pickers = findNodes(tree, (n) => n.type === 'input' && String(n.props?.role) === 'combobox'
    && String(n.props?.placeholder || '').includes('搜群名或 chatId'))
  assert.equal(pickers.length, 1, '展开后目标输入是搜索式 TargetPicker')
  assert.ok(textOf(tree).includes('单个 QQ / 群的例外'), '例外区仍正常渲染')
})

test('011 接线：两处绑定区共用 TargetPicker，保存路径与旧 byChat 键值不变', () => {
  const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
  const her = src.slice(src.indexOf('function HerTab('), src.indexOf('function MemoryTab('))
  const model = src.slice(src.indexOf('function ModelBlock('), src.indexOf('function CommandCard('))

  assert.ok(her.includes('h(TargetPicker,'), '人格页按群目标用共用 TargetPicker')
  assert.ok(her.includes("ariaLabel: '人格页看哪个会话'"), '人格页目标选择器 aria 标签保留')
  assert.ok(her.includes("resolveTargetLabel(targetOptions, cid)"), '已保存 ByChat 目标显示解析名/失效标注')
  assert.ok(her.includes("post('/personas/use', { id, chatId })"), '人格写入仍走原 /personas/use + chatId')
  assert.ok(her.includes("post('/personas/unuse', { chatId })"), '人格移除仍走原 /personas/unuse + chatId')

  assert.ok(model.includes('h(TargetPicker,'), '模型按会话目标用共用 TargetPicker')
  assert.ok(model.includes('value: add.id'), '模型目标仍以 add.id（chatId）为唯一写入值')
  assert.ok(model.includes("resolveTargetLabel(targetOptions, x.id)"), '模型例外列表显示解析名/失效标注')
  assert.ok(model.includes("apply({ chatId: add.id, kind: add.kind, ...s }, '已设为该聊天模型')"),
    '模型保存仍走原 model.set chatId 路径')
  assert.ok(src.includes("once('chats', loadChats)"), '模型页复用现有 /chats 预拉')

  // 配置形状没改：不改 byChat 的键名/值格式，也不新增持久化键
  const tsSrc = readFileSync(new URL('../ts-src/config.ts', import.meta.url), 'utf8')
  assert.ok(tsSrc.includes('byChat: {},'), 'model.byChat 默认形状未动')
  assert.equal(/targetPicker|targetPickerOptions/.test(tsSrc), false, '没有新增配置键')
})
