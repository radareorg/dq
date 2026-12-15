// The RCorePlugin registers pdq. Its private QuickJS session only runs the engine.
import { pdq } from "./commands.ts";

Object.assign(globalThis, { r2dqCommand: pdq });
