import type { NativeHandle } from "cfabric:native";
import host from "./NativeR2.js";
import block from "./NativeBlock.js";
import { Leaf } from "./leaf.ts";
import { currentAttributes, printInfo } from "./info.ts";

function decompile(session: NativeHandle, name: string): string {
  const count = block.instructionCount(session);
  if (
    count < 2 || count > 32 || block.instruction(session, count - 1) !== "ret"
  ) return "";
  const leaf = new Leaf(block.callingConvention(session));
  for (let i = 0; i < count - 1; i++) {
    if (!leaf.append(block.instruction(session, i))) return "";
  }
  return leaf.render(name);
}

export function r2dq_command(session: NativeHandle, argument: string): void {
  if (argument === "info") {
    printInfo(session);
    return;
  }
  if (argument !== "" && argument !== "j") {
    host.log(
      session,
      "r2dq (CFabric AOT)\npdq [@ address]   Decompile an integer leaf\npdqj [@ address]  Show JSON\npdqinfo           Show function attributes",
    );
    return;
  }
  const name = host.functionName(session);
  const code = name ? decompile(session, name) : "";
  const error = name
    ? "Unsupported function for native pdq"
    : "No function at the current seek";
  if (argument === "j") {
    if (!code) {
      host.log(session, JSON.stringify({ error }));
      return;
    }
    const { origin, module, object } = currentAttributes(session);
    host.log(session, JSON.stringify({ name, origin, module, object, code }));
  } else host.log(session, code || error);
}
