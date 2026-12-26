import { randomUUID } from 'node:crypto';
import { pickModelFor } from './model-pick.js';
/**
 * 088-2a：从直调流（`llm.stream`）的 chunk 里提取「服务商回报的一次调用用量」。
 *
 * 为什么做成容错探针：DSH 不同版本的回报形态不完全一致——已知三种：
 *   1. 独立 `usage` chunk（aurabot beta `src/core/llm/usage/proxy.ts:16` 的口径）；
 *   2. `finish` chunk 顶层带 `usage` / `tokenUsage`；
 *   3. `finish.reason` 里带 `usage`。
 * 字段名同时认 DSH `tokenUsage` 的 `uncachedInputTokens/cacheReadTokens/...`、
 * 模型适配层的 `inputTokens/outputTokens/...` 与 snake_case。
 *
 * **没有就是没有**：一个数字都没有（或全为 0/非法）返回 `null`，调用方不记、不估算。
 */
export function usageFromStreamChunk(chunk) {
    if (!chunk || typeof chunk !== 'object')
        return null;
    const raw = chunk.type === 'usage'
        ? chunk.usage
        : chunk.type === 'finish'
            ? (chunk.usage ?? chunk.tokenUsage ?? chunk.reason?.usage ?? null)
            : (chunk.usage && typeof chunk.usage === 'object' ? chunk.usage : null);
    if (!raw || typeof raw !== 'object')
        return null;
    const pick = (...keys) => {
        for (const k of keys) {
            const v = raw[k];
            if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0) {
                return Number(v);
            }
        }
        return 0;
    };
    const usage = {
        uncached: pick('uncached', 'uncachedInputTokens', 'uncached_input_tokens', 'inputTokens', 'input_tokens', 'prompt_tokens'),
        cacheRead: pick('cacheRead', 'cacheReadTokens', 'cache_read_tokens', 'cache_read_input_tokens'),
        cacheWrite: pick('cacheWrite', 'cacheWriteTokens', 'cache_write_tokens', 'cache_creation_input_tokens'),
        output: pick('output', 'outputTokens', 'output_tokens', 'completion_tokens'),
    };
    if (!usage.uncached && !usage.cacheRead && !usage.cacheWrite && !usage.output)
        return null;
    return usage;
}
/** 单张 base64 上限；导出供测试断言它与 `gallery-organize.ts` 的 `MAX_B64` 对齐 */
export const MAX_B64 = 400_000;
/** 一次最多送给看图模型的张数 */
const MAX_IMAGES = 4;
/** 判定单张图被丢弃的原因；可接收返回空串。 */
function visionDropReason(x, idx) {
    if (idx >= MAX_IMAGES)
        return 'limit';
    const len = String(x?.data ?? '').length;
    if (len <= 100)
        return 'invalid';
    if (len > MAX_B64)
        return 'too-large';
    return '';
}
/** 逐张分类并留下丢弃明细（原始下标 + 原因），避免超限图被静默滤掉。 */
function prepareVisionImages(raw) {
    const dropped = [];
    const images = [];
    for (let idx = 0; idx < raw.length; idx += 1) {
        const x = raw[idx];
        const reason = visionDropReason(x, idx);
        if (reason) {
            dropped.push({ index: idx, reason });
            continue;
        }
        images.push({
            data: String(x?.data ?? ''),
            mediaType: String(x?.mediaType || 'image/jpeg'),
            label: String(x?.label ?? '').slice(0, 40),
        });
    }
    return { images, dropped };
}
/** 拼装看图请求内容：可选原始编号标注插在对应图片前。 */
function buildVisionContent(prompt, images) {
    const content = [{ type: 'text', text: prompt || '这些是视频截图，只写画面上能看到的东西。' }];
    for (const img of images) {
        if (img.label)
            content.push({ type: 'text', text: img.label });
        content.push({ type: 'image', data: img.data, mediaType: img.mediaType, name: 'video-frame' });
    }
    return content;
}
/**
 * 让模型看一眼**外部图片**（扩展抽的视频帧），换一段文字回来。
 *
 * 为什么放在宿主：DSH 的图片要先经附件服务登记（`attachments.admitPromptContent`），
 * 模型适配层只认登记过的附件块。扩展进程里既没有 `llm` 也没有 `attachments`，
 * 自己拼 requests 一定失败——所以这件事只能由宿主代做。
 *
 * 边界（刻意窄）：
 *   · 只收 base64 图片 + 一段提示词，回一段文本；
 *   · 不挂工具、不开会话、不写任何文件；
 *   · 上限 4 张、单张 base64 ≤ 400 KB（宿主 body 上限 1 MB）；
 *   · 当前模型不支持图片就**明确拒绝**，不烧一次注定被忽略的请求。
 *
 * @param {{
 *   getCtx?: () => any,
 *   cfgOf?: () => object,
 *   modelCatalog?: {canSee?: Function} | null,
 *   log?: Function,
 * }} [o]
 */
