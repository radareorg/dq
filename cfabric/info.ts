import type { NativeHandle } from "cfabric:native";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import host from "./NativeR2.js";

export function printInfo(session: NativeHandle): void {
  const name = host.functionName(session);
  if (!name) {
    host.log(session, "No function at the current seek");
    return;
  }
  host.log(
    session,
    JSON.stringify({
      name,
      attributes: functionAttributes(
        host.functionAttrs(session),
        host.functionOrigin(session),
        host.functionModule(session),
        host.functionObject(session),
      ),
    }),
  );
}
