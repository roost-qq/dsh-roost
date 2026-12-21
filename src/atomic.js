/**
 * 原子写：**随机 tmp 名 + rename**。
 *
 * ## 为什么要统一
 *
 * 全仓原来有二十多份手写的「`.tmp` + `rename`」，写法各不相同，其中大半用的是
 * **固定 tmp 名**（`${file}.tmp`）。固定名只防「断电留半个文件」，**不防两个
 * 写者互盖**——两个写者同时 `writeFileSync` 同一个 tmp，后一个把前一个的内容
 * 顶掉，先完成的那次 `rename` 就把别人的半成品扶正了。`sessions.js` /
 * `delivery.js` / `pending-opening.js` 的注释里已经点过这件事，但只在三处修了。
 *
 * 这里统一成一份：随机 tmp 名 + 失败清 tmp + 可选 mode。
 *
 * ## 不是「写数据库」
 *
 * `rename` 在同一个文件系统上是原子的，所以**读到的永远是完整的旧版或完整的
 * 新版**。但没有 fsync，断电时「rename 已生效、内容还在页缓存」仍可能丢——
 * 那是另一层问题（代价是每次写都要等磁盘）。
 *
 * **这条取舍不适用于用户数据**（2026-11-28 修正）：`memory.json` / `profiles.json` /
 * 日记库这些是**用户亲手攒出来的、丢了不能重建**的内容。对它们，"原子 rename
 * 就够了"这句话只解决了"写半截"，没有解决"两个写者互相覆盖"——后者见
 * `memory.js` 的 `cacheInSync()` / `mergeWithDisk()`（写前比版本、必要则三方合并）。
 */
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
/** 临时文件名带进程号 + 随机段：同进程并发、多进程共用目录都不会撞 */
export function tmpNameOf(file) {
    return join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
}
/** Windows 瞬时占用重试的错误码：杀毒 / 索引 / 同步盘短时占用文件时会抛这几类 */
const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
/** 同步睡眠（不阻塞事件循环以外的依赖，不引入库）；失败（无 SharedArrayBuffer 等）直接忽略 */
function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
    catch { }
}
/**
 * 重试单次文件操作（`renameSync` / `unlinkSync` 等），只对 Windows 上的
 * 瞬时占用错误（`EBUSY` / `EPERM` / `EACCES`）退避重试。
 *
 * 延迟序列 `5 → 10 → 20 → 40 → 80 ms`（失败后等 5ms，依次翻倍；再失败即
 * 原样抛出最后一次错误，共 6 次尝试）。**只包单次文件操作，绝不重放业务
 * 逻辑**——否则一次重试可能把已成功的副作用做第二遍。
 *
 * @param {() => T} operation 待重试的单次文件操作
 * @param {{ platform?: string, sleep?: (ms: number) => void }} [opts] 测试可注入平台与睡眠
 */
export function retryFileBusy(operation, opts = {}) {
    const platform = opts.platform ?? process.platform;
    const sleep = opts.sleep ?? sleepSync;
    for (let delay = 5;; delay *= 2) {
        try {
            return operation();
        }
        catch (error) {
            if (platform !== 'win32' || delay > 80 || !BUSY_CODES.has(error?.code))
                throw error;
            sleep(delay);
        }
    }
}
/**
 * `retryFileBusy` 的异步版本：与同步版共用 `BUSY_CODES` 与延迟序列
 * `5 → 10 → 20 → 40 → 80 ms`（共 6 次尝试），同样只对 Windows 上的
 * 瞬时占用错误重试、只包单次文件操作。
 *
 * @param {() => Promise<T> | T} operation 待重试的单次文件操作（可返回 Promise）
 * @param {{ platform?: string, sleep?: (ms: number) => void | Promise<void> }} [opts]
 *   测试可注入平台与睡眠；默认异步 `setTimeout`
 */
export async function retryFileBusyAsync(operation, opts = {}) {
    const platform = opts.platform ?? process.platform;
    const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    for (let delay = 5;; delay *= 2) {
        try {
            return await operation();
        }
        catch (error) {
            if (platform !== 'win32' || delay > 80 || !BUSY_CODES.has(error?.code))
                throw error;
            await sleep(delay);
        }
    }
}
/**
 * 原子写一个文件。
 *
 * @param {string} file 目标路径
 * @param {string|Buffer} data 已经序列化好的内容
 * @param {object} [opts]
 * @param {number} [opts.mode] 文件权限（如 `0o600`）；Windows 忽略
 * @param {boolean} [opts.mkdir] 是否自动建父目录，默认 true
 * @param {object} [opts.fsImpl] 测试用 fs 注入（默认 node:fs）
 * @param {string} [opts.platform] 测试用平台注入（传给 retryFileBusy）
 * @param {(ms: number) => void} [opts.sleep] 测试用睡眠注入（传给 retryFileBusy）
 * @returns {string} 目标路径
 */
