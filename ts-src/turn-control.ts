/**
 * 每会话活跃轮状态机（零 IO、纯逻辑）
 * ===================================================================
 *
 * 一次主对话轮（`host.ts` 的 `handleTurn`）在跑时登记一条活跃轮记录；新消息
 * 到达时由 `onSteer` / 召回处理查询状态：
 *   · `tryInterrupt()`：纠正/取消时把旧轮标成 `superseded` + `interrupted`（丢弃旧稿）；
 *   · `noteStep()`：`onAssistantMessage` 步数回调（记步数 / 是否用过工具）；
 *   · `markRestarted()`：同一条链只硬重想一次；
 *   · `markRevoked()`：撤回事件把 mid 记进 `revoked`（无剩余有效消息时 `toolsBlocked`）。
 *
 * B3a 起 interruptible 语义已退役：**不再有 `interruptible` 字段 / 锁定方法**，
 * 判定只看开关 / 阶段 / 权限 / superseded，不读任何标签。
 *
 * 状态与判定口径：
 *   · 每个实例一份 `Map`（**无模块级单例**），键由调用方给（host 用 `chat.chatId`）；
 *   · 阶段：`preparing → model → review → sending → done`；只有 `model` 阶段可被取代；
 *   · 入参 getter（`enabled` / `hard`）抛错按「开 / true」处理，不崩；
 *   · 非字符串 key 归一 `String(key ?? '')`；空 key 所有操作 no-op。
 */

export type TurnStage = 'preparing' | 'model' | 'review' | 'sending' | 'done';

const STAGES: TurnStage[] = ['preparing', 'model', 'review', 'sending', 'done'];

export type BeginTurnInput = {
  senderId?: string;
  bucket?: string;
  kind?: string;
  chatId?: string;
  /** 纠正重想链已用掉一次（由调用方跨轮带入；同链只硬重想一次） */
  restarted?: boolean;
};

export type BindTurnInput = {
  agent?: any;
  sid?: string;
};

export type TryInterruptInput = {
  senderId?: string;
  bucket?: string;
  mode?: string;
};

export type TryInterruptResult = {
  interrupted: boolean;
  reason: string;
};

/** 活跃轮条目（对外 `get()` 只给浅拷贝，不暴露内部可变引用） */
export type ActiveTurn = {
  key: string;
  chatId: string;
  senderId: string;
  bucket: string;
  kind: string;
  agent?: any;
  sid?: string;
  stage: TurnStage;
  superseded: boolean;
  interrupted: boolean;
  /** 本轮/链已硬重想一次（同链不再二次纠正） */
  restarted: boolean;
  /** 本轮已调用过工具 / 已用 qq_send 发过段（不硬取消，退化为补充） */
  usedTool: boolean;
  /** onAssistantMessage 步数计数 */
  steps: number;
  /** 本轮被撤回的消息 id（系统提示用；不含原文） */
  revoked: string[];
  /** 撤回后没有剩余有效用户消息时禁止继续调工具 */
  toolsBlocked: boolean;
  startedAt: number;
  boundAt?: number;
};

export type TurnControlOptions = {
  /** 总开关；缺省开。返回 `false` 才算关，抛错按开 */
  enabled?: () => boolean;
  /** 真中止开关；缺省 true，抛错按 true */
  hard?: () => boolean;
  /** 时钟（单测注入）；缺省 Date.now */
  now?: () => number;
};

export type TurnControl = {
  begin(key: any, init?: BeginTurnInput): ActiveTurn | null;
  bind(key: any, info?: BindTurnInput): boolean;
  setStage(key: any, stage: TurnStage): boolean;
  noteStep(key: any, info?: { toolCall?: boolean }): boolean;
  markUsedTool(key: any): boolean;
  markRestarted(key: any): boolean;
  markRevoked(key: any, mid: any, opts?: { toolsBlocked?: boolean }): boolean;
  tryInterrupt(key: any, input?: TryInterruptInput): TryInterruptResult;
  shouldDiscard(key: any): boolean;
  get(key: any): ActiveTurn | null;
  finish(key: any): boolean;
  size(): number;
  isActive(key: any): boolean;
  hardEnabled(): boolean;
};

function normKey(key: any): string {
  return String(key ?? '');
}

/** 读布尔 getter：只有显式 `false` 算关，抛错 / 非布尔一律按缺省（开 / true） */
function flagOf(fn: any, fallback: boolean): boolean {
  try {
    if (typeof fn !== 'function') return fallback;
    const v = fn();
    return v === false ? false : fallback;
  } catch {
    return fallback;
  }
}

/** 阶段 / 权限 / 开关 / superseded 判定（不读任何标签，不看 usedTool/restarted） */
function gateInterrupt(input: {
  enabled: boolean;
  active: ActiveTurn | null | undefined;
  senderId?: string;
  bucket?: string;
  mode?: string;
}): { allow: boolean; reason: string } {
  const { enabled, active, senderId, bucket, mode } = input || ({} as any);
  if (enabled === false) return { allow: false, reason: 'disabled' };
  if (!active || typeof active !== 'object') return { allow: false, reason: 'no_active' };
  if (active.stage !== 'model') return { allow: false, reason: 'stage' };
  if (active.superseded === true) return { allow: false, reason: 'superseded' };

  const kind = String(active.kind ?? '').trim().toLowerCase();
  const isPrivate = kind === 'private' || kind === 'c2c' || kind === 'dm';
  if (isPrivate) return { allow: true, reason: 'allow' };

  const who = String(senderId ?? '').trim();
  const bucketName = String(bucket ?? '').trim();
  const activeSender = String(active.senderId ?? '').trim();
  const must = String(mode ?? '').trim() === 'must';
  if (bucketName === 'owner') return { allow: true, reason: 'allow' };
  if (who !== '' && activeSender !== '' && who === activeSender) return { allow: true, reason: 'allow' };
  if (must) return { allow: true, reason: 'allow' };
  return { allow: false, reason: 'permission' };
}

