// A call result may only be folded into a later use when the call is the
// sole reaching definition and nothing between them reads or clobbers it.
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  MemExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { someAst } from "../src/ast/AstTraversal.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "R0", reg: "x0" }],
  reg_info: [
    { name: "x0", size: 64, offset: 0, type_str: "gpr" },
    { name: "w0", size: 32, offset: 0, type_str: "gpr" },
    { name: "x1", size: 64, offset: 8, type_str: "gpr" },
    { name: "x2", size: 64, offset: 16, type_str: "gpr" },
    { name: "x6", size: 64, offset: 48, type_str: "gpr" },
  ],
});
const filter = new PrologueEpilogueFilter(arch);
const at = (addr: number): [number, number] => [addr, addr + 4];
const ref = (name: string, addr = 0x1000) => new VarRefExpr(at(addr), name);
const plus = (left: AstNode, value: number, addr: number) =>
  new BinaryExpr(
    at(addr),
    BinaryOperator.Add,
    left as any,
    new ConstExpr(at(addr), value),
  );
function producer(addr: number): CallExpr {
  const call = new CallExpr(at(addr), "fn_10840", [
    ref("x0", addr),
    ref("x1", addr),
  ]);
  call.returnStorage = "x0";
  call.typeInfo = TypeInfo.integer(64);
  return call;
}
const containsCall = (node: AstNode, call: CallExpr): boolean =>
  someAst(node, (n) => n === call);

{
  // if (c) goto join; fn(); *(x0 + 7) = x6; join: x1 = x2; *(x1 + 15) = w0;
  const call = producer(0x10);
  const stmts: AstNode[] = [
    new IfNode(
      at(0x0c),
      ref("x6", 0x0c),
      new BlockNode(at(0x0c), [new GotoNode(at(0x0c), 0x18)]),
    ),
    new ExprStmtNode(at(0x10), call),
    new AssignmentNode(
      at(0x14),
      new MemExpr(at(0x14), plus(ref("x0", 0x14), 7, 0x14) as any),
      ref("x6", 0x14),
    ),
    new AssignmentNode(at(0x18), ref("x1", 0x18), ref("x2", 0x18)),
    new AssignmentNode(
      at(0x1c),
      new MemExpr(at(0x1c), plus(ref("x1", 0x1c), 15, 0x1c) as any),
      ref("w0", 0x1c),
    ),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  const anchored = stmts[1];
  assert(
    "store address reading the result anchors the call in place",
    anchored instanceof AssignmentNode &&
      anchored.target instanceof VarRefExpr &&
      anchored.target.name === "x0" && anchored.value === call,
  );
  assert(
    "result is not folded past a goto join",
    !containsCall(stmts[4], call),
  );
}
{
  // if (c) goto join; fn(); join: *(x2 + 15) = w0;
  const call = producer(0x10);
  const store = new AssignmentNode(
    at(0x14),
    new MemExpr(at(0x14), plus(ref("x2", 0x14), 15, 0x14) as any),
    ref("w0", 0x14),
  );
  const stmts: AstNode[] = [
    new IfNode(
      at(0x0c),
      ref("x6", 0x0c),
      new BlockNode(at(0x0c), [new GotoNode(at(0x0c), 0x14)]),
    ),
    new ExprStmtNode(at(0x10), call),
    store,
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "a use at a join keeps both reaching definitions",
    !containsCall(store, call) && stmts.length === 3,
  );
}
{
  // fn(x0, x1); x1 = x2; *(x1 + 15) = w0;  -- arguments must not see new x1
  const call = producer(0x10);
  const store = new AssignmentNode(
    at(0x18),
    new MemExpr(at(0x18), plus(ref("x1", 0x18), 15, 0x18) as any),
    ref("w0", 0x18),
  );
  const stmts: AstNode[] = [
    new ExprStmtNode(at(0x10), call),
    new AssignmentNode(at(0x14), ref("x1", 0x14), ref("x2", 0x14)),
    store,
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  assert(
    "call is not moved past a write to one of its arguments",
    !containsCall(store, call) && stmts.length === 3,
  );
}
{
  // fn(); x6 = x0; x2 = 1; x0 = consume(x0);  -- the callee-saved copy must not
  // replace x0 as the result's only definition while x0 is still read.
  const call = producer(0x10);
  const consume = new CallExpr(at(0x1c), "consume", [ref("x0", 0x1c)]);
  const stmts: AstNode[] = [
    new ExprStmtNode(at(0x10), call),
    new AssignmentNode(at(0x14), ref("x6", 0x14), ref("x0", 0x14)),
    new AssignmentNode(at(0x18), ref("x2", 0x18), new ConstExpr(at(0x18), 1)),
    new AssignmentNode(at(0x1c), ref("x0", 0x1c), consume),
  ];
  filter.foldCallResultsIntoAssignments(stmts);
  const first = stmts[0];
  assert(
    "a result copy keeps the result register defined for later readers",
    first instanceof AssignmentNode && first.target instanceof VarRefExpr &&
      first.target.name === "x0" && first.value === call &&
      stmts.some((node) =>
        node instanceof AssignmentNode && node.target instanceof VarRefExpr &&
        node.target.name === "x6"
      ),
  );
}
