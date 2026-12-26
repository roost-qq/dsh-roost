/**
 * 出站清洗：把「模型顺手抄进来的东西」从要发出去的话里剥掉。
 *
 * 为什么需要这一层：模型在 DSH 里看得到一大堆**由宿主注入**的内容
 * （消息头 `[昵称 (openid)]`、场景块、`# 输出协议`、系统提醒），
 * 它写正文时偶尔会顺着往下续写，把那些东西一起带进 `qq_send` 的 text。
 * 一旦发出去，群里看到的就是「【系统提醒，不是主人说的话】…」这种。
 *
 * 对照的是 aurabot beta 的两个修复（2026-11-17 核验后确认我们也没有）：
 *   · `fix/thinking-leak`：`src/chat/reply.js` 的 `thinkingTextRanges()`
 *   · `fix(#395)`：`src/security/leak-guard.js` 的 `cleanOutboundText()`
 *
 * 设计原则：**宁可漏删，不可误删**。
 *   · 只删「有明确标记」的思考段（【思考】…【/思考】、（思考：…）、
 *     「思考过程：」单独成行），不猜「哪些句子像思考」；
 *   · 注入块只从**行首**或**明确标记**处截断，不从正文中间剪；
 *   · 清洗后如果什么都不剩，返回空串，由调用方决定是否拒发。
 */
import { INJECT_STRONG, INJECT_LINE, ALL_HEADS } from './inject-heads.js';
import { codeRanges, inCode } from './outbound-actions.js';
import { stripAwaitReply } from './roost-decide.js';
/**
 * 正则转义：标题目前都是中文，但作者以后可能写 `·`、`#`、括号这类字符进来，
 * 不转义就会变成量词/分组，把整条规则改坏。转义只覆盖半角元字符——
 * 全角 `（）` 在正则里本来就不是元字符。
 */
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 显式包裹的思考块：【思考】…【/思考】、[analysis]…[/analysis] 这类 */
const THINK_BLOCK_RE = /(?:【|\[)\s*(?:思考|分析|推理|内心|思路|thinking|analysis|reasoning)\s*(?:】|\])[\s\S]*?(?:【|\[)\s*\/\s*(?:思考|分析|推理|内心|思路|thinking|analysis|reasoning)\s*(?:】|\])/gi;
/** 括号里的内心段：（思考：…）/（分析：…），限制长度避免吃掉整段正文 */
const THINK_PAREN_RE = /[（(]\s*(?:思考|分析|推理|内心活动)\s*[：:][\s\S]{0,1200}?[）)]/g;
/**
 * 单独成行的「思考过程：…」。
 *
 * 只在**同一行里出现元信息词**（用户/对方/需要/回复/意图…）时才删——
 * 否则会把正常回答里的「分析：这个方案有两个问题」误删。
 */
const THINK_LINE_RE = /(^|\n)([ \t]{0,4}(?:\*\*)?(?:思考过程|分析过程|推理过程|思考|分析|推理|内心活动|内心|思路|回复策略|回答策略|意图分析|用户意图)\s*[：:][^\n]*)(?=\n|$)/g;
const META_HINT_RE = /(?:用户|对方|她|他|我|需要|先|然后|回复|回答|意图|情绪|场景|判断|想)/;
/**
 * 「最终回答：」之前全是推理 —— 只在前面确实有元信息时才截。
 */
const FINAL_LINE_RE = /(?:^|\n)[ \t]*(?:最终回答|最终回复|最终答复|回复用户|答复)\s*[：:][ \t]*/;
const FINAL_PREFIX_RE = /(?:用户|对方|提问者|需要|让我|首先|接下来|分析|判断|回复|回答)/;
/**
 * 注入块标记：命中就从**这里**截到结尾。
 *
 * 这些都是宿主自己塞进上下文的，模型续写时会连它们一起抄下来。
 * `# 场景` / `# 输出协议` 只在**行首**才算（正文里出现的 # 不算）。
 */
