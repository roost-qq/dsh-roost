/**
 * 源码直装纯逻辑（U53 批 B3 · 104 子方案 §Q1 / §4.1）
 * ==================================================
 *
 * 只做校验 / 地址拼装 / commit 元数据解析 / `.source.json` 记录形状，
 * **零 IO、零网络**。下载、解压、落位、状态机都在 `ext-market.ts` 的
 * `installFromSource()` 里，复用市场同一条链。
 *
 * 来源范围（子方案 §Q1 推荐口径）：**仅公开 GitHub 仓库 tarball**。
 *   · `repo` 形如 `owner/name`，owner / repo 按 v2 同款正则（小写）并拒保留名；
 *   · `ref` 允许 tag / 分支 / commit，字符集 `[A-Za-z0-9._/-]`，拒 `..`、
 *     绝对路径 / 盘符、`\`、控制字符、超长；
 *   · `subdir` 可选，拒绝绝对路径 / 盘符 / `\` / `..` 段 / 控制字符 / 保留名 / 超长；
 *   · tarball 主机必须落在 `SOURCE_TARBALL_HOSTS` 白名单内（codeload / github），
 *     与市场 `assertSafeTarballUrl` 同一口径。
 */
/** 源码直装允许的 tarball 主机（与市场分发包白名单的 GitHub 部分一致）。 */
export const SOURCE_TARBALL_HOSTS = Object.freeze(['codeload.github.com', 'github.com']);
/** v2 `dev-repositories.ts` 同款正则：owner / repo 均只认小写。 */
const OWNER_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const REPO_RE = /^[a-z0-9_-][a-z0-9._-]{0,99}$/;
/** Windows 保留设备名（大小写不敏感）：目录名 / 仓库名撞上会在落位时出问题。 */
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const REF_CHARS_RE = /^[A-Za-z0-9._/-]+$/;
const SUBDIR_SEG_RE = /^[A-Za-z0-9._-]+$/;
const MAX_REF_LEN = 200;
const MAX_SUBDIR_LEN = 256;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const HEX40_RE = /^[0-9a-f]{40}$/i;
const hasControl = (s) => CONTROL_RE.test(String(s ?? ''));
/**
 * 解析并校验 GitHub 源码地址。
 *
 * @param {{repo?:string, ref?:string, subdir?:string}} input
 * @returns {{ok:true, repo:string, owner:string, name:string, ref:string, subdir:string}
 *   | {ok:false, reason:'bad_source', errors:string[], message:string}}
 */
export function parseGithubSource(input = {}) {
    const errors = [];
    const rawRepo = String(input?.repo ?? '').trim();
    const rawRef = String(input?.ref ?? '').trim();
    const rawSubdir = input?.subdir === undefined || input?.subdir === null
        ? '' : String(input.subdir).trim();
    let owner = '';
    let name = '';
    if (hasControl(rawRepo)) {
        errors.push('repo 含控制字符');
    }
    else {
        const parts = rawRepo.split('/');
        if (parts.length !== 2) {
            errors.push('repo 必须是 owner/repo');
        }
        else {
            [owner, name] = parts;
            if (!OWNER_RE.test(owner))
                errors.push('owner 不合法');
            if (!REPO_RE.test(name) || name.includes('..') || name === '.' || name === '..') {
                errors.push('repo 不合法');
            }
            if (RESERVED_NAME_RE.test(owner) || RESERVED_NAME_RE.test(name)) {
                errors.push('owner/repo 不能是保留名');
            }
        }
    }
    if (!rawRef) {
        errors.push('缺 ref');
    }
    else if (rawRef.length > MAX_REF_LEN) {
        errors.push(`ref 超过 ${MAX_REF_LEN} 字符`);
    }
    else if (hasControl(rawRef)) {
        errors.push('ref 含控制字符');
    }
    else if (rawRef.includes('\\')) {
        errors.push('ref 不能含 \\');
    }
    else if (/^[A-Za-z]:/.test(rawRef)) {
        errors.push('ref 不能是盘符路径');
    }
    else if (rawRef.startsWith('/') || rawRef.endsWith('/')) {
        errors.push('ref 不能是绝对路径或空段');
    }
    else if (rawRef.includes('..') || rawRef.includes('//')) {
        errors.push('ref 不能含 .. 或空段');
    }
    else if (!REF_CHARS_RE.test(rawRef)) {
        errors.push('ref 含非法字符');
    }
    let subdir = '';
    if (rawSubdir) {
        if (rawSubdir.length > MAX_SUBDIR_LEN) {
            errors.push(`subdir 超过 ${MAX_SUBDIR_LEN} 字符`);
        }
        else if (hasControl(rawSubdir)) {
            errors.push('subdir 含控制字符');
        }
        else if (rawSubdir.includes('\\')) {
            errors.push('subdir 不能含 \\');
        }
        else if (/^[A-Za-z]:/.test(rawSubdir)) {
            errors.push('subdir 不能是盘符路径');
        }
        else if (rawSubdir.startsWith('/')) {
            errors.push('subdir 不能是绝对路径');
        }
        else {
            const segs = rawSubdir.split('/');
            const badSeg = segs.some((seg) => !seg || seg === '.' || seg === '..'
                || !SUBDIR_SEG_RE.test(seg) || RESERVED_NAME_RE.test(seg));
            if (badSeg)
                errors.push('subdir 含非法段（.. / . / 空段 / 保留名 / 非法字符）');
            else
                subdir = segs.join('/');
        }
    }
    if (errors.length) {
        return { ok: false, reason: 'bad_source', errors, message: `源码地址不合法：${errors.join('；')}` };
    }
    return { ok: true, repo: `${owner}/${name}`, owner, name, ref: rawRef, subdir };
}
/**
 * GitHub codeload tarball 地址（`/tar.gz/<encoded ref>`）。
 * 传入已解析结果或原始 `{repo, ref}`；非法输入抛错（调用方先过 `parseGithubSource`）。
 */
