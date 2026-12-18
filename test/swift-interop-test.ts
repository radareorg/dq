// Swift interoperability lowering is independent from source formatting.

import {
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import {
  lowerObjectiveCMessageToSwift,
  recoverSwiftSuperInitializer,
} from "../src/semantics/SwiftInterop.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 0];

for (const variant of ["swift", "objc", "unproven", "argument", "failable"]) {
  const info = swiftSymbolInfo(
    "_$s5Cases7CounterCACycfc" + (variant === "objc" ? "To" : ""),
  )!;
  const send = new CallExpr(range, "objc_msgSendSuper2", [
    new VarRefExpr(range, "self"),
    new ConstExpr(range, "init"),
  ]);
  send.unresolvedObjectiveC = variant === "unproven";
  if (variant === "argument") info.params = ["Int"];
  if (variant === "failable") {
    info.resultNominal = { kind: "Class", name: "Cases.Counter?" };
  }
  const fn = new FunctionNode(range, "Cases.Counter.init", {
    kind: TypeKind.Function,
    name: "init",
    parameters: [{ name: "arg1", type: { name: "int64_t" } }],
    returnType: { name: "void *" },
  }, new BlockNode(range, [new ReturnNode(range, send)]));
  recoverSwiftSuperInitializer(fn, info);
  const output = new SwiftCodeGenerator().generateFunction(fn);
  assert(
    "delegating initializer " + variant,
    variant === "swift" || variant === "objc"
      ? output.includes("init() {") && output.includes("super.init()") &&
        !/return |func init|arg1/.test(output)
      : !fn.swiftSuperInitializer &&
        fn.body.statements[0] instanceof ReturnNode,
  );
}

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
