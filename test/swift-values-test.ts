import {
  recoverSwiftOptionalResult,
  recoverSwiftParameters,
} from "../src/semantics/SwiftValues.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
import {
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
const info = swiftSymbolInfo(
  "_$s6Digues11PinnedCycleO5shown_2inSiSgAF_SaySiGtFZTf4nnd_n",
)!;
const fn = new IRFunction("shown", 0);
const ret = (a: number) => new IRInstruction(a, a + 4, IROpcode.Ret);
const tag = (a: number, n: number) =>
  new IRInstruction(
    a,
    a + 4,
    IROpcode.Assign,
    [new IRRegister("w1", 32), new IRConstant(n, 32)],
    undefined,
    undefined,
    "mov",
  );
const empty = ret(4), found = ret(12);
fn.addInstruction(tag(0, 1), 0);
fn.addInstruction(empty, 0);
fn.addInstruction(tag(8, 0), 8);
fn.addInstruction(found, 8);
if (
  !recoverSwiftOptionalResult(fn, info) ||
  empty.sourceReturn?.toString() !== "nil" ||
  found.sourceReturn?.toString() !== "x0"
) throw Error("optional results");
const unknown = new IRFunction("unknown", 0);
const exit = ret(4);
unknown.addInstruction(tag(0, 0), 0);
unknown.addInstruction(exit, 0);
unknown.addInstruction(ret(8), 8);
if (recoverSwiftOptionalResult(unknown, info) || exit.sourceReturn) {
  throw Error("partial tags");
}
const r: [number, number] = [0, 4];
function signature(second: string) {
  const sig = {
    parameters: ["x0", second, "x2"].map((storage, i) => ({
      name: "p" + i,
      storage,
      type: { name: "Int64" },
    })),
  };
  const test = new BinaryExpr(
    r,
    BinaryOperator.Eq,
    new VarRefExpr(r, "p1"),
    new ConstExpr(r, 1),
  );
  const ast = new FunctionNode(
    r,
    "shown",
    sig as any,
    new BlockNode(r, [new ReturnNode(r, test)]),
  );
  recoverSwiftParameters(ast, info);
  return ast;
}
const pair = signature("x1");
if (
  pair.signature.parameters.length !== 2 ||
  pair.signature.parameters[0].type.name !== "Int?" ||
  !pair.body.toString().includes("p0 == nil")
) throw Error("lost pair or tag");
if (signature("d1").signature.parameters.length !== 3) {
  throw Error("merged across banks");
}
import { reuseSwiftBranchCalls } from "../src/semantics/SwiftValues.ts";
import { AssignmentNode, CallExpr, IfNode } from "../src/ast/HighLevelAST.ts";
for (const same of [true, false]) {
  const call = new CallExpr(r, "readTag", []);
  const branch = new IfNode(
    r,
    new CallExpr(same ? r : [4, 8], "readTag", []),
    new BlockNode(r, []),
  );
  reuseSwiftBranchCalls(
    new BlockNode(r, [
      new AssignmentNode(r, new VarRefExpr(r, "x0"), call),
      branch,
    ]),
  );
  if ((branch.condition instanceof VarRefExpr) !== same) {
    throw Error("wrong call site");
  }
}

import { ArchModel } from "../src/arch/ArchUtils.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import {
  AssignExpression,
  ConstantExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
const arm = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [
    { name: "x1", size: 64, offset: 64, type_str: "gpr" },
    { name: "w1", size: 32, offset: 64, type_str: "gpr" },
  ],
});
for (const mode of ["same", "different", "missing", "call", "local"]) {
  const joined = new IRFunction("joined", 0);
  for (const addr of [4, 8]) {
    joined.addEdge(0, addr);
    joined.addEdge(addr, 16);
    if (addr === 8 && mode === "missing") continue;
    const n = mode === "different" && addr === 8 ? 0 : 1;
    const op = tag(addr, n);
    op.expr = new AssignExpression(
      new RegisterExpression(op.operands[0] as IRRegister),
      new ConstantExpression(new IRConstant(n, 32)),
    );
    joined.addInstruction(op, addr);
  }
  if (mode === "call") {
    joined.addInstruction(new IRInstruction(16, 20, IROpcode.Call), 16);
  }
  if (mode === "local") joined.addInstruction(tag(16, 0), 16);
  const end = ret(20);
  joined.addInstruction(end, 16);
  const snapshots = new ReachingDefsPass(arm).analyze(joined);
  recoverSwiftOptionalResult(joined, info, snapshots);
  const expected = mode === "same"
    ? "nil"
    : mode === "local"
    ? "x0"
    : undefined;
  if (end.sourceReturn?.toString() !== expected) {
    throw Error("optional join " + mode + " got " + end.sourceReturn);
  }
}
