/**
 * 导入/迁移前的文本 PII 打码（U42）。
 *
 * 只做**纯逻辑**：零 IO、零配置依赖、不改键名、不改非字符串。
 * 与 `redact.ts` 分开：那边是「密钥必须不可逆破坏」（日志/审计/出站共用），
 * 这里是「PII 保留可读首尾、等长打码」，目标相反、作用面也不同。
 *
 * 规则顺序固定：邮箱 → 身份证 → 手机号 → 银行卡 → QQ 号。
 * 产物全部含 `*`，不会再满足任何一条规则的正则，因此幂等：
 * `maskPiiText(maskPiiText(x)) === maskPiiText(x)`。
 */
/** 固定顺序，供文档与测试核对（与 `maskPiiTextCount` 的执行顺序一致） */
export const PII_MASK_ORDER = ['email', 'idcard', 'phone', 'bankcard', 'qq'];
/** 邮箱：保留本地部首字符 + `***` + 原域名（唯一不等长类） */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** 18 位身份证：形态匹配后还要过校验位（见 `validIdCard`） */
const IDCARD_RE = /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g;
/** 手机号：11 位，前后不能紧贴数字（避免从长数字/时间戳里截） */
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
/** 银行卡：16/19 位纯数字，过 Luhn 校验才算 */
const BANKCARD_RE = /(?<!\d)\d{16,19}(?!\d)/g;
/**
 * QQ 号：**必须有显式标签**才打码。
 * 不含「群号」，也不匹配裸数字/@号——宁可漏判，不误伤群号、时间戳、订单号。
 */
const QQ_RE = /((?:QQ|Qq|qq|qQ|扣扣|企鹅号)\s*(?:号码|号)?\s*[:：=]?\s*)([1-9]\d{4,10})(?!\d)/g;
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = '10X98765432';
/** ISO 7064 MOD 11-2 校验位 */
function validIdCard(s) {
    if (s.length !== 18)
        return false;
    let sum = 0;
    for (let i = 0; i < 17; i += 1)
        sum += Number(s[i]) * ID_WEIGHTS[i];
    return s[17].toUpperCase() === ID_CHECK[sum % 11];
}
/** Luhn 校验（16/19 位银行卡） */
function luhnOk(s) {
    let sum = 0;
    let double = false;
    for (let i = s.length - 1; i >= 0; i -= 1) {
        let n = Number(s[i]);
        if (double) {
            n *= 2;
            if (n > 9)
                n -= 9;
        }
        sum += n;
        double = !double;
    }
    return sum % 10 === 0;
}
/**
 * 文本 PII 打码（§4 契约：返回字符串）。
 * 非字符串 / 空串原样返回；幂等；不跨空白拼数字。
 */
export function maskPiiText(text) {
    return maskPiiTextCount(text).text;
}
/**
 * 同 `maskPiiText`，额外返回本次命中的 PII 处数（按替换次数累计）。
 * 入口侧需要计数时用它，避免再扫一遍或破坏 `maskPiiText` 的字符串契约。
 */
export function maskPiiTextCount(text) {
    if (typeof text !== 'string' || !text)
        return { text, count: 0 };
    let s = text;
    let count = 0;
    // 1) 邮箱：本地部首字符 + *** + @域名
    s = s.replace(EMAIL_RE, (m) => {
        count += 1;
        return `${m[0]}***${m.slice(m.indexOf('@'))}`;
    });
    // 2) 身份证：前 6 + 10 个 * + 后 2（含校验位）
    s = s.replace(IDCARD_RE, (m) => {
        if (!validIdCard(m))
            return m;
        count += 1;
        return `${m.slice(0, 6)}${'*'.repeat(10)}${m.slice(-2)}`;
    });
    // 3) 手机号：前 3 + **** + 后 4
    s = s.replace(PHONE_RE, (m) => {
        count += 1;
        return `${m.slice(0, 3)}****${m.slice(-4)}`;
    });
    // 4) 银行卡：前部全 * + 后 4（等长）
    s = s.replace(BANKCARD_RE, (m) => {
        if (!luhnOk(m))
            return m;
        count += 1;
        return `${'*'.repeat(m.length - 4)}${m.slice(-4)}`;
    });
    // 5) QQ 号：保留标签前缀；号码前 2 + *×(位数-4) + 后 2
    s = s.replace(QQ_RE, (_m, prefix, num) => {
        count += 1;
        return `${prefix}${num.slice(0, 2)}${'*'.repeat(num.length - 4)}${num.slice(-2)}`;
    });
    return { text: s, count };
}
/**
 * 默认跳过键：结构标识 / 时间数值 / 枚举元数据不打码（只改值、不改键名）。
 * 至少含 `chatId/about/at/id`；其余按子方案 §5 口径一次列全。
 */
const DEFAULT_SKIP_KEYS = /^(?:chatId|id|about|senderId|sender|openid|uin|groupUin|peer|peerId|byChat|bySender|chats|personas|authz|at|until|occurredAt|validFrom|validUntil|reviewedAt|lastHit|w|pin|importance|hitDays|reviewCount|evidence|scope|tier|status|kind|tags|links|src|expiredBy|supersededBy)$/;
/**
 * 递归打码对象/数组里的字符串值（返回新值，不改原对象）。
 * - 键名永不改；命中 `skipKeys` 的键整段原样保留（不递归）；
 * - 非字符串（数字/布尔/null/undefined/Buffer/Date 等）原样返回。
 */
export function maskPiiDeep(value, opts = {}) {
    const skip = opts?.skipKeys instanceof RegExp ? opts.skipKeys : DEFAULT_SKIP_KEYS;
    const maxDepth = Number.isFinite(Number(opts?.depth)) ? Number(opts.depth) : 8;
    const walk = (v, d) => {
        if (typeof v === 'string')
            return maskPiiText(v);
        if (d > maxDepth)
            return v;
        if (Array.isArray(v))
            return v.map((x) => walk(x, d + 1));
        if (v && typeof v === 'object') {
            if (typeof Buffer !== 'undefined' && (Buffer.isBuffer(v) || v instanceof Uint8Array))
                return v;
            if (v instanceof Date)
                return v;
            const out = {};
            for (const [k, val] of Object.entries(v)) {
                out[k] = skip.test(k) ? val : walk(val, d + 1);
            }
            return out;
        }
        return v;
    };
    return walk(value, 0);
}