/**
 * 消息头回显：`[小明 (AbC123…)]`。
 *
 * 这是**我们自己**的注入格式（每条消息前面那串），openid 是二十多位的随机串。
 * 模型顺着续写时会把整行抄进去，发到群里的就是「[小明 (AbC…)] 你好」——
 * 既是噪音，也是把一个不该公开的标识符甩出去。
 *
 * 只认「方括号 + 圆括号 + 8~64 位 base64url」，和 `AT_ID_RE` 同一个口径；
 * 正常聊天里几乎不会出现这个形状。
 */
const SPEAKER_TAG_RE = /\[[^\]\n]{1,40}\s*\(\s*[A-Za-z0-9_-]{8,64}\s*\)\]/g;
/**
 * 结构性注入标记：**登记表在 `inject-heads.js`**，这里只负责编译成正则。
 *
 * 以前这里写死三条，只认 `【系统提醒…】` / `【你在自己家里…】` / 行首 `# 场景`，
 * 而宿主实际注入的记忆块叫 `【你记得的事（通用）】`、开口素材叫
 * `【答应过还没做的】`——模型复述时一个都不认识，原样发到群里。
 *
 * 只在**行首**或**文首**取 `# 场景` 这类；正文里出现的 `#` 不算。
 */
const INJECT_HEADS = [
    new RegExp(`【(?:${INJECT_STRONG.map(escRe).join('|')})[^】\\n]*】`),
    new RegExp(`(?:^|\\n)[ \\t]*【(?:${INJECT_LINE.map(escRe).join('|')})[^】\\n]*】`),
    /(?:^|\n)[ \t]*#\s*(?:场景|输出协议|输出（当轮）|输出\(当轮\))/,
];
/**
 * 同一条规则的**全局**版本，给「跳过代码块、继续往后找」用。
 *
 * 单独编译而不是在函数里 `new RegExp`：注入判定每条消息都要跑，
 * 且 `exec` 会改 `lastIndex`，共用一个带 `g` 的实例会串味。
 */
const INJECT_SCAN = INJECT_HEADS.map((re) => new RegExp(re.source, 'g'));
/**
 * 第一处注入标记的位置；没有返回 -1。
 *
 * 三种来源取**最早**的那个：任意位置命中（strong）、行首命中（line）、
 * 以及**末尾的残片**。残片只在一种情形下出现：输出被长度截断，正好切在
 * 标题中间（`【系统提醒` 没有右括号）。它一定在文本末尾，所以只要最后
 * 一行还挂着一个未闭合的 `【`、且里面的字能对上某个已知标题的前缀，就删。
 *
 * **代码块内不算**：`【…】` 出现在围栏块或行内代码里时，是她在讲代码
 * （「你刚才发的是 \`【系统提醒】\` 这四个字」），不是在复述注入块。登记表
 * 从 2 条扩到三十余条后，误伤面跟着变大——以前只有 `系统提醒` 会撞上，
 * 现在 `【这几天】`、`【关系】` 这类普通词也可能出现在她写的示例里。
 * 围栏识别与 `outbound-actions` 的 `<<image>>` 解析同一口径（`codeRanges`），
 * 不另写一套：两份实现迟早会漂移。
 */
