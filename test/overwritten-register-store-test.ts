// `adrp x8, page; ldr x8, [x8, off]` resolves the load to an absolute
// address, leaving the page store `x8 = &page` dead: the next straight-line
// write of x8 replaces it before any read. Stores that a read, a call or a
// branch may observe stay.
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  type ExprNode,
  IfNode,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["x0", "x8", "x9"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })).concat([{ name: "low", size: 32, offset: 64, type_str: "gpr" }]),
});
const filter = new AstFixup();
const r: [number, number] = [0x1000, 0x1004];
const ref = (name: string) => new VarRefExpr(r, name);
const set = (name: string, value: ExprNode) =>
  new AssignmentNode(r, ref(name), value);
const page = () =>
  new UnaryExpr(r, UnaryOperator.AddressOf, ref("global.page"));
const load = () => new MemExpr(r, new ConstExpr(r, 0x101564da0));
const run = (stmts: AstNode[]) => {
  filter.removeOverwrittenRegisterAssignments(stmts, arch);
  return stmts;
};

const simple = run([set("x8", page()), set("x8", load())]);
assert(
  "adrp page store before a resolved load is dropped",
  simple.length === 1,
);

const between = run([
  set("x8", page()),
  set("x9", new ConstExpr(r, 1)),
  set("x8", load()),
]);
assert(
  "plain statements that do not mention the register may sit between",
  between.length === 2 &&
    (between[0] as AssignmentNode).value.toString() === "1",
);

const read = run([
  set("x8", page()),
  set(
    "x8",
    new BinaryExpr(r, BinaryOperator.Add, ref("x8"), new ConstExpr(r, 8)),
  ),
]);
assert("a write that reads the register keeps the store", read.length === 2);

const call = run([
  set("x8", page()),
  set("x0", new CallExpr(r, "f", [])),
  set("x8", load()),
]);
assert("a call in between keeps the store", call.length === 3);

const branch = run([
  set("x8", page()),
  new IfNode(
    r,
    ref("x9"),
    new BlockNode(r, [set("x1", ref("x8"))]),
  ),
  set("x8", load()),
]);
assert("a read in a branch in between keeps the store", branch.length === 3);
assert(
  "a branch that never reads the register does not keep the store",
  run([
    set("x8", page()),
    new IfNode(r, ref("x9"), new BlockNode(r, [])),
    set("x8", load()),
  ]).length === 2,
);
assert(
  "a full write replaces the low view",
  run([set("low", page()), set("x8", load())]).length === 1,
);
assert(
  "a partial write cannot replace the parent",
  run([set("x8", page()), set("low", load())]).length === 2,
);
const aliasRead = run([
  set("x8", page()),
  set("x9", ref("low")),
  set("x8", load()),
]);
assert("a read of the low half keeps a wide write", aliasRead.length === 3);
const guarded = run([
  set("vf", ref("x8")),
  new IfNode(r, ref("x9"), new BlockNode(r, [set("x1", ref("vf"))])),
  set("vf", ref("x9")),
]);
assert("a read in a branch also protects flags", guarded.length === 3);
console.log("overwritten-register-store: all assertions passed");

{
  const pointer = new CallExpr(r, "__builtin_thread_pointer", []);
  pointer.callKind = "pure-intrinsic";
  const duplicate = () =>
    run([
      set("x8", new MemExpr(r, pointer)),
      set("x9", new MemExpr(r, pointer)),
      set("x8", new ConstExpr(r, 0)),
    ]);
  assert(
    "unknown machine effects keep the first load",
    duplicate().length === 3,
  );
  pointer.machineClobbers = [];
  assert(
    "a pure pointer read allows dropping a dead duplicate",
    duplicate().length === 2,
  );
  pointer.args.push(ref("x8"));
  assert("explicit intrinsic inputs remain live", duplicate().length === 3);
  pointer.args.pop();
  pointer.machineClobbers = ["x8"];
  assert("a clobber still blocks propagation", duplicate().length === 3);
}
