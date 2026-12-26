import type { NativeHandle } from "cfabric:native";
import { printInfo } from "./info.ts";
import host from "./NativeR2.js";

const help = [
  "r2dq (CFabric core plugin)",
  "pdq [target]   Decompile the current function or target",
  "pdq** [target] Preview pending analysis writes and conflicts",
  "pdq* [target]  Print analysis commands for replay",
  "pdqa [target]  Show assembly alongside source",
  "pdqj [target]  Show decompiled code as JSON",
  "pdqo [target]  Show offsets",
  "pdqc [target]  Show language-specific includes or imports",
  "pdql [targets] Decompile multiple functions",
  "pdqv?          Verify contracts and solve SMT queries",
  "pdqe           Configure the decompiler",
  "pdq. script.js [-- args...] Run a decompiler script",
  "pdql. script.js [targets...] [-- args...] Share a script across functions",
  "pdqinfo        Decode current function attributes in native TypeScript",
].join("\n");

// The session belongs to radare2 and is borrowed only for this call.
export function r2dq_command(session: NativeHandle, argument: string): void {
  if (argument.startsWith("?")) {
    host.log(session, help);
  } else if (argument === "info") {
    printInfo(session);
  } else if (!host.decompile(session, argument)) {
    host.log(session, "Could not run the bundled r2dq engine");
  }
}