export function writeFileAtomic(file, data, { mode, mkdir = true, fsImpl, platform, sleep } = {}) {
    const f = fsImpl || fs;
    const retryOpts = {};
    if (platform !== undefined)
        retryOpts.platform = platform;
    if (sleep !== undefined)
        retryOpts.sleep = sleep;
    if (mkdir)
        f.mkdirSync(dirname(file), { recursive: true });
    const tmp = tmpNameOf(file);
    /** 只有 `wx` 独占创建成功后才拥有这个 tmp；EEXIST 撞名时绝不能清别人的 tmp */
    let created = false;
    /**
     * 没显式给 `mode` 时**继承目标文件现有的权限**（2026-11 复核）。
     *
     * 原子写的 tmp 是新建的，走 `0666 & ~umask`；直接 rename 过去会把原本
     * `0600` 的文件悄悄降成 `0644`。密钥类文件（`secrets/`、`api-clients.json`）
     * 正好都在这条路径上——下次谁加一个写入点忘了传 mode 就是权限泄漏。
     * Windows 上 `mode` 无意义，`statSync().mode` 拿到的值 chmod 也不会生效，
     * 所以失败一律忽略。
     */
    let useMode = mode;
    if (!useMode) {
        try {
            useMode = f.statSync(file).mode & 0o777;
        }
        catch {
            /* 目标不存在（首次创建）：按 umask 默认即可 */
        }
    }
    try {
        /** 独占创建（`wx`）：极端撞名时直接失败，绝不覆盖别的写者正在写的 tmp */
        const fd = f.openSync(tmp, 'wx', useMode || 0o666);
        created = true;
        try {
            f.writeFileSync(fd, data, useMode ? { encoding: 'utf8' } : 'utf8');
        }
        finally {
            try {
                f.closeSync(fd);
            }
            catch { }
        }
        /**
         * Windows 会忽略 `mode`，POSIX 上 `openSync` 又受 umask 影响，
         * 所以显式再 chmod 一次；失败不算错误（FAT / 网络盘不支持）。
         *
         * **Windows 上直接跳过**（2026-12 实测）：那边 `chmod` 只能切只读位，
         * 对 `0600` 这类权限位是纯粹的空操作，却仍要走一次系统调用——本机实测
         * 0.66 ms/次，比整次小文件写（0.86 ms）还贵。原子写是热路径
         * （`usage.record()` 每轮一次、记忆落盘也在上面），白付这笔钱没有意义。
         * 需要保权限的调用点全在 POSIX（`secrets/`、`api-clients.json` 的 0600）。
         */
        if (useMode && process.platform !== 'win32') {
            try {
                f.chmodSync(tmp, useMode);
            }
            catch { }
        }
        /** Windows 瞬时占用（杀毒/索引/同步盘）会让 rename 抛 EBUSY/EPERM/EACCES：这里统一退避重试 */
        retryFileBusy(() => f.renameSync(tmp, file), retryOpts);
        return file;
    }
    catch (e) {
        /** 写一半失败：tmp 留在目录里会被备份 / 扫描器当成真文件，清掉（仅清自己创建的） */
        if (created) {
            try {
                retryFileBusy(() => f.unlinkSync(tmp), retryOpts);
            }
            catch { }
        }
        throw e;
    }
}
/**
 * 原子写 JSON。
 *
 * `indent` / `newline` 显式给：仓里两种格式都有（`JSON.stringify(x)` 紧凑、
 * `+ '\n'` 结尾），迁就现状比统一格式更重要——统一格式会让所有落盘文件在
 * 用户机器上无谓地重写一遍。
 *
 * @param {string} file
 * @param {any} value
 * @param {object} [opts] 除 `indent` / `newline` 外同 `writeFileAtomic`
 */
export function writeJsonAtomic(file, value, { indent = 2, newline = false, ...opts } = {}) {
    const text = JSON.stringify(value, null, indent);
    /**
     * `JSON.stringify(undefined)`（以及函数 / Symbol）返回 `undefined`，
     * 拼上 `'\n'` 会变成字符串 `"undefined"`——**静默写出一个坏文件**。
     * 旧写法 `writeFileSync(tmp, undefined)` 是抛 TypeError、目标文件保持原样，
     * 这里必须保持「宁可不写也不能写坏」。
     */
    if (typeof text !== 'string') {
        throw new TypeError('writeJsonAtomic 收到不可序列化的值（undefined / 函数 / Symbol）');
    }
    return writeFileAtomic(file, text + (newline ? '\n' : ''), opts);
}
