/**
 * U55 插件过滤器：模型生成用提示词（纯逻辑，不解析、不求值）。
 *
 * 唯一语法真相在框架仓 `plugin-filter-expr`；这里只负责把「字段表 + 语法 +
 * 正反例 + 用户描述」拼成一段 ≤2000 字的 user 消息，并提供一个 ≤1000 字的
 * system 角色/输出约束常量。
 *
 * 不实现表达式解析 / 求值 / 校验——框架 `POST /api/plugin-filters/check`
 * 才是唯一校验入口。
 */
export const PLUGIN_FILTER_SYSTEM = [
    '你是 QQ 机器人插件过滤规则生成器。把用户用自然语言描述的过滤需求转成一条合法表达式。',
    '只输出一条表达式本身；不要解释，不要 Markdown，不要代码围栏，不要 if/return 包装，不要多余文字。',
    '表达式只能使用 session.<字段>、字符串/数字/布尔字面量、数组字面量、比较运算（=== !== == != >= <= > <）、逻辑运算（! && ||）、括号，以及字符串方法 includes/startsWith/endsWith（只能调用一次）。',
    '字段仅限：kind、isDirect、chatId、groupId、guildId、channelId、userId、botId、isCommand、command、level、isOwner、mentioned。',
    '无法生成合法表达式时只输出 false。',
].join('\n');
/** 13 个会话字段（与 129 §5.4 字段表同版） */
export const PLUGIN_FILTER_FIELDS = [
    { name: 'kind', type: 'string', fallback: "''", desc: '会话类型：group 群聊 / c2c 私聊 / guild 频道 / dm 频道私信' },
    { name: 'isDirect', type: 'bool', fallback: 'false', desc: '是否私聊' },
    { name: 'chatId', type: 'string', fallback: "''", desc: '会话 id' },
    { name: 'groupId', type: 'string', fallback: "''", desc: '群 id（私聊为空）' },
    { name: 'guildId', type: 'string', fallback: "''", desc: '频道 id' },
    { name: 'channelId', type: 'string', fallback: "''", desc: '子频道 id' },
    { name: 'userId', type: 'string', fallback: "''", desc: '发送者 id' },
    { name: 'botId', type: 'string', fallback: '当前 bot id', desc: '机器人 id' },
    { name: 'isCommand', type: 'bool', fallback: 'false', desc: '是否命令消息' },
    { name: 'command', type: 'string', fallback: "''", desc: '命令名（小写）' },
    { name: 'level', type: 'number', fallback: '9999', desc: '0 主人 / 1 管理员 / 2 群管 / 3 助手 / 10+ 插件区 / 9999 无权限' },
    { name: 'isOwner', type: 'bool', fallback: 'false', desc: '是否主人' },
    { name: 'mentioned', type: 'bool', fallback: 'false', desc: '是否 @ 了机器人' },
];
export const PLUGIN_FILTER_MAX_USER_PROMPT = 2000;
const TRUNCATED_NOTE = '…（描述过长已截断）';
function fieldTableText() {
    const lines = ['【字段表】只能使用 session.<字段>：'];
    for (const f of PLUGIN_FILTER_FIELDS) {
        lines.push(`- ${f.name}: ${f.type}，默认 ${f.fallback}；${f.desc}`);
    }
    return lines.join('\n');
}
function templateHead() {
    return [
        fieldTableText(),
        '',
        '【语法】',
        "- 字段写成 session.kind、session.level；字符串用单/双引号；数组写成 ['a','b']。",
        '- 比较：=== !== == != >= <= > <（不可链式）；逻辑：! > 比较 > && > ||，可加括号。',
        "- 字符串方法：session.groupId.includes('123')、session.command.startsWith('help')、session.userId.endsWith('x')；方法不可链式。",
        '- 不支持函数、正则、对象、赋值、模板字符串、其它字段或方法；表达式 ≤2000 字符。',
        '',
        '【正例】',
        "- 只在群聊且非命令消息：session.kind === 'group' && !session.isCommand",
        "- 群 123 里管理员以上且 @ 机器人：session.groupId === '123' && session.level <= 1 && session.mentioned",
        "- 命令 help 或命令在列表：session.isCommand && (session.command === 'help' || ['a','b'].includes(session.command))",
        '【反例】',
        '- 不要写 session.foo、process.exit(1)、new RegExp、/abc/、a = b、`模板`。',
        '- 不要输出解释、Markdown 围栏、if (...) { ... } 或 return。',
        '',
        '【用户描述】',
    ].join('\n');
}
/**
 * 组装 user 消息：字段表 + 语法 + 正反例 + 用户描述，总长 ≤2000 字。
 * 描述过长时截断并附提示。
 */
export function buildPluginFilterUserPrompt(description, { maxLength = PLUGIN_FILTER_MAX_USER_PROMPT } = {}) {
    const limit = Math.max(200, Math.min(PLUGIN_FILTER_MAX_USER_PROMPT, Number(maxLength) || PLUGIN_FILTER_MAX_USER_PROMPT));
    const head = templateHead();
    const desc = String(description ?? '').replace(/\s+/g, ' ').trim();
    const budget = limit - head.length - 1;
    if (budget <= 0)
        return head.slice(0, limit);
    if (desc.length <= budget)
        return `${head}\n${desc}`;
    const cut = Math.max(0, budget - TRUNCATED_NOTE.length);
    return `${head}\n${desc.slice(0, cut)}${TRUNCATED_NOTE}`;
}
