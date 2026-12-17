import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { recoverArm64Remainders } from "../src/semantics/Arm64Remainder.ts";

const reg = (name: string) =>
  new RegisterExpression(new IRRegister(name, name.startsWith("w") ? 32 : 64));
const imm = (v: number) => new ConstantExpression(new IRConstant(v, 32));
const op = (op: string, a: IRExpression, b: IRExpression) =>
  new BinaryOpExpression(op, a, b);
function sequence(magic = 0x55555556, shift = 63, kill = "x3") {
  const x = reg("w1"), q = reg("w5"), product = reg("x5");
  const sext = (e: IRExpression) => op("signext", e, imm(32));
  const items: [string, string, IRExpression][] = [
    ["mov", "w5", imm(0x5556)],
    ["movk", "w5", imm(magic)],
    ["smull", "x5", op("*", sext(x), sext(q))],
    ["lsr", "x6", op(">>", product, imm(shift))],
    ["lsr", "x5", op(">>", product, imm(32))],
    ["add", "w5", op("+", q, reg("w6"))],
    ["add", "w5", op("+", q, op("<<", q, imm(1)))],
    ["sub", "w5", op("-", x, q)],
    ["mov", "x6", reg(kill)],
  ];
  return items.map(([name, dst, src], i) =>
    new IRInstruction(
      i * 4,
      i * 4 + 4,
      IROpcode.Assign,
      [],
      new AssignExpression(reg(dst), src),
      undefined,
      name,
    )
  );
}
const insts = sequence();
recoverArm64Remainders(insts);
if (
  insts.length !== 2 || insts[0].expr?.toString() !== "w5 = (w1 ~% 3)" ||
  insts[0].endAddr !== insts[1].addr
) throw Error("missing signed remainder");
const flagged = sequence();
flagged[7].setsFlags = true;
for (
  const test of [
    sequence(0x55555555),
    sequence(undefined, 62),
    sequence(undefined, undefined, "w6"),
    flagged,
  ]
) {
  recoverArm64Remainders(test);
  if (test.length !== 9) throw Error("changed a non-equivalent sequence");
}
