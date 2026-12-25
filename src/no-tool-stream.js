/**
 * 无工具直调流与有界串行队列（014 从 `review.ts` 迁出并做小函数拆分）。
 *
 * 供插件过滤生成轮（`pluginFilterTurn`）与扩展代发决断（`brokerReviewTurn`）共用。
 * 与已删除的「全链路逐句发送前审核」无关：这里只负责把 `llm.stream` 的文本流安全收完，
 * 保证请求侧不带工具、流内拒绝任何工具块、响应 abort 并妥善收尾迭代器与用量回调。
 */
const isObj = (v) => v !== null && typeof v === 'object';
function propVal(obj, key) {
    return obj == null ? undefined : obj[key];
}
function propOr(obj, key, fallback) {
    const v = propVal(obj, key);
    return v == null ? fallback : v;
}
function strVal(v) {
    return v == null ? '' : String(v);
}
const makeStreamAbortError = (message = '模型流已被中止') => {
    const err = new Error(message);
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
};
function isAborted(signal) {
    return signal != null && signal.aborted === true;
}
function throwIfAborted(signal) {
    if (isAborted(signal))
        throw makeStreamAbortError();
}
function makeAbortRacer(signal) {
    if (!signal)
        return null;
    const box = { onAbort: null, promise: null };
    box.promise = new Promise((_, reject) => {
        box.onAbort = () => reject(makeStreamAbortError());
    });
    /** 预挂 catch：竞速已分胜负后晚到的 abort 拒绝不会变 unhandled */
    box.promise.catch(() => { });
    if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', box.onAbort, { once: true });
    }
    return box;
}
function raceAbort(work, abortPromise) {
    if (!abortPromise)
        return Promise.resolve(work);
    return Promise.race([Promise.resolve(work), abortPromise]);
}
function iterFactory(stream) {
    if (stream == null)
        return null;
    const ai = propVal(stream, Symbol.asyncIterator);
    if (typeof ai === 'function')
        return () => ai.call(stream);
    const si = propVal(stream, Symbol.iterator);
    if (typeof si === 'function')
        return () => si.call(stream);
    return null;
}
function resolveStreamIterator(stream) {
    const make = iterFactory(stream);
    if (!make)
        throw new Error('llm.stream 未返回可迭代流');
    return make();
}
function detachAbort(signal, onAbort) {
    if (!signal || !onAbort)
        return;
    if (typeof signal.removeEventListener !== 'function')
        return;
    signal.removeEventListener('abort', onAbort);
}
function shouldYieldMacro(prev) {
    return (prev & 63) === 0 && prev > 0;
}
function yieldMacroTask() {
    return new Promise((resolve) => setImmediate(resolve));
}
function readUsage(usageFromChunk, chunk, currentBilled) {
    if (typeof usageFromChunk !== 'function')
        return currentBilled;
    try {
        const u = usageFromChunk(chunk);
        return u || currentBilled;
    }
    catch {
        return currentBilled;
    }
}
const TOOL_CHUNK_TYPES = new Set(['tool-call', 'tool-call-delta']);
function isToolChunk(c) {
    if (!isObj(c))
        return false;
    if (TOOL_CHUNK_TYPES.has(c.type))
        return true;
    if (c.blockType === 'tool-call')
        return true;
    if (propVal(propOr(c, 'block', null), 'type') === 'tool-call')
        return true;
    return propVal(propOr(c, 'reason', null), 'kind') === 'tool-calls';
}
function makeToolCallError() {
    return Object.assign(new Error('无工具回合拒绝模型的工具调用'), { code: 'NO_TOOL_STREAM_TOOL_CALL' });
}
function failureMessage(failure, fallback) {
    if (!isObj(failure))
        return fallback;
    return String(failure.message || failure.code || fallback);
}
function finishErrorOf(reason) {
    if (!isObj(reason))
        return null;
    if (reason.kind === 'error') {
        const err = new Error(failureMessage(reason.failure, '模型报错'));
        err.code = isObj(reason.failure) ? reason.failure.code : undefined;
        return err;
    }
    if (reason.kind === 'aborted')
        return makeStreamAbortError(failureMessage(reason.failure, '模型流已中止'));
    return null;
}
function inspectChunkError(chunk) {
    if (!isObj(chunk))
        return null;
    if (isToolChunk(chunk))
        return makeToolCallError();
    if (chunk.type !== 'finish')
        return null;
    return finishErrorOf(chunk.reason);
}
function textDeltaOf(chunk) {
    if (!isObj(chunk))
        return '';
    return chunk.type === 'text-delta' ? strVal(chunk.text) : '';
}
function isDoneStep(step) {
    if (!step)
        return true;
    return Boolean(step.done);
}
async function drainNoToolIterator(it, state, io) {
    const signal = propOr(io, 'signal', null);
    const abortPromise = propOr(io, 'abortPromise', null);
    const usageFromChunk = propOr(io, 'usageFromChunk', null);
    let steps = 0;
    for (;;) {
        throwIfAborted(signal);
        /** 同步无限可迭代不会自己让出事件循环：每 64 块让一次宏任务，保证 abort 定时器能触发 */
        if (shouldYieldMacro(steps++))
            await yieldMacroTask();
        const step = await raceAbort(it.next(), abortPromise);
        throwIfAborted(signal);
        if (isDoneStep(step)) {
            state.completed = true;
            return;
        }
        const chunk = propVal(step, 'value');
        if (!chunk)
            continue;
        state.billed = readUsage(usageFromChunk, chunk, state.billed);
        const err = inspectChunkError(chunk);
        if (err)
            throw err;
        state.text += textDeltaOf(chunk);
    }
}
function shouldCloseIt(it, completed) {
    if (completed)
        return false;
    if (!it)
        return false;
    return typeof it.return === 'function';
}
function raceCloseTimeout(retP, ms) {
    let timer = null;
    const guard = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
    return Promise.race([retP, guard]).finally(() => { clearTimer(timer); });
}
function clearTimer(timer) {
    if (timer)
        clearTimeout(timer);
}
async function closeIteratorBounded(it, completed) {
    if (!shouldCloseIt(it, completed))
        return;
    try {
        const retP = Promise.resolve(it.return());
        retP.catch(() => { });
        /** 发起关闭但不无限等卡死流：最多等 200ms，绝不因收尾阻塞让超时预算失效 */
        await raceCloseTimeout(retP, 200);
    }
    catch { /* 收尾失败不覆盖主错误 */ }
}
/**
 * 无工具直调流的收集与硬约束（纯函数，不依赖宿主单例）。
 *
 * 契约：
 *   · 迭代前与每轮循环检查 `signal.aborted`，并和 `iterator.next()` 竞速——即使底层
 *     流卡住不吐块，abort 也能立刻退出循环，并在 `finally` 调 `iterator.return()` 收尾；
 *   · 拒绝任何工具块：`block-start`（`blockType:'tool-call'`）/ `tool-call-delta` /
 *     `block-end`（`block.type==='tool-call'`），外加 `type:'tool-call'` 与
 *     `reason.kind==='tool-calls'`——出现即抛错，绝不返回半截文本；
 *   · `finish.reason.kind === 'error'`：抛 Error，`message = failure.message || failure.code || '模型报错'`，
 *     并把 `failure.code` 挂到 `err.code`；
 *   · `finish.reason.kind === 'aborted'`：抛 AbortError，不把半截文本当结果；
 *   · usage：通过 `usageFromChunk` 提取累计最新一份，结束（含异常）时若拿到过非空 usage
 *     才调一次 `onUsage(billed)`；无 usage 不回调，回调异常吞掉不影响主结果。
 */
