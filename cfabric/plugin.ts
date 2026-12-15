import type { NativeHandle } from "cfabric:native";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import host from "./NativeR2.js";

const help = [
  "dqcf [target]   Decompile the current function or target",
  "dqcfa [target]  Show assembly alongside source",
  "dqcfj [target]  Show decompiled code as JSON",
  "dqcfo [target]  Show offsets",
  "dqcfc [target]  Include C helpers",
  "dqcfl [targets] Decompile multiple functions",
  "dqcfe           Configure the decompiler",
  "dqcf. script.js Run a decompiler script",
  "dqcfinfo        Decode current function attributes in native TypeScript",
].join("\n");

// The session belongs to radare2 and is borrowed only for this call.
export function r2dq_command(session: NativeHandle, argument: string): void {
  if (argument.startsWith("?")) {
    host.log(session, help);
  } else if (argument === "info") {
    const text = host.cmd(session, "afij").trim();
    const fn = text ? JSON.parse(text)[0] : undefined;
    if (!fn) {
      host.log(session, "No function at the current seek");
      return;
    }
    host.log(
      session,
      JSON.stringify({
        name: fn.name,
        attributes: functionAttributes(fn.attrs ?? ""),
      }),
    );
  } else if (!host.decompile(session, argument)) {
    host.log(session, "Could not run the bundled r2dq engine with QuickJS");
  }
}
