/** DSH 网页半边的模块加载器：只解析 dsh.client.external 里声明过的包 */
declare const require: (id: string) => any;

interface Window {
  __ModuleLoader__: {
    load(mod: {
      id: string;
      factory: (require: (id: string) => any) => any;
    }): void;
  };
}

/**
 * `client.ts` 第 16740 行调用了 `setChans`，但整个文件从未声明过它——迁移前就是这样：
 * 原 JS 里那句只在 `diagnose` 返回 `forumChannels` 时才走到，走到就是 ReferenceError。
 * 这是既有缺陷，不是本次迁移引入；本任务零功能变更，所以不在这里补实现，也不改调用点，
 * 只用一条类型声明让 tsc 通过（`declare` 不产出任何运行期代码，行为与迁移前一致）。
 *
 * 声明放在这里而不是 `client.ts` 里，是为了让迁移后的源码保持 30,196 行、
 * 与 `client/client.js` 原文件逐行对应。修不修、怎么修，留给单独任务定夺。
 */
declare var setChans: (v: any) => void;
