import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { recoverStandardStreams } from "../src/semantics/StandardStreams.ts";
import { recoverInputBuffers } from "../src/structurer/InputBuffers.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["x0", "x8", "x19", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 8,
    type_str: "gpr",
  })),
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
});
const r: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(r, s);
const c = (n: number) => new ConstExpr(r, n);
const set = (reg: string, value: AstNode) =>
  new AssignmentNode(r, v(reg), value);

function stream(reg: string, bits = 64, join = false) {
  const got = new MemExpr(r, v("reloc.__stdoutp"), TypeInfo.integer(64));
  const read = new MemExpr(r, v(reg), TypeInfo.integer(bits));
  const result = new ReturnNode([8, 12], read);
  const body = [
    set(reg, got),
    new ExprStmtNode(r, new CallExpr(r, "other", [])),
    result,
  ];
  recoverStandardStreams(body, arch, new Map([[4, 4], [8, join ? 8 : 4]]));
  return result.expr?.toString();
}
if (
  stream("x19") !== "stdout" || stream("x8") !== "*x8" ||
  stream("x19", 32) !== "*x19" || stream("x19", 64, true) !== "*x19"
) {
  throw Error(
    "stream addresses must survive intervening calls and stay in one block",
  );
}

function buffer(size: number, extra: AstNode[] = []) {
  const fn = new IRFunction("example", 4);
  fn.localVarFacts = [0, 32].map((offset) => ({
    name: offset ? "next" : "line",
    kind: "local",
    confidence: "high",
    source: "afvj",
    storage: { kind: "stack", base: "sp", baseRole: "stack", offset },
  }));
  const addr = () => new UnaryExpr(r, UnaryOperator.AddressOf, v("line"));
  const decl = new VariableDeclNode(r, "line", new TypeInfo("char", 8));
  const read = new ExprStmtNode(
    r,
    new CallExpr(r, "fgets", [addr(), c(size), v("stdin")]),
  );
  const ptr = set("x19", addr());
  const index = set("x0", new CallExpr(r, "strlen", [addr()]));
  const store = new AssignmentNode(
    r,
    new MemExpr(
      r,
      new BinaryExpr(r, BinaryOperator.Add, v("x19"), v("x0")),
      TypeInfo.integer(8),
    ),
    c(0),
  );
  const body = [decl, ptr, read, index, store, ...extra];
  recoverInputBuffers(body, fn, [], arch);
  return {
    array: decl.typeDesc.isArray,
    folded: store.target instanceof ArrayAccessExpr && !body.includes(index),
  };
}
if (
  !buffer(32).folded || buffer(31).array || buffer(33).array ||
  buffer(32, [new ReturnNode(r, v("line"))]).array ||
  buffer(32, [new ReturnNode(r, v("x0"))]).folded ||
  buffer(32, [set("x19", c(3))]).folded
) throw Error("unsafe input buffer recovery");

// With goto inlining disabled, both values can reach the same return.
const first = set("x0", c(2));
const exits = [
  first,
  new GotoNode(r, 12),
  set("x0", c(1)),
  new ReturnNode([12, 16], v("x0")),
];
new PrologueEpilogueFilter(arch).eliminateDeadCode(exits);
if (!exits.includes(first)) {
  throw Error("lost an exit status at a shared return");
}