export async function collectNoToolStream(streamIterable, opts = {}) {
    const o = isObj(opts) ? opts : {};
    const signal = propOr(o, 'signal', null);
    const usageFromChunk = propOr(o, 'usageFromChunk', null);
    const onUsage = propOr(o, 'onUsage', null);
    const state = { text: '', billed: null, completed: false };
    const racer = makeAbortRacer(signal);
    const abortPromise = racer ? racer.promise : null;
    let it = null;
    try {
        throwIfAborted(signal);
        const stream = await raceAbort(streamIterable, abortPromise);
        throwIfAborted(signal);
        it = resolveStreamIterator(stream);
        await drainNoToolIterator(it, state, { signal, abortPromise, usageFromChunk });
        throwIfAborted(signal);
        return state.text;
    }
    finally {
        if (racer)
            detachAbort(signal, racer.onAbort);
        await closeIteratorBounded(it, state.completed);
        notifyUsage(state.billed, onUsage);
    }
}
function notifyUsage(billed, onUsage) {
    if (billed && typeof onUsage === 'function') {
        try {
            onUsage(billed);
        }
        catch { /* 记账失败不影响本轮结果 */ }
    }
}
function hasStreamFn(llm) {
    return llm != null && typeof llm.stream === 'function';
}
function resolveRunSignal(opts, params) {
    const o = isObj(opts) ? opts : {};
    return o.signal !== undefined ? o.signal : propOr(params, 'signal', null);
}
/**
 * 无工具校验 + `llm.stream` 直调 + `collectNoToolStream` 收流。
 *
 * 发送前硬闸：`params` 里出现非空 `tools` / `toolHistory` 直接抛错；
 * 参数与 abort 预检通过后才调 `onStart()`（紧挨 `llm.stream` 之前，恰好一次）再发起流。
 */
export async function runNoToolStream(llm, params, opts = {}) {
    if (!hasStreamFn(llm))
        throw new Error('宿主没有暴露 llm.stream');
    if (hasToolParams(params)) {
        throw Object.assign(new Error('无工具请求中出现了工具，已阻止发送'), { code: 'NO_TOOL_STREAM_PARAMS' });
    }
    const signal = resolveRunSignal(opts, params);
    throwIfAborted(signal);
    const o = isObj(opts) ? opts : {};
    if (typeof o.onStart === 'function')
        o.onStart();
    const stream = llm.stream(params);
    return await collectNoToolStream(stream, {
        signal,
        usageFromChunk: propOr(o, 'usageFromChunk', undefined),
        onUsage: propOr(o, 'onUsage', undefined),
    });
}
function hasToolParams(params) {
    if (!isObj(params))
        return false;
    return params.tools != null || params.toolHistory != null;
}
/**
 * 无工具模型回合的串行队列：前一轮收尾后才开下一轮，有界等待超时抛
 * `code: 'NO_TOOL_QUEUE_BUSY'` 并自行放门（绝不让后续轮次堵死在链尾）。
 */
export function createNoToolQueue() {
    let tail = Promise.resolve();
    function acquire(waitMs) {
        const prev = tail;
        let release;
        const mine = new Promise((res) => { release = res; });
        tail = prev.then(() => mine).catch(() => { });
        return new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (settled)
                    return;
                settled = true;
                release();
                reject(Object.assign(new Error('无工具回合排队超时'), { code: 'NO_TOOL_QUEUE_BUSY' }));
            }, Math.max(1, Math.round(Number(waitMs) || 1)));
            prev.then(() => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                resolve(release);
            });
        });
    }
    return { acquire };
}