export function createLlmVision({ getCtx = () => null, cfgOf = () => ({}), modelCatalog = null, log = () => { }, onUsage = null, } = {}) {
    /**
     * 调用方可能传进来一个 `{ info, warn }` 的 logger 对象（宿主那边就是这种），
     * 也可能什么都不传。**这行日志只在看图成功之后才打**，一旦它抛
     * `log is not a function`，刚看懂的那张图就会被记成失败——所以不能
     * 信任调用方传对了类型，这里自己兜一层。
     */
    const say = typeof log === 'function' ? log : () => { };
    return async function vision(body = {}) {
        const prompt = String(body?.prompt ?? '').slice(0, 2000).trim();
        const raw = Array.isArray(body?.images) ? body.images : [];
        const { images, dropped } = prepareVisionImages(raw);
        if (!images.length) {
            return {
                ok: false,
                message: `没有可用的图片（要么是空的，要么单张超过 ${Math.round(MAX_B64 / 1000)} KB）`,
                receivedCount: raw.length,
                usedCount: 0,
                dropped,
            };
        }
        const ctx = getCtx?.();
        const llm = ctx?.get?.('llm');
        if (!llm || typeof llm.stream !== 'function') {
            return { ok: false, message: '宿主没有暴露 llm（DSH 版本太旧或模型服务没就绪）' };
        }
        const att = ctx?.get?.('attachments');
        if (!att || typeof att.admitPromptContent !== 'function') {
            return { ok: false, message: '宿主没有附件服务，看不了图' };
        }
        const cfg = cfgOf() ?? {};
        /**
         * 调用方可以指定模型（`body.sel`）：图库整理用的是一个单独的「起名模型」，
         * 它可能有视觉能力而聊天模型没有。不指定就还是走那套按聊天 / 按类型的顺序。
         *
         * 扩展也能传这个字段，但那不算越权——效果等同于它自己调 `llm.stream`
         * 选这个模型，而模型清单本来就是用户自己配的。
         */
        const forced = body?.sel && typeof body.sel === 'object'
            ? { provider: String(body.sel.provider || '').trim(), model: String(body.sel.model || '').trim() }
            : null;
        const sel = forced?.provider && forced?.model
            ? forced
            : pickModelFor({
                byChat: cfg?.model?.byChat,
                byKind: cfg?.model?.byKind,
                defaultSel: cfg?.model?.default,
                chatId: '',
                kind: '',
                globalSel: (() => {
                    try {
                        return ctx?.get?.('agentDefaultModel')?.currentSelection?.() || null;
                    }
                    catch {
                        return null;
                    }
                })(),
            });
        if (!sel)
            return { ok: false, message: '还没有可用的模型（去「模型」页选一个）' };
        /** 模型看不了图就直说：让它回一句「我看不到图片」毫无价值 */
        if (modelCatalog && typeof modelCatalog.canSee === 'function') {
            try {
                const can = await modelCatalog.canSee(sel.provider, sel.model);
                if (can === false) {
                    return { ok: false, message: `当前模型（${sel.model}）不支持图片输入，换一个能看图的模型` };
                }
            }
            catch { /* 能力查不到就不拦，交给上游报错 */ }
        }
        let content = buildVisionContent(prompt, images);
        try {
            content = await att.admitPromptContent(content);
        }
        catch (e) {
            return { ok: false, message: `图片登记失败：${e?.message ?? e}` };
        }
        const started = Date.now();
        let text = '';
        let billed = null;
        try {
            const stream = llm.stream({
                provider: sel.provider,
                model: sel.model,
                system: '你只描述画面上确实能看到的东西，不猜剧情、不编造、不发感想。',
                messages: [{
                        role: 'user',
                        id: randomUUID(),
                        content,
                        source: { kind: 'plugin', plugin: 'dsh-roost' },
                    }],
                /**
                 * 上限放到 2500：推理型模型会先把预算花在思考上，1000 出头很容易
                 * 「思考完正文是空的」。图库整理那条链在空正文时会用 1200 重试一次，
                 * 这里不能让 clamp 把它压回去。默认仍是 600。
                 */
                maxTokens: Math.max(200, Math.min(2500, Number(body?.maxTokens) || 600)),
                temperature: 0.3,
                /**
                 * 后台调用没有会话，得自带一个：opencode 那条路由要求请求头，不带就 400。
                 * `extId` **只能由宿主从令牌注入**（见 host.js 的 llm.vision hook），
                 * 不许扩展自报——否则能冒用别的扩展的会话 id 造成串扰。
                 */
                sessionId: `ext-vision-${String(body?.extId || 'unknown').slice(0, 32)}`,
            });
            for await (const chunk of stream) {
                if (!chunk)
                    continue;
                const metered = usageFromStreamChunk(chunk);
                if (metered)
                    billed = metered;
                if (chunk.type === 'text-delta')
                    text += String(chunk.text ?? '');
                if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
                    const f = chunk.reason.failure || {};
                    return { ok: false, message: `模型报错：${f.message || f.code || '未知'}` };
                }
            }
        }
        catch (e) {
            return { ok: false, message: `看画面失败：${e?.message ?? e}` };
        }
        finally {
            /**
             * 088-2a：直调流有服务商回报的用量才回调宿主记 `recordOnce`；
             * 回调失败只吞掉（不能因为记账把刚看懂的图判成失败）。
             */
            if (billed && typeof onUsage === 'function') {
                try {
                    onUsage({ extId: String(body?.extId || ''), model: sel.model, usage: billed });
                }
                catch (e) {
                    say(`看图用量归集失败：${e?.message ?? e}`);
                }
            }
        }
        const out = text.trim();
        say(`扩展 ${String(body?.extId ?? '?')} 看图：${images.length} 张，${out.length} 字，${Date.now() - started}ms`);
        if (!out) {
            return {
                ok: false, message: '模型看了但一个字都没写（可能输出预算被思考吃掉）',
                receivedCount: raw.length, usedCount: images.length, dropped,
            };
        }
        return {
            ok: true, text: out, model: sel.model, ms: Date.now() - started,
            receivedCount: raw.length, usedCount: images.length, dropped,
        };
    };
}
/**
 * 纯文本单轮生成（D6）：让模型「说一句话」，无图、无工具、不走附件服务。
 *
 * 为什么放在宿主：扩展进程里没有 `llm`，只能由宿主代调；边界刻意窄：
 *   · 单轮（一条 user 消息），不挂工具、不开会话、不写文件；
 *   · prompt ≤2000 字、system ≤1000 字、输出预算夹 16..400、temperature 夹 0..1；
 *   · 模型选择与 `createLlmVision` 同一条链（`sel` 覆盖 → `pickModelFor`）；
 *   · 用量归集与 vision 同口径：直调流有 usage 回报才回调 `onUsage`（宿主
 *     `recordOnce({ source:'ext-llm' })`），无回报不估算；`extId` 只能由宿主
 *     从令牌注入（见 host.ts 的 `llm.text` hook），不许扩展自报。
 *
 * @param {{
 *   getCtx?: () => any,
 *   cfgOf?: () => object,
 *   modelCatalog?: {canSee?: Function} | null,
 *   log?: Function,
 *   onUsage?: Function | null,
 * }} [o]
 */
