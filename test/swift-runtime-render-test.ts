// test/swift-runtime-render-test.ts
// Swift runtime plumbing renders as metadata and value-witness accesses.

import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  swiftMetadataAccessorType,
  swiftMetadataCacheType,
  swiftValueWitnessField,
} from "../src/semantics/SwiftRuntime.ts";

function assertEq(name: string, got: unknown, want: unknown): void {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(`FAIL ${name}\n  got:  ${g}\n  want: ${w}`);
  console.log(`PASS ${name}`);
}

assertEq("size witness", swiftValueWitnessField(64), "size");
assertEq("copy witness", swiftValueWitnessField(16), "initializeWithCopy");
assertEq("no witness at 200", swiftValueWitnessField(200), undefined);
assertEq(
  "accessor type drops the module",
  swiftMetadataAccessorType("Foundation.Calendar.Component.metadataAccessor"),
  "Calendar.Component",
);
assertEq(
  "r2 demangling cache name",
  swiftMetadataCacheType(
    "demangling_cache_variable_for_type_metadata_for_Foundation.Date_",
  ),
  "Date",
);
assertEq(
  "demangler cache name",
  swiftMetadataCacheType("sym.Swift.Array.demanglingCache"),
  "Array",
);
assertEq(
  "plain call",
  swiftMetadataAccessorType("Foundation.Calendar"),
  undefined,
);

const r: [number, number] = [0, 0];
const int = { name: "Int64", size: 64 } as any;
const add = (l: any, v: number) =>
  new BinaryExpr(r, BinaryOperator.Add, l, new ConstExpr(r, v as any));
const accessor = () =>
  new CallExpr(r, "Foundation.Calendar.metadataAccessor", [
    new ConstExpr(r, 0 as any),
  ]);
const body = new BlockNode(r, [
  new VariableDeclNode(r, "x0", int, accessor()),
  new VariableDeclNode(
    r,
    "x19",
    int,
    new MemExpr(r, add(new VarRefExpr(r, "x0"), -8)),
  ),
  new VariableDeclNode(
    r,
    "x8",
    int,
    new MemExpr(r, add(new VarRefExpr(r, "x19"), 64)),
  ),
  new ExprStmtNode(r, new MemExpr(r, add(accessor(), -8))),
]);
const sig = {
  kind: 0,
  name: "f",
  returnType: { name: "Void", size: 0 },
  parameters: [],
} as any;
const text = new SwiftCodeGenerator().generateFunction(
  new FunctionNode(r, "f", sig, body),
);
assertEq(
  "accessor call is T.self",
  text.includes("var x0: Int64 = Calendar.self"),
  true,
);
assertEq(
  "metadata - 8 is the witness table",
  text.includes("var x19: Int64 = valueWitnesses(Calendar.self)"),
  true,
);
assertEq("witness field load", text.includes("var x8: Int64 = x19.size"), true);
assertEq(
  "inline accessor load",
  text.includes("    valueWitnesses(Calendar.self)\n"),
  true,
);

console.log("swift-runtime-render: all assertions passed");
import { AssignmentNode, IfNode } from "../src/ast/HighLevelAST.ts";
const ref = () => new VarRefExpr(r, "x19");
const invoke = () => new ExprStmtNode(r, new CallExpr(r, "x19", []));
const overwrite = new AssignmentNode(r, ref(), new ConstExpr(r, 0));
body.statements.push(
  new AssignmentNode(r, ref(), new MemExpr(r, add(ref(), 104))),
  invoke(),
  new IfNode(
    r,
    new ConstExpr(r, 1),
    new BlockNode(r, [overwrite]),
    new BlockNode(r, [invoke()]),
  ),
  invoke(),
);
const rendered = new SwiftCodeGenerator().generateFunction(
  new FunctionNode(r, "f", sig, body),
);
assertEq(
  "the table is read before replacing its register",
  rendered.includes("x19 = x19.destructiveInjectEnumTag"),
  true,
);
assertEq(
  "witness pointer survives in the other arm",
  rendered.match(/valueWitnesses\(Calendar.self\).destructiveInjectEnumTag\(/g)
    ?.length,
  2,
);
assertEq(
  "conflicting definitions are killed at the join",
  rendered.includes("(*x19)()"),
  true,
);
