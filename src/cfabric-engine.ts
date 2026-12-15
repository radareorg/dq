// The RCorePlugin registers pdq. Its private JS session only runs the engine.
import { pdq } from "./commands.ts";
import { NativeAnalysis } from "./r2/NativeAnalysis.ts";

const enum Host {
  Command,
  Log,
  Error,
  ReadFile,
  Base64,
}

declare function __r2dqHost(operation: Host, input: string): string;

if (typeof __r2dqHost === "function") {
  const cmd = (text: string) => __r2dqHost(Host.Command, text);
  const log = (text: string) => __r2dqHost(Host.Log, text);
  const error = (...args: unknown[]) => __r2dqHost(Host.Error, args.join(" "));
  Object.assign(globalThis, {
    r2: {
      analysis: new NativeAnalysis(cmd),
      cmd,
      log,
      fload: (path: string) => __r2dqHost(Host.ReadFile, path),
      cmdj: (text: string) => JSON.parse(cmd(text)),
      cmdAt: (text: string, address: string) => cmd(text + " @ " + address),
      call: (text: string) => cmd("'" + text),
      callj: (text: string) => JSON.parse(cmd("'" + text)),
      callAt: (text: string, address: string) =>
        cmd("'@" + address + "'" + text),
    },
    b64: (text: string) => __r2dqHost(Host.Base64, text),
    console: {
      log: (...args: unknown[]) => log(args.join(" ")),
      error,
      warn: error,
    },
  });
}

Object.assign(globalThis, { r2dqCommand: pdq });
