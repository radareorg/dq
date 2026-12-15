import type { NativeHandle } from "cfabric:native";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import host from "./NativeR2.js";

const help = [
  "r2dq (CFabric core plugin)",
  "pdq [target]   Decompile the current function or target",
  "pdqa [target]  Show assembly alongside source",
  "pdqj [target]  Show decompiled code as JSON",
  "pdqo [target]  Show offsets",
  "pdqc [target]  Include C helpers",
  "pdql [targets] Decompile multiple functions",
  "pdqe           Configure the decompiler",
  "pdq. script.js Run a decompiler script",
  "pdqinfo        Decode current function attributes in native TypeScript",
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
