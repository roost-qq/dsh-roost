/**
 * 扩展上下文的「拼装」：把两路来源合成一段文本，交给 order 895 那个注入点。
 *
 * ## 为什么单独一个模块
 *
 * 这段逻辑原本写在 `host.js` 的 `mount()` 闭包里，三个问题：
 *   · `host.js` 已经一万两千行，再塞一段没人找得到；
 *   · 闭包里没法单测 —— 而这里恰好全是**容易出错又难复现**的判断
 *     （哪些扩展算数、没热过怎么办、静态段和现算段的顺序）；
 *   · 注入内容会直接进 system prompt，拼错了模型看到的就是错的，
 *     比普通业务逻辑更该有测试盯着。
 *
 * ## 两路来源
 *
 * | 来源 | 谁提供 | 特点 |
 * |---|---|---|
 * | 现算段 | inprocess 模块的 `__context()` | 能知道本轮是哪个会话；必须同步 |
 * | 静态段 | `/v1/prompt.context` 注册的文本 | 扩展自己决定写什么，宿主原样拼 |
 *
 * 顺序是**现算在前、静态在后**：现算的通常更贴当前话题，放前面模型更容易用上。
 *
 * ## 为什么没热过要单独处理
 *
 * `__context` 的模块是 `await import()` 加载的（异步），而调用方必须同步拿到
 * 字符串。所以「没热过」这一轮只能跳过，同时踢一次异步预热，下一轮自然就有。
 * 这个判断不能靠「读回来是空串」——扩展完全可能热好了但这一轮就是不想注入。
 */
/**
 * @param {object} deps
 * @param {() => Array<{id:string, manifest:object, dir:string}>} deps.listOf
 *   当前已装扩展清单（宿主传 `extRegistry.list()`）
 * @param {(id:string, input:{chatId:string,userText:string}) => string} deps.readContext
 *   同步读一段现算上下文（宿主传 `readInProcessContext`）
 * @param {(id:string) => boolean} deps.isWarm
 *   这个扩展的模块热过没有（宿主传 `isInProcessWarm`）
 * @param {(ext:object) => void} deps.onCold
 *   发现没热过时调一次，宿主在这里踢异步预热
 * @param {(chatId:string) => string} deps.renderStatic
 *   渲染 `/v1/prompt.context` 注册的静态段
 * @param {(chatId:string) => string} [deps.userTextOf]
 *   本轮用户正文。首版宿主还拿不到（`chat` 里只有 chatId），传空串即可；
 *   留着这个口子是为了后面接上时不用再改这里的结构。
 * @returns {(chatId:string) => string}
 */
export function createExtContextJoiner({ listOf, readContext, isWarm, onCold, renderStatic, userTextOf, } = {}) {
    if (typeof listOf !== 'function' || typeof readContext !== 'function') {
        throw new TypeError('createExtContextJoiner 需要 listOf 与 readContext');
    }
    return function join(chatId) {
        const cid = String(chatId ?? '');
        const parts = [];
        /** 本轮正文：拿不到就是空串，不能是 undefined（扩展可能直接拼字符串） */
        let userText = '';
        if (typeof userTextOf === 'function') {
            try {
                userText = String(userTextOf(cid) ?? '');
            }
            catch {
                userText = '';
            }
        }
        let list = [];
        try {
            const raw = listOf();
            /**
             * 必须判 `Array.isArray`：`for...of` 遇到 `{}` 会抛
             * `list is not iterable`，而这里在**每轮 prompt 组装**的路径上——
             * 抛出去就是她的回话直接失败。宿主传的 `extRegistry.list()` 正常返回
             * 数组，但注入点不该假设上游永远正确。
             */
            list = Array.isArray(raw) ? raw : [];
        }
        catch {
            list = [];
        }
        for (const ext of list) {
            const ui = ext?.manifest?.ui;
            /** 只有声明了 inprocess 入口的扩展才有 `__context` 可言 */
            if (!ui || ui.runtime !== 'inprocess' || !ui.entry)
                continue;
            /**
             * 没热过 → 本轮跳过并踢一次预热。
             * 这里 `continue` 而不是读空串：`isWarm` 看的是「动作表建好没有」，
             * 比「读回来是不是空」准。
             */
            if (typeof isWarm === 'function' && !isWarm(ext.id)) {
                if (typeof onCold === 'function') {
                    try {
                        onCold(ext);
                    }
                    catch { /* 预热调度失败不该影响这一轮 */ }
                }
                continue;
            }
            let text = '';
            try {
                text = readContext(ext.id, { chatId: cid, userText });
            }
            catch {
                /** 单个扩展读崩了，别的扩展还得注入 */
                text = '';
            }
            const s = String(text ?? '').trim();
            if (s)
                parts.push(s);
        }
        if (typeof renderStatic === 'function') {
            try {
                const s = String(renderStatic(cid) ?? '').trim();
                if (s)
                    parts.push(s);
            }
            catch { /* 静态段读崩了也不影响现算段 */ }
        }
        return parts.join('\n\n');
    };
}
