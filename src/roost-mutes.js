/**
 * 时长静音 + pace 临时档（照 aurabot V2 `src/chat/policy/mutes.ts` 的语义）。
 *
 * - 时长静音落盘到 `<dataDir>/mutes.json`：`{ [chatId]: untilMs }`，到期自动失效；
 *   写盘失败向上抛（调用方不得报成功——「说了好其实没写进去」比报错更难查）。
 * - pace 是进程内临时档（V2 同样只在内存 Map 里）：`quiet` / `chatty`，
 *   由接话判定层按 V2 `events/message.ts` 的口径改写策略：
 *     quiet  → interjectChance 0、proactiveEnabled false、engagedEnabled false
 *     chatty → interjectChance 0.4、proactiveEnabled true、engagedEnabled true
 *   对应会话命令 `/quiet` `/chatty`，`/normal` 或 `/active` 清掉。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from './config.js';
import { writeJsonAtomic } from './atomic.js';
export const MAX_MUTE_MINUTES = 7 * 24 * 60;
export function createMutes({ file = () => join(dataDir(), 'mutes.json'), now = () => Date.now(), } = {}) {
    const paces = new Map();
    function load() {
        try {
            const raw = JSON.parse(readFileSync(file(), 'utf8'));
            return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        }
        catch {
            return {};
        }
    }
    function save(map) {
        writeJsonAtomic(file(), map);
    }
    return {
        pace(room) {
            return paces.get(String(room ?? ''));
        },
        setPace(room, mode) {
            const id = String(room ?? '');
            if (!id)
                return;
            if (mode === 'quiet' || mode === 'chatty')
                paces.set(id, mode);
            else
                paces.delete(id);
        },
        /** 这个会话现在是否处于静音中（到期自动失效，顺手清掉过期条目） */
        muted(room, t = now()) {
            const id = String(room ?? '');
            if (!id)
                return false;
            const map = load();
            if (!(id in map))
                return false;
            const until = Number(map[id]);
            if (until === 0 || until > t)
                return true;
            delete map[id];
            try {
                save(map);
            }
            catch { /* 清理失败不影响「已到期」结论 */ }
            return false;
        },
        /**
         * 设置时长静音（分钟，上限 7 天；0 = 解除）。**写盘失败会抛错**。
         * @returns 实际生效的分钟数
         */
        set(room, minutes) {
            const id = String(room ?? '');
            if (!id)
                throw new Error('缺少会话 id');
            const n = Number(minutes);
            const clamped = Math.min(MAX_MUTE_MINUTES, Math.max(0, Number.isFinite(n) ? Math.floor(n) : 0));
            const map = load();
            if (clamped <= 0)
                delete map[id];
            else
                map[id] = now() + clamped * 60_000;
            save(map);
            return clamped;
        },
        /** 解除时长静音 + pace（写盘失败会抛错） */
        clear(room) {
            const id = String(room ?? '');
            if (!id)
                return;
            paces.delete(id);
            const map = load();
            if (!(id in map))
                return;
            delete map[id];
            save(map);
        },
        until(room) {
            const v = load()[String(room ?? '')];
            return typeof v === 'number' ? v : undefined;
        },
        snapshot() {
            return { mutes: load(), paces: Object.fromEntries(paces) };
        },
    };
}
