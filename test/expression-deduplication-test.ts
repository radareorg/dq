import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { countAst } from "../src/ast/AstTraversal.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator as Op } from "../src/ir/IRTypes.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";

type Range = [number, number];
const r: Range = [0, 4], later: Range = [8, 12];
const u32 = TypeInfo.integer(32, false);
const v = (s = "x", range = r) => new VarRefExpr(range, s, u32);
const n = (value: number) => new ConstExpr(r, value);
function op(kind: Op, left: ExprNode, right: ExprNode, bits = 32, range = r) {
  const expr = new BinaryExpr(range, kind, left, right);
  expr.integer = integerSemantics(bits);
  return expr;
}
function expensive(range = r, bits = 32) {
  return op(
    Op.Add,
    op(Op.Mul, v("x", range), n(123), bits, range),
    v("y", range),
    bits,
    range,
  );
}
const ret = (value: ExprNode) => new ReturnNode(r, value);
const pair = () => op(Op.Xor, expensive(), op(Op.Shr, expensive(later), n(3)));
function cleanup(...statements: AstNode[]) {
  const fn = new FunctionNode(r, "example", {
    name: "example",
    returnType: u32,
    parameters: ["x", "y", "tmp0"].map((name) => ({ name, type: u32 })),
  }, new BlockNode(r, statements));
  simplifyIntegerLocals(fn, () => false);
  return fn.body;
}
function expect(ok: boolean, body: AstNode) {
  if (!ok) throw Error(body.toString());
}
const result = cleanup(ret(pair()));
const [decl, tail] = result.statements;
expect(
  result.statements.length === 2 && decl instanceof VariableDeclNode &&
    decl.name === "tmp1" && decl.typeInfo.name === "uint32_t" &&
    decl.initializer?.toString() === "((x * 123) + y)" &&
    tail instanceof ReturnNode && tail.expr instanceof BinaryExpr &&
    tail.expr.left instanceof VarRefExpr &&
    tail.expr.right instanceof BinaryExpr &&
    tail.expr.right.left instanceof VarRefExpr &&
    tail.expr.right.left.addrRange[0] === 8 &&
    tail.expr.right.left.integer?.bits === 32 &&
    tail.expr.toString() === "(tmp1 ^ (tmp1 >> 3))",
  result,
);
const keep = cleanup(
  new VariableDeclNode(r, "saved", u32, expensive()),
  ret(op(Op.Add, v("saved"), expensive(later))),
);
expect(
  keep.statements.length === 2 &&
    keep.toString().includes("return (saved + saved)"),
  keep,
);
const changed = cleanup(
  new VariableDeclNode(r, "saved", u32, expensive()),
  new AssignmentNode(r, v(), n(5)),
  ret(op(Op.Add, v("saved"), expensive(later))),
);
expect(changed.toString().split("* 123").length === 3, changed);
const unrelated = cleanup(
  new VariableDeclNode(r, "saved", u32, expensive()),
  new AssignmentNode(r, v("tmp0"), n(5)),
  ret(op(Op.Add, v("saved"), expensive(later))),
);
expect(unrelated.toString().includes("return (saved + saved)"), unrelated);
const reassigned = cleanup(
  new VariableDeclNode(r, "saved", u32, expensive()),
  new AssignmentNode(r, v("saved"), n(5)),
  ret(op(Op.Add, v("saved"), expensive(later))),
);
expect(reassigned.toString().includes("return (saved + tmp1)"), reassigned);
const shared = pair();
const branch = new IfNode(
  r,
  v(),
  new BlockNode(r, [ret(shared)]),
  new BlockNode(later, [ret(shared)]),
);
const arms = cleanup(branch);
expect(
  arms.statements.length === 1 && branch.thenBlock.statements.length === 2 &&
    branch.elseBlock?.statements.length === 2 &&
    branch.thenBlock.toString().includes("tmp1") &&
    branch.elseBlock.toString().includes("tmp2"),
  arms,
);
const fp = expensive();
fp.floating = true;
const signed = expensive();
signed.integer = integerSemantics(32, true);
const cheap = () => op(Op.Add, v(), n(1));
for (
  const expr of [
    op(Op.Add, cheap(), cheap()),
    op(Op.Add, expensive(), expensive(later, 16)),
    op(Op.Add, expensive(), signed),
    op(Op.Add, expensive(), fp),
    new ConditionalExpr(r, v(), pair(), pair()),
    op(Op.LogAnd, v(), pair()),
    op(Op.Add, new CallExpr(r, "read", []), pair()),
    op(Op.Add, new MemExpr(r, v()), pair()),
  ]
) {
  const body = cleanup(ret(expr));
  expect(
    body.statements.length === 1 && !body.toString().includes("tmp1"),
    body,
  );
}

// Repeated register substitution should grow linearly instead of doubling
// once per assignment. Keep the saved producer where expansion stops.
const regs = Array.from({ length: 14 }, (_, i) => "r" + i);
const arch = ArchModel.fromRegisterProfile({
  reg_info: regs.map((name, i) => ({ name, size: 32, offset: i * 32 })),
});
const chain: AstNode[] = [];
for (let i = 1; i < regs.length; i++) {
  const prev = () => v(regs[i - 1]);
  chain.push(new AssignmentNode(r, v(regs[i]), op(Op.Add, prev(), prev())));
}
chain.push(ret(v(regs.at(-1)!)));
new AstFixup().propagateRegisterTemporaries(chain, arch);
const block = new BlockNode(r, chain);
expect(chain.length > 1 && countAst(block, () => true) < 600, block);
