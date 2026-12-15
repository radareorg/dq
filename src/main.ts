import { pdq } from "./commands.ts";
import plugin from "./r2plugin.ts";

/**
 * Callback for radare2 plugin commands.
 * Supports `pdq [target]` to decompile.
 */
function onCommand(cmd: string): boolean {
  if (!cmd.startsWith("pdq")) {
    return false;
  }
  return pdq(cmd.slice(3));
}

// Register plugin with radare2
plugin.unload("core", "pdq");
plugin.register("core", () => ({
  name: "pdq",
  desc: "TypeScript-based C decompiler plugin",
  call: onCommand,
}));
