// Swift interoperability lowering is independent from source formatting.

import {
  CallExpr,
  ConstExpr,
  MemExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { lowerObjectiveCMessageToSwift } from "../src/semantics/SwiftInterop.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 0];

{
  const lowered = lowerObjectiveCMessageToSwift(
    new CallExpr(range, "sym.imp.objc_msgSend", [
      new VarRefExpr(range, "dictionary"),
      new ConstExpr(range, "setObject:forKey:"),
      new VarRefExpr(range, "value"),
      new VarRefExpr(range, "key"),
    ]),
  );
  assert(
    "selector components become Swift argument labels",
    lowered?.receiver.kind === "expression" &&
      lowered.member === "setObject" &&
      lowered.arguments[0].label === undefined &&
      lowered.arguments[1].label === "forKey",
  );
}

{
  const lowered = lowerObjectiveCMessageToSwift(
    new CallExpr(range, "objc_msgSend", [
      new MemExpr(
        range,
        new VarRefExpr(range, "reloc._OBJC_CLASS_$_Widget"),
      ),
      new ConstExpr(range, "shared"),
    ]),
  );
  assert(
    "Objective-C class references become named Swift receivers",
    lowered?.receiver.kind === "named" &&
      lowered.receiver.name === "Widget" && lowered.arguments.length === 0,
  );
}

{
  const lowered = lowerObjectiveCMessageToSwift(
    new CallExpr(range, "objc_msgSendSuper", [
      new VarRefExpr(range, "super_info"),
      new ConstExpr(range, "refresh"),
    ]),
  );
  assert(
    "super dispatch becomes the Swift super receiver",
    lowered?.receiver.kind === "super" && lowered.member === "refresh",
  );
}

assert(
  "incomplete messages stay available for raw-call fallback",
  lowerObjectiveCMessageToSwift(
    new CallExpr(range, "objc_msgSend", [
      new VarRefExpr(range, "receiver"),
      new ConstExpr(range, "setObject:forKey:"),
      new VarRefExpr(range, "value"),
    ]),
  ) === undefined,
);