function injectCutIndex(t) {
    const ranges = codeRanges(t);
    let idx = -1;
    const take = (at) => {
        if (at < 0 || inCode(at, ranges))
            return;
        if (idx === -1 || at < idx)
            idx = at;
    };
    for (const scan of INJECT_SCAN) {
        /**
         * 同一形状可能在代码块里先命中一次、正文里再命中一次，
         * 只看第一次匹配是不够的——那样围栏里那一处会把正文里的挡掉。
         */
        scan.lastIndex = 0;
        let m;
        while ((m = scan.exec(t))) {
            // 行首标记的 index 含前导换行，别把换行一起留成空行
            const at = m[0].startsWith('\n') ? m.index + 1 : m.index;
            if (inCode(at, ranges))
                continue;
            take(at);
            break;
        }
    }
    const frag = /【([^】\n]*)$/.exec(t);
    if (frag) {
        const body = frag[1].trim();
        /** 空 = 只截到一个 `【`；非空 = 前缀能对上已知标题才算残片 */
        const known = body === '' || ALL_HEADS.some((h) => h.startsWith(body));
        if (known)
            take(frag.index);
    }
    return idx;
}
/**
 * 清洗一段要发出去的话。
 *
 * 两档，按调用位置选：
 *   · `full`（默认，`qq_send` 用）：全部规则。模型走工具发言时，正文就是
 *     它的草稿，所以「最终回答：」这类前缀可以放心截。
 *   · `light`（通道层用，覆盖主回复 / 主动 / 扩展 `/v1/send`）：只做
 *     **注入块截断 / 消息头回显 / 显式思考块**。不做「最终回答：」——
 *     那条判据假设「前面是推理」，而扩展发来的正文可能是正常引用一句话，
 *     截错了就是整条内容消失，而扩展没有重试语义。
 *
 * @param {string} raw 模型给的正文
 * @param {{level?:'full'|'light'}} [opts]
 * @returns {string} 清洗后的文本（可能为空串）
 */
export function cleanOutbound(raw, opts = {}) {
    const level = opts.level === 'light' ? 'light' : 'full';
    let t = String(raw ?? '');
    if (!t)
        return '';
    // 1) 注入块：从这里截断。先做这一步，后面的清理才有意义——
    //    否则「# 输出协议」后面的整段规则会被当成正文保留下来。
    const cut = injectCutIndex(t);
    if (cut === 0)
        return ''; // 出现在最开头 = 整段都是注入内容
    if (cut > 0)
        t = t.slice(0, cut);
    // 2) 消息头回显（带 openid 的那种）
    t = t.replace(SPEAKER_TAG_RE, '').replace(/^[ \t]+/gm, '');
    /**
     * 2.5) ACP 包装标记：`<acp tokens="86" type="text">正文</acp>` 只留正文。
     *
     * DSH 把上下文转给模型时会包一层 `<acp …>`；模型偶尔会把这层标签一起
     * 抄进正文（`guardOutgoing` 只能拦住「整条只剩标签」那种，混在句子里
     * 它就判不出来）。这里的处理是**剥壳不剥肉**：标签扔了，里面的字留着。
     *
     * 属性里可能有引号和空格，所以只认「acp 开头 + 不含尖括号的属性 + 闭合」。
     * 不认识的标签一律不动——别为了兜底把正文里的 `<div>` 也吃了。
     */
    t = t.replace(/<\s*acp(?:\s[^<>]*)?>([\s\S]*?)<\s*\/\s*acp\s*>/gi, '$1');
    t = t.replace(/<\s*\/?\s*acp(?:\s[^<>]*)?\/?>/gi, '');
    /**
     * 2.6) 内部控制标记 `<await-reply …/>`：只供宿主解析等待状态，任何对外
     * 文本（正文 / Markdown / 主动 / 代发）都不能残留标记与 user openid。
     */
    t = stripAwaitReply(t);
    // 3) 显式思考块
    t = t.replace(THINK_BLOCK_RE, '');
    t = t.replace(THINK_PAREN_RE, '');
    // 3.5) 单独成行的「思考过程：…」
    t = t.replace(THINK_LINE_RE, (full, lead, line) => (META_HINT_RE.test(line) ? lead : full));
    // 4) 「最终回答：」前缀 —— 只保留它后面（light 档不做，见函数头注释）
    if (level === 'full') {
        const final = FINAL_LINE_RE.exec(t);
        if (final) {
            const prefix = t.slice(0, final.index);
            /** 在开头（prefix 为空）是模型明显写错了标记；前面是推理时就整段截掉 */
            if (final.index === 0 || FINAL_PREFIX_RE.test(prefix)) {
                t = t.slice(final.index + final[0].length);
            }
        }
    }
    // 5) 收尾：去掉因删除产生的连续空行与首尾空白
    return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
