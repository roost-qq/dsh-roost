/**
 * U55 插件过滤器生成 UX：纯逻辑（依赖注入，不打真网 / 不调真模型）。
 *
 * 职责：
 *   · listPlugins()  列可选插件（筛掉 ext:* 与 __core），带 filter 状态；
 *                    首次调用先做能力探测（/api/plugins 行内是否有 filter 字段）
 *   · generate()     调模型 → 原文交框架 check → 返回候选（**绝不保存**）
 *   · check()        表达式诊断 / dry-run 样例（samples ≤50）
 *   · save()         PUT /api/plugins/:id/filter
 *   · clear()        DELETE /api/plugins/:id/filter
 *
 * 错误映射：框架 400 透传 error/message/pos；404/405/501 → 426
 * framework_too_old；连接失败 → 502 framework_unreachable；模型超时/失败 →
 * model_timeout / model_failed，均不落盘。
 */
import { PLUGIN_FILTER_SYSTEM, buildPluginFilterUserPrompt } from './plugin-filter-prompt.js';
export const PLUGIN_FILTER_UPGRADE_MESSAGE = '框架版本过低（需 ≥ 1.2.6-beta.2），请先升级框架，或到框架面板手动配置';
export const PLUGIN_FILTER_MAX_SAMPLES = 50;
export const PLUGIN_FILTER_MODEL_TIMEOUT_MS = 15000;
const SAFE_PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** 与框架 `isSafeId` 同口径：字母数字开头、≤64、无 `..` / 路径分隔符 */
export function isSafePluginId(raw) {
    const s = String(raw ?? '');
    return s.length > 0 && s.length <= 64 && SAFE_PLUGIN_ID.test(s) && !s.includes('..');
}
function upgradeResult(extra = {}) {
    return {
        ok: false,
        status: 426,
        error: 'framework_too_old',
        message: PLUGIN_FILTER_UPGRADE_MESSAGE,
        ...extra,
    };
}
/** 框架调用异常 → 统一错误结果（含 status，供路由直接映射 HTTP 码） */
function mapFrameworkError(err) {
    const status = Number(err?.status) || 0;
    const body = err?.body && typeof err.body === 'object' && !Array.isArray(err.body) ? err.body : {};
    /** 只取框架响应体里的 message；不把底层异常文本原样回显（可能带 URL/key） */
    const message = String(body.message || '').trim();
    if (status === 400) {
        return {
            ok: false,
            status: 400,
            error: String(body.error || 'bad_request'),
            message: message || '框架拒绝了请求（400）',
            ...(typeof body.pos === 'number' ? { pos: body.pos } : {}),
        };
    }
    if (status === 404 || status === 405 || status === 501) {
        return upgradeResult();
    }
    if (!status) {
        return {
            ok: false,
            status: 502,
            error: 'framework_unreachable',
            message: '连不上框架（Roost 没在跑？先启动框架再试）',
        };
    }
    return {
        ok: false,
        status,
        error: String(body.error || 'framework_error'),
        message: message || `框架请求失败（HTTP ${status}）`,
        ...(typeof body.pos === 'number' ? { pos: body.pos } : {}),
    };
}
/** 模型输出是否夹带了围栏 / if 包装 / 多行解释（任务书要求只回错误、不保存） */
function looksWrappedOrProse(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        return true;
    if (s.includes('```'))
        return true;
    if (/^(?:if|return)\b/.test(s))
        return true;
    if (/\r?\n/.test(s))
        return true;
    if (/^(?:好的|表达式|答案|结果|如下|Here|The expression|Output|Sure)[\s,，:：]/i.test(s))
        return true;
    if (s.includes('：'))
        return true;
    return false;
}
function normalizeFilterStatus(f) {
    if (!f || typeof f !== 'object' || Array.isArray(f))
        return { enabled: false, valid: true };
    const out = {
        enabled: f.enabled === true,
        valid: f.valid !== false,
    };
    if (typeof f.expression === 'string')
        out.expression = f.expression;
    if (typeof f.prompt === 'string')
        out.prompt = f.prompt;
    if (typeof f.error === 'string')
        out.error = f.error;
    return out;
}
export function createPluginFilterUx({ callFramework, callModel, log = null } = {}) {
    if (typeof callFramework !== 'function')
        throw new TypeError('createPluginFilterUx 缺 callFramework');
    if (typeof callModel !== 'function')
        throw new TypeError('createPluginFilterUx 缺 callModel');
    /** 能力探测缓存：unknown / supported / unsupported */
    let capability = 'unknown';
    const markUnsupported = () => { capability = 'unsupported'; };
    const noteError = (pluginId, code) => {
        try {
            log?.warn?.(`[plugin-filter] ${code}${pluginId ? `（plugin=${pluginId}）` : ''}`);
        }
        catch { }
    };
    async function listPlugins() {
        if (capability === 'unsupported')
            return upgradeResult({ supported: false, plugins: [] });
        let rows;
        try {
            rows = await callFramework('/api/plugins');
        }
        catch (e) {
            const mapped = mapFrameworkError(e);
            if (mapped.error === 'framework_too_old') {
                markUnsupported();
                return { ...mapped, supported: false, plugins: [] };
            }
            noteError('', mapped.error);
            return { ...mapped, plugins: [] };
        }
        if (!Array.isArray(rows)) {
            if (rows && typeof rows === 'object' && rows.ok === false) {
                const mapped = mapFrameworkError({ status: Number(rows.status) || 400, body: rows, message: rows.message });
                if (mapped.error === 'framework_too_old')
                    markUnsupported();
                return { ...mapped, plugins: [] };
            }
            return { ok: false, status: 502, error: 'framework_bad_response', message: '框架 /api/plugins 返回的不是数组', plugins: [] };
        }
        if (rows.length > 0) {
            const hasFilter = rows.some((r) => r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'filter'));
            if (!hasFilter) {
                markUnsupported();
                return upgradeResult({ supported: false, plugins: [] });
            }
            capability = 'supported';
        }
        const plugins = [];
        for (const row of rows) {
            if (!row || typeof row !== 'object')
                continue;
            const id = String(row.id ?? '').trim();
            if (!id || id === '__core' || id.startsWith('ext:'))
                continue;
            plugins.push({
                id,
                name: String(row.name || id),
                version: String(row.version ?? ''),
                enabled: row.enabled !== false,
                filter: normalizeFilterStatus(row.filter),
            });
        }
        return { ok: true, supported: true, plugins };
    }
    /** 首次调用先探能力；旧框架直接 426，不静默降级 */
    async function ensureSupported() {
        if (capability === 'unsupported')
            return upgradeResult();
        if (capability === 'supported')
            return null;
        const r = await listPlugins();
        if (!r.ok) {
            if (r.error === 'framework_too_old')
                return upgradeResult();
            return r;
        }
        return null;
    }
    async function generate({ pluginId, description } = {}) {
        if (!isSafePluginId(pluginId)) {
            return { ok: false, status: 400, error: 'bad_request', message: 'pluginId 不合法' };
        }
        const desc = String(description ?? '').trim();
        if (!desc) {
            return { ok: false, status: 400, error: 'bad_request', message: 'description 不能为空' };
        }
        const pre = await ensureSupported();
        if (pre)
            return pre;
        let rawOut;
        try {
            rawOut = await callModel({
                system: PLUGIN_FILTER_SYSTEM,
                user: buildPluginFilterUserPrompt(desc),
                timeoutMs: PLUGIN_FILTER_MODEL_TIMEOUT_MS,
            });
        }
        catch (e) {
            const kind = String(e?.kind || e?.code || '');
            if (kind === 'timeout' || /timeout|超时/i.test(String(e?.message || '')) || e?.name === 'TimeoutError') {
                noteError(pluginId, 'model_timeout');
                return { ok: false, status: 504, error: 'model_timeout', message: '模型生成超时（15 秒），未保存；请缩短描述后重试' };
            }
            noteError(pluginId, 'model_failed');
            return { ok: false, status: 502, error: 'model_failed', message: '模型生成失败，未保存；请稍后重试' };
        }
        const raw = String(rawOut ?? '').trim();
        if (!raw) {
            noteError(pluginId, 'model_failed');
            return { ok: false, status: 502, error: 'model_failed', message: '模型没有输出表达式，未保存；请换个说法再试' };
        }
        let checked;
        try {
            checked = await callFramework('/api/plugin-filters/check', {
                method: 'POST',
                body: JSON.stringify({ expression: raw }),
            });
        }
        catch (e) {
            const mapped = mapFrameworkError(e);
            if (mapped.error === 'framework_too_old')
                markUnsupported();
            noteError(pluginId, mapped.error);
            return { ...mapped, raw };
        }
        if (!checked || typeof checked !== 'object') {
            return { ok: false, status: 502, error: 'framework_bad_response', message: '框架校验接口返回异常，未保存', raw };
        }
        if (checked.ok === false) {
            return {
                ok: false,
                status: 400,
                valid: false,
                raw,
                error: String(checked.error || 'bad_request'),
                message: String(checked.message || '框架拒绝了校验请求'),
                ...(typeof checked.pos === 'number' ? { pos: checked.pos } : {}),
            };
        }
        if (checked.valid !== true) {
            return {
                ok: false,
                status: 400,
                valid: false,
                raw,
                normalized: '',
                description: '',
                error: String(checked.error || 'syntax_error'),
                message: String(checked.message || '表达式不合法'),
                ...(typeof checked.pos === 'number' ? { pos: checked.pos } : {}),
            };
        }
        if (looksWrappedOrProse(raw)) {
            return {
                ok: false,
                status: 400,
                valid: false,
                raw,
                normalized: String(checked.normalized ?? ''),
                description: '',
                error: 'invalid_output',
                message: '模型输出不是一条纯表达式（含代码围栏/if 包装/多行解释），未保存；请重新生成',
            };
        }
        return {
            ok: true,
            status: 200,
            valid: true,
            raw,
            normalized: String(checked.normalized ?? raw),
            description: String(checked.description || ''),
            error: '',
        };
    }
    async function check({ expression, samples } = {}) {
        if (typeof expression !== 'string') {
            return { ok: false, status: 400, error: 'bad_request', message: 'expression 必须是字符串' };
        }
        if (samples !== undefined) {
            if (!Array.isArray(samples)) {
                return { ok: false, status: 400, error: 'bad_request', message: 'samples 必须是数组' };
            }
            if (samples.length > PLUGIN_FILTER_MAX_SAMPLES) {
                return { ok: false, status: 400, error: 'bad_request', message: `samples 最多 ${PLUGIN_FILTER_MAX_SAMPLES} 条` };
            }
        }
        const pre = await ensureSupported();
        if (pre)
            return pre;
        const payload = { expression };
        if (samples !== undefined)
            payload.samples = samples;
        let resp;
        try {
            resp = await callFramework('/api/plugin-filters/check', {
                method: 'POST',
                body: JSON.stringify(payload),
            });
        }
        catch (e) {
            const mapped = mapFrameworkError(e);
            if (mapped.error === 'framework_too_old')
                markUnsupported();
            noteError('', mapped.error);
            return mapped;
        }
        if (!resp || typeof resp !== 'object') {
            return { ok: false, status: 502, error: 'framework_bad_response', message: '框架校验接口返回异常' };
        }
        if (resp.ok === false) {
            return {
                ok: false,
                status: 400,
                error: String(resp.error || 'bad_request'),
                message: String(resp.message || '框架拒绝了校验请求'),
                ...(typeof resp.pos === 'number' ? { pos: resp.pos } : {}),
            };
        }
        const out = {
            ok: true,
            status: 200,
            valid: resp.valid !== false,
            normalized: typeof resp.normalized === 'string' ? resp.normalized : '',
            description: typeof resp.description === 'string' ? resp.description : '',
        };
        if (resp.valid === false)
            out.error = String(resp.error || 'syntax_error');
        else if (resp.error)
            out.error = String(resp.error);
        if (resp.message)
            out.message = String(resp.message);
        if (typeof resp.pos === 'number')
            out.pos = resp.pos;
        if (Array.isArray(resp.results)) {
            out.results = resp.results.map((x) => ({ index: Number(x?.index) || 0, pass: x?.pass === true }));
        }
        return out;
    }
    async function save({ pluginId, prompt, expression } = {}) {
        if (!isSafePluginId(pluginId)) {
            return { ok: false, status: 400, error: 'bad_request', message: 'pluginId 不合法' };
        }
        if (typeof expression !== 'string') {
            return { ok: false, status: 400, error: 'bad_request', message: 'expression 必须是字符串' };
        }
        if (prompt !== undefined && typeof prompt !== 'string') {
            return { ok: false, status: 400, error: 'bad_request', message: 'prompt 必须是字符串' };
        }
        const pre = await ensureSupported();
        if (pre)
            return pre;
        const payload = { prompt: String(prompt ?? ''), expression };
        let resp;
        try {
            resp = await callFramework(`/api/plugins/${encodeURIComponent(pluginId)}/filter`, {
                method: 'PUT',
                body: JSON.stringify(payload),
            });
        }
        catch (e) {
            const mapped = mapFrameworkError(e);
            if (mapped.error === 'framework_too_old')
                markUnsupported();
            noteError(pluginId, mapped.error);
            return mapped;
        }
        if (!resp || typeof resp !== 'object') {
            return { ok: false, status: 502, error: 'framework_bad_response', message: '框架保存接口返回异常' };
        }
        if (resp.ok === false) {
            return {
                ok: false,
                status: 400,
                error: String(resp.error || 'bad_request'),
                message: String(resp.message || '框架拒绝了保存请求'),
                ...(typeof resp.pos === 'number' ? { pos: resp.pos } : {}),
            };
        }
        const filter = resp.filter && typeof resp.filter === 'object' && !Array.isArray(resp.filter)
            ? resp.filter
            : { prompt: payload.prompt, expression, valid: true };
        return { ok: true, status: 200, removed: resp.removed === true, filter };
    }
    async function clear(pluginId) {
        if (!isSafePluginId(pluginId)) {
            return { ok: false, status: 400, error: 'bad_request', message: 'pluginId 不合法' };
        }
        const pre = await ensureSupported();
        if (pre)
            return pre;
        let resp;
        try {
            resp = await callFramework(`/api/plugins/${encodeURIComponent(pluginId)}/filter`, { method: 'DELETE' });
        }
        catch (e) {
            const mapped = mapFrameworkError(e);
            if (mapped.error === 'framework_too_old')
                markUnsupported();
            noteError(pluginId, mapped.error);
            return mapped;
        }
        if (!resp || typeof resp !== 'object') {
            return { ok: false, status: 502, error: 'framework_bad_response', message: '框架清空接口返回异常' };
        }
        if (resp.ok === false) {
            return {
                ok: false,
                status: 400,
                error: String(resp.error || 'bad_request'),
                message: String(resp.message || '框架拒绝了清空请求'),
            };
        }
        return { ok: true, status: 200, removed: resp.removed === true };
    }
    return { listPlugins, generate, check, save, clear };
}
