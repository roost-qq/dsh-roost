/**
 * 开关口径的唯一出处。
 *
 * 为什么单独一个模块：同一个布尔值在**三条链路**上被判定——面板（`features.js`）、
 * 调度器（`speakup.js`）、nudge 闸（`host.js`）。以前各写各的：
 *   · 面板认字符串 `'false'`（`isOff`）；
 *   · 调度器写的是 `!cfg.enabled`，字符串 `'false'` 是真值 → 判成**开**；
 *   · nudge 写的是 `=== true`，同一个字符串 → 判成**关**。
 * 手改过一次 `config.json` 的用户，看到的就是「面板显示关着，她还在主动发消息」。
 *
 * 现在只在这里定义一次：要改口径就改这一处，别再在调用点写 `=== false` / `=== true`。
 */

/** 关的判据：`false` 与字符串 `'false'`（大小写、空白容忍）都算关。 */
export const isOff = (v) => v === false || (typeof v === 'string' && v.trim().toLowerCase() === 'false');

/**
 * 开的判据，**不是 `isOff` 取反**。
 *
 * `undefined`（老配置没写过这个键）必须算关：`dryRun` 这类默认 `false` 的项，
 * 取反会把 undefined 变成「开」，面板显示开着、实际在真发。
 * 所以只有「默认值本来就是 false」的项才用它。
 *
 * 注意它对**认不出的真值**是 fail-open 的（`1`、`'yes'` 都算开）。默认开、
 * 判错只导致「多做一件本来就要做的事」时用它（如 `dryRun`）；默认关、
 * 判错会真的发出去时用 `isExplicitOn`。
 */
export const isOn = (v) => (v === undefined ? false : !isOff(v));

/**
 * 显式「开」：只认 `true` 与字符串 `'true'`。
 *
 * 给**默认关、开了就有外部后果**的项用（频道发帖、允许工具调用）。这类开关
 * fail-open 的代价是「用户没明确打开，帖子却发出去了」，所以 `1` / `'yes'`
 * 一律当关——要开就写清楚。
 */
export const isExplicitOn = (v) => v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