export function tarballUrlOf(input = {}) {
    const parsed = input && input.ok === true && input.repo
        ? input
        : parseGithubSource(input);
    if (!parsed?.ok)
        throw new Error(parsed?.message || '源码地址不合法');
    return `https://codeload.github.com/${parsed.repo}/tar.gz/${encodeURIComponent(parsed.ref)}`;
}
/** tarball 地址是否落在白名单主机内（https）。 */
export function isAllowedTarballUrl(raw) {
    try {
        const u = new URL(String(raw));
        return u.protocol === 'https:' && SOURCE_TARBALL_HOSTS.includes(u.hostname.toLowerCase());
    }
    catch {
        return false;
    }
}
/** 校验并返回规范化 tarball 地址；不在白名单 / 非 https 直接抛错。 */
export function assertSourceTarballUrl(raw) {
    let u;
    try {
        u = new URL(String(raw));
    }
    catch {
        throw new Error('源码包地址不是合法 URL');
    }
    if (u.protocol !== 'https:')
        throw new Error('源码包地址必须是 https');
    if (!SOURCE_TARBALL_HOSTS.includes(u.hostname.toLowerCase())) {
        throw new Error(`源码包主机不在白名单：${u.hostname}`);
    }
    return u.href;
}
/**
 * 解析不可变 commit 元数据（纯函数）。输入形态都认：
 *   · 40 位 hex 字符串 / `{ commit }`；
 *   · GitHub API 响应 `{ sha }` 或 `{ api: { sha } }`；
 *   · tarball 顶层目录名 `repo-<sha>`（`{ tarballTop }`）；
 *   · GitHub API 响应 JSON 字符串。
 *
 * 解析失败**不抛**：返回 `{ commit:'', commitResolved:false }`，调用方照常安装
 * 并把降级字段写进 `.source.json`（子方案 §Q1「API 失败/限流不阻断」）。
 */
export function resolveCommitMeta(input = {}) {
    const norm = (v) => {
        const s = String(v ?? '').trim();
        return HEX40_RE.test(s) ? s.toLowerCase() : '';
    };
    let commit = '';
    if (typeof input === 'string') {
        commit = norm(input);
        if (!commit) {
            const m = /-([0-9a-f]{40})$/i.exec(input.trim());
            if (m)
                commit = m[1].toLowerCase();
        }
        if (!commit) {
            try {
                const j = JSON.parse(input);
                commit = norm(j?.sha) || norm(j?.commit);
            }
            catch { /* 不是 JSON：按未解析降级 */ }
        }
    }
    else if (input && typeof input === 'object') {
        commit = norm(input.commit) || norm(input.sha)
            || norm(input.api?.sha) || norm(input.api?.commit);
        if (!commit && typeof input.tarballTop === 'string') {
            const m = /-([0-9a-f]{40})$/i.exec(input.tarballTop.trim());
            if (m)
                commit = m[1].toLowerCase();
        }
    }
    return { commit, commitResolved: Boolean(commit) };
}
/**
 * `.source.json` 的 git 来源记录（§4.1 契约）。
 * 市场来源无 `kind`（缺省 = market），git 来源 `kind:'git'` 永久区分。
 */
export function sourceRecordOf({ repo, ref, requestedRef, subdir = '', commit = '', commitResolved, sha256 = '', version = '', installedAt = 0, } = {}) {
    const meta = resolveCommitMeta({ commit });
    const resolved = commitResolved === undefined
        ? meta.commitResolved
        : Boolean(commitResolved && meta.commit);
    return {
        kind: 'git',
        repo: String(repo ?? ''),
        ref: String(ref ?? ''),
        requestedRef: String(requestedRef ?? ref ?? ''),
        commit: meta.commit,
        commitResolved: resolved,
        subdir: String(subdir ?? ''),
        sha256: String(sha256 ?? ''),
        version: String(version ?? ''),
        verified: '',
        installedAt: Number(installedAt) || 0,
    };
}
