import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import {
  BinaryExpr,
  CallExpr,
  ConstExpr,
  MemExpr,
  UnaryExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
const mapper = new ExprMapper({
  currentInsts: [],
  currentInstruction: new IRInstruction(4, 8, IROpcode.Assign),
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
const n = new ConstantExpression(new IRConstant(5, 32));
const unary = (op: string) => mapper.mapExpr(new UnaryOpExpression(op, n));
const binary = (op: string) => mapper.mapExpr(new BinaryOpExpression(op, n, n));
if (!(unary("*") instanceof MemExpr)) throw Error("untyped dereference");
for (const op of Object.values(UnaryOperator)) {
  if (!(unary(op) instanceof UnaryExpr)) throw Error(op);
}
for (const op of Object.values(BinaryOperator)) {
  if (op !== BinaryOperator.SignExt && !(binary(op) instanceof BinaryExpr)) {
    throw Error(op);
  }
}
for (const [i, result] of [unary("extension"), binary("extension")].entries()) {
  if (
    !(result instanceof CallExpr && result.callKind === "unknown-value" &&
      result.addrRange[0] === 4 && result.args[0] instanceof ConstExpr &&
      result.args[0].value === "extension" && result.args.length === 3 + i)
  ) throw Error("unsupported operation lost its inputs or address");
}
console.log("PASS typed operators and unknown values");
