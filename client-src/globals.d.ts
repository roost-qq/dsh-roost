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