export function createTurnControl(opts: TurnControlOptions = {}): TurnControl {
  const { enabled, hard, now } = opts || ({} as TurnControlOptions);
  const turns = new Map<string, ActiveTurn>();

  const stamp = (): number => {
    try {
      const n = typeof now === 'function' ? now() : Date.now();
      return Number.isFinite(Number(n)) ? Number(n) : Date.now();
    } catch {
      return Date.now();
    }
  };

  const hardEnabled = (): boolean => flagOf(hard, true);
  const copy = (cur: ActiveTurn): ActiveTurn => ({ ...cur, revoked: [...cur.revoked] });

  return {
    /** 新建（或覆盖）一条活跃轮：`preparing` / 未取代 / 未打断 */
    begin(key: any, init: BeginTurnInput = {}): ActiveTurn | null {
      const k = normKey(key);
      if (!k) return null;
      const input = init && typeof init === 'object' ? init : ({} as BeginTurnInput);
      const entry: ActiveTurn = {
        key: k,
        chatId: String(input.chatId ?? ''),
        senderId: String(input.senderId ?? ''),
        bucket: String(input.bucket ?? ''),
        kind: String(input.kind ?? ''),
        stage: 'preparing',
        superseded: false,
        interrupted: false,
        restarted: input.restarted === true,
        usedTool: false,
        steps: 0,
        revoked: [],
        toolsBlocked: false,
        startedAt: stamp(),
      };
      turns.set(k, entry);
      return copy(entry);
    },

    bind(key: any, info: BindTurnInput = {}): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      const input = info && typeof info === 'object' ? info : ({} as BindTurnInput);
      if (input.agent !== undefined) cur.agent = input.agent;
      if (input.sid !== undefined) cur.sid = String(input.sid ?? '');
      cur.boundAt = stamp();
      return true;
    },

    /** 阶段迁移：只对存在的条目生效；`done` 是终态，迟到的迁移不得覆盖它。 */
    setStage(key: any, stage: TurnStage): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      if (cur.stage === 'done') return false;
      if (!STAGES.includes(stage)) return false;
      cur.stage = stage;
      return true;
    },

    /** onAssistantMessage 步数回调：累计步数；`toolCall===true` 记 usedTool */
    noteStep(key: any, info: { toolCall?: boolean } = {}): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      cur.steps += 1;
      if (info && info.toolCall === true) cur.usedTool = true;
      return true;
    },

    markUsedTool(key: any): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      cur.usedTool = true;
      return true;
    },

    /** 标记本条链已硬重想一次（同链只允许一次） */
    markRestarted(key: any): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      if (cur.restarted === true) return false;
      cur.restarted = true;
      return true;
    },

    /** 撤回事件：记录被撤回消息 id；`toolsBlocked` 由调用方按剩余有效消息判定 */
    markRevoked(key: any, mid: any, opts: { toolsBlocked?: boolean } = {}): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      if (!cur) return false;
      const id = String(mid ?? '').trim();
      if (!id) return false;
      if (!cur.revoked.includes(id)) cur.revoked.push(id);
      if (opts && opts.toolsBlocked === true) cur.toolsBlocked = true;
      return true;
    },

    /**
     * 尝试用一条新消息取代这一轮（纠正/取消用）。
     * 命中：置 `superseded` + `interrupted`，返回 `{ interrupted:true, reason:'allow' }`；
     * 未命中：原样返回拒因（无条目 → `no_active`；已 superseded → `superseded`，幂等）。
     * 只按开关 / 阶段 / 权限 / superseded 判定，不看 usedTool / restarted / 任何标签。
     */
    tryInterrupt(key: any, input: TryInterruptInput = {}): TryInterruptResult {
      const k = normKey(key);
      if (!k) return { interrupted: false, reason: 'no_active' };
      const cur = turns.get(k);
      if (!cur) return { interrupted: false, reason: 'no_active' };
      const args = input && typeof input === 'object' ? input : ({} as TryInterruptInput);
      const decision = gateInterrupt({
        enabled: flagOf(enabled, true),
        active: cur,
        senderId: args.senderId,
        bucket: args.bucket,
        mode: args.mode,
      });
      if (!decision?.allow) return { interrupted: false, reason: String(decision?.reason ?? 'deny') };
      if (cur.superseded) return { interrupted: false, reason: 'superseded' };
      cur.superseded = true;
      cur.interrupted = true;
      return { interrupted: true, reason: 'allow' };
    },

    shouldDiscard(key: any): boolean {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      return Boolean(cur && cur.superseded === true);
    },

    get(key: any): ActiveTurn | null {
      const k = normKey(key);
      const cur = k ? turns.get(k) : undefined;
      return cur ? copy(cur) : null;
    },

    finish(key: any): boolean {
      const k = normKey(key);
      if (!k) return false;
      return turns.delete(k);
    },

    size(): number {
      return turns.size;
    },

    isActive(key: any): boolean {
      const k = normKey(key);
      return k ? turns.has(k) : false;
    },

    hardEnabled,
  };
}
