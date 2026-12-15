// This bundle runs in a private r2 language session. Only the native
// RCorePlugin registers a command, leaving the standard pdq plugin alone.
import { pdq } from "./commands.ts";

Object.assign(globalThis, {
  r2dqCommand: (arg: string) => pdq(arg, "dqcf"),
});
