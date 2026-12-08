/**
 * AI 味检测：只**指出**位置和原因，不改写、不拦截。
 *
 * ## 为什么不照抄 aurabot 的 `fish_tone`（自动润色）
 *
 * 那边的语气是插件设置，改写不会踩到别人；我方语气来自**人格正文 + 说话示例**，
 * 那是用户一个字一个字写的最高优先级风格来源。出站自动改写等于拿一份通用规则
 * 去覆盖人格——她本来该这么说，被改成「不像 AI 的标准口语」，人格就废了。
 *
 * 所以这里只做**体检**：告诉用户「这几句像模型写的」，改不改由人定。
 *
 * ## 为什么规则这么少
 *
 * 中文「AI 味」没有客观定义，规则越多误报越多。这里只收两类：
 *   1. **几乎不可能是真人闲聊会说的话**（「作为 AI」「希望对你有帮助」）；
 *   2. **成套出现才有意义**的模板（「首先…其次…最后」要凑齐才算，单说「最后」不算）。
 *
 * 单条规则命中不构成结论，只有累计权重过线才给「像 AI」的判断——这和「命中
 * 一个词就说这句话是 AI 写的」是两件事。
 */
/** 权重：3 = 几乎不可能是真人闲聊；2 = 模板句；1 = 轻微 */
const RULES = [
    // ── 身份暴露
    { re: /作为(?:一个)?\s*(?:AI|人工智能|语言模型|助手)/giu, w: 3, note: '真人不会自称 AI / 语言模型' },
    { re: /(?:我)?(?:只)?是一个?(?:AI|人工智能|语言模型)/giu, w: 3, note: '真人不会自称 AI / 语言模型' },
    // ── 客服腔收尾
    { re: /希望(?:这些|以上|这个)?(?:内容)?(?:能)?对(?:你|您)(?:有所|有)?帮助/gu, w: 3, note: '「希望对你有帮助」是客服收尾，闲聊里没人这么说话' },
    { re: /还有(?:什么|其他)(?:可以|能)(?:帮|为)(?:你|您)/gu, w: 3, note: '「还有什么可以帮你」是客服话术' },
    { re: /(?:欢迎|随时)(?:随时)?(?:提问|告诉我|联系我)/gu, w: 2, note: '「随时提问 / 告诉我」是客服话术' },
    // ── 总结升华
    { re: /(?:总的来说|综上所述|总而言之|概括来说|整体而言|说到底)/gu, w: 2, note: '总结陈词，闲聊里很少见' },
    { re: /(?:值得(?:一提|注意)的是|需要(?:指出|说明)的是|不难发现|可以看出)/gu, w: 2, note: '书面转场句' },
    { re: /(?:让我们|咱们)(?:一起)?(?:来)?(?:看看|聊聊|探讨|了解)/gu, w: 2, note: '「让我们一起…」是讲解腔' },
    { re: /(?:首先|其次|再次|最后)[，,、]/gu, w: 1, note: '「首先 / 其次 / 最后」是列提纲的口吻' },
    // ── 推销腔
    { re: /(?:强烈推荐|必须试试|绝对(?:不会|让你)|保证让你|一定要试试|亲测有效)/gu, w: 2, note: '推销词，真人更多说「还行 / 不知道」' },
    // ── 语病 / 冗余（低权重，只提示）
    { re: /进行(?:了)?(?:一次|一个)?(?:讨论|分析|思考|了解|学习|优化|处理)/gu, w: 1, note: '「进行+名词」可直接用动词（讨论了 / 分析了）' },
    { re: /((?:非常|特别|十分))\1/gu, w: 1, note: '叠用程度副词（非常非常）' },
    { re: /的的|了了|是是/gu, w: 1, note: '重复虚词，多半是拼出来的句子' },
    { re: /通过[\s\S]{0,24}使得/gu, w: 1, note: '「通过…使得…」是翻译腔' },
];
/** 同一条规则在同一段里最多算这么多次，避免一句话刷满权重 */
const MAX_HITS_PER_RULE = 2;
export const AI_FLAVOR_LIMITS = Object.freeze({ text: 4000 });
/**
 * 检测一段文字。
 *
 * @param {string} text
 * @returns {{hits: {start:number, text:string, note:string, weight:number}[], score:number, verdict:'clean'|'mild'|'strong', counts: Record<string, number>}}
 */
export function detect(text) {
    const s = String(text ?? '').slice(0, AI_FLAVOR_LIMITS.text);
    const hits = [];
    const counts = {};
    let score = 0;
    for (const rule of RULES) {
        rule.re.lastIndex = 0;
        let n = 0;
        for (const m of s.matchAll(rule.re)) {
            if (n >= MAX_HITS_PER_RULE)
                break;
            hits.push({ start: m.index, text: m[0], note: rule.note, weight: rule.w });
            counts[rule.note] = (counts[rule.note] || 0) + 1;
            score += rule.w;
            n += 1;
        }
    }
    hits.sort((a, b) => a.start - b.start);
    /**
     * 拆档：
     *   · clean：没有命中，或只有 1 分（一两处「进行讨论」不值得报警）
     *   · mild：2–4 分，模板句痕迹，建议看看
     *   · strong：≥5 分，或命中任意 3 分规则，基本就是模型腔
     */
    const heavy = hits.some((h) => h.weight >= 3);
    const verdict = heavy || score >= 5 ? 'strong' : score >= 2 ? 'mild' : 'clean';
    return { hits: hits.slice(0, 20), score, verdict, counts };
}
/** 给人看的一段结论（面板直接显示，别再让前端拼文案） */
export function describe(result) {
    const r = result || { hits: [], score: 0, verdict: 'clean' };
    if (r.verdict === 'clean')
        return r.hits.length ? '只有一两处轻微痕迹，可以不管。' : '没发现明显的 AI 腔。';
    if (r.verdict === 'mild')
        return `有 ${r.hits.length} 处模板句痕迹（累计 ${r.score} 分），能改就改。`;
    return `像模型写的：${r.hits.length} 处命中，累计 ${r.score} 分。`;
}
