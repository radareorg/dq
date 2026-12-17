import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator as Op, TypeKind } from "../src/ir/IRTypes.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";

const r: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(r, s);
const n = (value: number) => new ConstExpr(r, value);
const u32 = TypeInfo.integer(32, false);
const op = (o: Op, l: ExprNode, h: ExprNode) => {
  const b = new BinaryExpr(r, o, l, h);
  b.integer = integerSemantics(64);
  return b;
};
const word = (x: ExprNode) => new CastExpr(r, u32, x);
const ret = (x: ExprNode) => new ReturnNode(r, x);
const local = (x: ExprNode) => new VariableDeclNode(r, "var_4h", u32, x);
function recover(...statements: AstNode[]) {
  return recoverAs(u32, ...statements);
}
function recoverAs(returnType: TypeInfo, ...statements: AstNode[]) {
  const fn = new FunctionNode(r, "fn", {
    name: "fn",
    kind: TypeKind.Function,
    returnType,
    parameters: ["a", "b"].map((name) => ({ name, type: u32 })),
  }, new BlockNode(r, statements));
  simplifyIntegerLocals(fn, () => false);
  return fn.body.toString();
}
function requireShape(code: string, keep: string, drop?: string) {
  if (!code.includes(keep) || (drop && code.includes(drop))) throw Error(code);
}
function parity(step: number, other = "a") {
  const product = op(Op.Mul, v("a"), word(op(Op.Add, v(other), n(step))));
  return recover(
    local(product),
    new IfNode(
      r,
      op(Op.Eq, op(Op.And, v("var_4h"), n(1)), n(0)),
      new BlockNode(r, [ret(v("a"))]),
      new BlockNode(r, [ret(n(777))]),
    ),
  );
}
requireShape(parity(1), "return a;", "777");
requireShape(parity(3), "return a;", "777");
requireShape(parity(2), "777");
requireShape(parity(1, "b"), "777");
const cancel = (bits: number) =>
  word(
    op(
      Op.Xor,
      new CastExpr(
        r,
        TypeInfo.integer(bits, false),
        op(Op.Xor, v("a"), v("b")),
      ),
      v("b"),
    ),
  );
requireShape(recover(ret(cancel(32))), "return (uint32_t)a;", "^");
requireShape(recover(ret(cancel(8))), "^");
const masked = (mask: number) =>
  word(op(Op.Xor, op(Op.And, n(mask), op(Op.Xor, v("a"), n(85))), n(85)));
requireShape(recover(ret(masked(0xffffffff))), "return (uint32_t)a;", "^");
requireShape(recover(ret(masked(0xffff))), "&");
const joined = (mask: number) =>
  word(
    op(
      Op.Or,
      op(Op.And, v("a"), v("b")),
      op(Op.And, v("a"), op(Op.Xor, n(mask), v("b"))),
    ),
  );
requireShape(recover(ret(joined(-1))), "return (uint32_t)a;", "|");
requireShape(recover(ret(joined(255))), "|");
const extend = (width: number) => word(op(Op.SignExt, v("a"), n(width)));
requireShape(recover(ret(extend(32))), "return (uint32_t)a;");
requireShape(recover(ret(extend(8))), "signext");
const sum = op(Op.Add, v("a"), n(0));
sum.integer = integerSemantics(16);
requireShape(recover(ret(word(sum))), "(uint16_t)a");
const byte = v("var_4h");
const full = v("var_4h");
full.integer = integerSemantics(32, false);
requireShape(
  recoverAs(
    TypeInfo.integer(32),
    local(n(0)),
    new AssignmentNode(r, v("var_4h"), n(-5)),
    ret(full),
  ),
  "return -5;",
);
byte.integer = integerSemantics(8);
requireShape(
  recover(
    local(n(0)),
    new AssignmentNode(r, v("var_4h"), n(0x1234)),
    ret(byte),
  ),
  "return 52;",
);
requireShape(recover(local(v("a")), ret(byte)), "return (uint8_t)a;");
requireShape(
  recover(local(v("a")), new AssignmentNode(r, v("a"), n(4)), ret(v("var_4h"))),
  "return var_4h;",
);
for (const effect of [new CallExpr(r, "read", []), new MemExpr(r, v("a"))]) {
  requireShape(recover(ret(op(Op.And, effect, n(0)))), effect.toString());
}
const hint = n(127);
hint.asciiComment = "keep";
requireShape(recover(local(hint), ret(v("var_4h"))), "return var_4h;");
