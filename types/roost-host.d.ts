/**
 * dsh-roost 内部类型声明（TS 迁移阶段 1）
 * ======================================
 *
 * 这不是构建依赖，纯粹给编辑器/工具看的：
 *   - 文件不被 require，不参与运行；
 *   - checkJs 仍是 false，只做补全与提示，不改任何行为；
 *   - 删掉整个 types/ 目录，插件照常运行。
 *
 * 只声明代码里真实存在的结构，不臆造未实现的字段。
 * 字段来源：src/memory.js（FACT_TIERS/FACT_KINDS）、src/config.js（DEFAULTS）、
 *           src/features.js（isOn/isOff）、src/host.js（apply(ctx)）。
 */

/** 记忆分层：短期限 / 长期 / 核心（src/memory.js:233） */
declare type RoostFactTier = 'short' | 'long' | 'core';

/** 记忆种类：世界事实 / 相处经验 / 观察（src/memory.js:370） */
declare type RoostFactKind = 'world' | 'experience' | 'observation';

/**
 * 一条记忆事实（对应 src/memory.js 里 addFact/writeFact 落的结构）。
 * 注意：不是所有字段都必填，老数据可能缺 tier/kind。
 */
declare interface RoostFact {
  /** 正文，事实主键 */
  text: string;
  /** 关于谁 */
  about?: string;
  /** 所属会话 id，'global' 表示全局 */
  chatId?: string;
  /** 记忆分层 */
  tier?: RoostFactTier;
  /** 记忆种类 */
  kind?: RoostFactKind;
  /** 重要程度 */
  importance?: number;
  /** 被想起次数 */
  hits?: number;
  /** 最后想起时间（毫秒） */
  lastHit?: number;
  /** 创建时间（毫秒） */
  at?: number;
  /** 说话时间 */
  saidAt?: number;
  /** 标签 */
  tags?: string[];
  /** 来源 */
  source?: string;
  /** 生效 / 失效时间 */
  validFrom?: number;
  validUntil?: number;
  /** 是否已归档 / 被取代 */
  archivedAt?: number;
  supersededBy?: string;
  /** 作用域 */
  scope?: 'global' | 'chat';
  /** 后续追问 */
  followUp?: { tries: number; at: number; question: string };
  /** 相关记忆 id */
  related?: string[];
  /** 固定权重 */
  pin?: number;
  /** 扩展字段 */
  meta?: Record<string, any>;
}

/**
 * 宿主配置（src/config.js 的 DEFAULTS）。
 * 只列顶层常用的，完整字段以 DEFAULTS 为准——这里不复制全部，避免漂移。
 */
declare interface RoostConfig {
  /** 总开关，缺省 true（老配置升级后行为逐字节一致） */
  enabled: boolean;
  /** 试运行：照常收发与写记忆，只是不真的发到 QQ */
  dryRun: boolean;
  /** 主动发言出站策略 */
  outboundPolicy?: { tier: 'pass' | 'gate' | 'broker'; activePolicy?: string };
  /** 扩展级配置，必须是空对象起始（pruneTo 的空 shape 语义） */
  ext?: Record<string, any>;
  [key: string]: any;
}

/**
 * 宿主 apply(ctx) 拿到的 DSH 上下文（src/host.js:546）。
 * 这里只列注入清单里实际用到的服务，其余交给编辑器推断。
 */
declare interface RoostHostCtx {
  agents: any;
  sessions: any;
  systemPrompt: any;
  webServer: any;
  /** 日志器 */
  log?: { info(...args: any[]): void; warn(...args: any[]): void; error(...args: any[]): void };
  [key: string]: any;
}

/**
 * 配置开关判定（src/features.js:647-656）。
 * 注意 isOn(undefined) === false，而 isOff(undefined) === false——两者不对称。
 */
declare interface RoostFeatureGuards {
  isOff(v: any): boolean;
  isOn(v: any): boolean;
  readFeatures(cfg?: Record<string, any>, store?: Record<string, any>): Record<string, any>;
}
