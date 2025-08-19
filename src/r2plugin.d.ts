declare module "r2plugin" {
  /** Stub module for radare2 plugin interface */
  const plugin: {
    unload: (namespace: string, name: string) => void;
    plugin: (namespace: string, callback: (cmd: string) => any) => void;
  };
  export default plugin;
}