export function createLlmText({ getCtx = () => null, cfgOf = () => ({}), modelCatalog = null, log = () => { }, onUsage = null, } = {}) {
    /** 与 vision 同口径：调用方可能传 logger 对象或什么都不传，不信任其类型 */
    const say = typeof log === 'function' ? log : () => { };
    const DEFAULT_SYSTEM = '你只输出要说的那一句话本身，简短自然，不复述要求，不用 Markdown。';
    return async function text(body = {}) {
        const prompt = String(body?.prompt ?? '').trim().slice(0, 2000);
        if (!prompt)
            return { ok: false, message: '缺 prompt' };
        const system = String(body?.system ?? '').trim().slice(0, 1000) || DEFAULT_SYSTEM;
        const rawMax = body?.maxTokens;
        const maxNum = rawMax === undefined || rawMax === null || rawMax === '' ? NaN : Number(rawMax);
        const maxTokens = Number.isFinite(maxNum) ? Math.max(16, Math.min(400, maxNum)) : 120;
        const rawTemp = body?.temperature;
        const tempNum = rawTemp === undefined || rawTemp === null || rawTemp === '' ? NaN : Number(rawTemp);
        const temperature = Number.isFinite(tempNum) ? Math.max(0, Math.min(1, tempNum)) : 0.7;
        const ctx = getCtx?.();
        const llm = ctx?.get?.('llm');
        if (!llm || typeof llm.stream !== 'function') {
            return { ok: false, message: '宿主没有暴露 llm（DSH 版本太旧或模型服务没就绪）' };
        }
        const cfg = cfgOf() ?? {};
        /** `sel` 覆盖判据与 vision 的 `forced` 一致：provider 与 model 都非空才生效 */
        const forced = body?.sel && typeof body.sel === 'object'
            ? { provider: String(body.sel.provider || '').trim(), model: String(body.sel.model || '').trim() }
            : null;
        const sel = forced?.provider && forced?.model
            ? forced
            : pickModelFor({
                byChat: cfg?.model?.byChat,
                byKind: cfg?.model?.byKind,
                defaultSel: cfg?.model?.default,
                chatId: '',
                kind: '',
                globalSel: (() => {
                    try {
                        return ctx?.get?.('agentDefaultModel')?.currentSelection?.() || null;
                    }
                    catch {
                        return null;
                    }
                })(),
            });
        if (!sel)
            return { ok: false, message: '还没有可用的模型（去「模型」页选一个）' };
        const started = Date.now();
        let textOut = '';
        let billed = null;
        try {
            const stream = llm.stream({
                provider: sel.provider,
                model: sel.model,
                system,
                messages: [{
                        role: 'user',
                        id: randomUUID(),
                        content: [{ type: 'text', text: prompt }],
                        source: { kind: 'plugin', plugin: 'dsh-roost' },
                    }],
                maxTokens,
                temperature,
                /**
                 * 后台调用没有会话，得自带一个：opencode 那条路由要求请求头，不带就 400。
                 * `extId` **只能由宿主从令牌注入**（见 host.ts 的 llm.text hook），
                 * 不许扩展自报——否则能冒用别的扩展的会话 id 造成串扰。
                 */
                sessionId: `ext-text-${String(body?.extId || 'unknown').slice(0, 32)}`,
            });
            for await (const chunk of stream) {
                if (!chunk)
                    continue;
                const metered = usageFromStreamChunk(chunk);
                if (metered)
                    billed = metered;
                if (chunk.type === 'text-delta')
                    textOut += String(chunk.text ?? '');
                if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
                    const f = chunk.reason.failure || {};
                    return { ok: false, message: `模型报错：${f.message || f.code || '未知'}` };
                }
            }
        }
        catch (e) {
            return { ok: false, message: `生成失败：${e?.message ?? e}` };
        }
        finally {
            /** 与 vision 同口径：直调流有服务商回报的用量才回调宿主记 `recordOnce`；回调失败只吞掉 */
            if (billed && typeof onUsage === 'function') {
                try {
                    onUsage({ extId: String(body?.extId || ''), model: sel.model, usage: billed });
                }
                catch (e) {
                    say(`文本生成用量归集失败：${e?.message ?? e}`);
                }
            }
        }
        const out = textOut.trim();
        say(`扩展 ${String(body?.extId ?? '?')} 文本生成：${out.length} 字，${Date.now() - started}ms`);
        if (!out)
            return { ok: false, message: '模型没有输出' };
        return { ok: true, text: out, model: sel.model, ms: Date.now() - started };
    };
}
