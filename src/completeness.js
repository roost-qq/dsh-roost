/**
 * 去抖判定：用户说完了没？
 *
 * 纯函数、零 import——`createMerger` 与单测共用。
 *
 * 只认两类「明显还没说完」的信号（宁可漏判，不可误伤被 @ 的即时性）：
 *   1. 话头：哦对了 / 我想起来了 / 然后 / 而且… 且没有句尾标点
 *   2. 连续短碎片：≥3 条 1–4 字、无句尾的消息
 *
 * 命令（`/xxx`、`\xxx`）不是自然语言，一律视为完整、立即放行——
 * 命令走的是 `verdict.force` 同一条路径，判定层必须自己把它摘出来。
 */
/** 明显「还有下文」的起头。句尾标点出现时视为说完（「对了。」）。 */
const LEAD_IN = /^(?:(?:哦|啊)?对了|我想起来了|话说(?:回来)?|然后|就是|而且|另外|顺便|还有|等等|那个|所以|接下来|再就是|以及)/;
const END_MARK = /[。！？!?~～…]$/;
const COMMAND = /^\s*[/\\]/;
const FRAGMENT = /^[\u4e00-\u9fa5a-zA-Z0-9]{1,4}$/;
const textOf = (item) => String(item?.content ?? item?.text ?? item ?? '').trim();
/** 命令文本（不在判定层等待） */
export function isCommandText(text) {
    return COMMAND.test(textOf(text));
}
/** 话头：命中且无句尾 → 还在起头 */
export function isConversationLeadIn(text) {
    const s = textOf(text);
    if (!s || isCommandText(s))
        return false;
    return LEAD_IN.test(s) && !END_MARK.test(s);
}
/** 短碎片：1–4 字且无句尾（命令不算） */
export function shortFragment(text) {
    const s = textOf(text);
    if (!s || isCommandText(s) || END_MARK.test(s))
        return false;
    return FRAGMENT.test(s);
}
/**
 * 一批消息算不算说完。
 *
 * 输入是 merger 攒着的 evt 数组，判据只看最后一条 + 尾部连续碎片数；
 * 早先的完整消息不改变判定（用户最后一句才是「现在说完了没」的信号）。
 *
 * @param {Array|object} items evt 数组（或单条）
 * @returns {{complete: boolean, reason: string}}
 */
export function looksComplete(items) {
    const texts = (Array.isArray(items) ? items : [items]).map(textOf).filter(Boolean);
    if (!texts.length)
        return { complete: true, reason: 'empty' };
    const last = texts[texts.length - 1];
    if (isCommandText(last))
        return { complete: true, reason: 'command' };
    if (END_MARK.test(last))
        return { complete: true, reason: 'end-mark' };
    if (isConversationLeadIn(last))
        return { complete: false, reason: 'lead-in' };
    /** 连续碎片 >= 3 才判未完成：单条「嗯」「好」可能是完整回复，不能误伤 */
    let run = 0;
    for (let i = texts.length - 1; i >= 0; i--) {
        if (!shortFragment(texts[i]))
            break;
        run += 1;
    }
    if (run >= 3)
        return { complete: false, reason: 'fragments' };
    return { complete: true, reason: 'default' };
}
