import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  LoopNode,
  LoopType,
  MemExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
import { recoverByteSwapLoops } from "../src/passes/ByteSwapLoop.ts";

const registers = ["x9", "x10", "x11", "x8"];
const arch = ArchModel.fromRegisterProfile({
  reg_info: [...registers, "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 8,
    type_str: "gpr",
  })),
  alias_info: [{ role_str: "SP", reg: "sp" }],
});
function sample(live = "", offset = 1, width = 8, second = "x11") {
  const r: [number, number] = [4, 36];
  const v = (s: string) => new VarRefExpr(r, s);
  const c = (i: number) => new ConstExpr(r, i);
  const add = (i: number) =>
    new BinaryExpr(r, BinaryOperator.Add, v("x9"), c(i));
  const read = (i: number) =>
    new MemExpr(r, add(i), TypeInfo.integer(width, false));
  const body = new BlockNode(r, [
    new AssignmentNode(r, v("x10"), read(0)),
    new AssignmentNode(r, v(second), read(1)),
    new AssignmentNode(r, read(0), v(second)),
    new AssignmentNode(r, read(offset), v("x10")),
    new AssignmentNode(r, v("x9"), add(2)),
    new AssignmentNode(
      r,
      v("x8"),
      new BinaryExpr(r, BinaryOperator.Sub, v("x8"), c(2)),
    ),
  ]);
  const loop = new LoopNode(
    r,
    LoopType.DoWhile,
    undefined,
    new BinaryExpr(
      r,
      BinaryOperator.Gt,
      new VarRefExpr(r, "x8", TypeInfo.integer(64, false)),
      c(1),
    ),
    undefined,
    body,
  );
  const fn = new FunctionNode(r, "swap", {
    name: "swap",
    kind: TypeKind.Function,
    returnType: { name: "void" },
    parameters: [{ name: "bytes", type: { name: "int" } }],
  }, new BlockNode(r, [loop]));
  const ir = new IRFunction("swap", 4);
  const block = ir.createBlock(4), exit = ir.createBlock(36);
  block.endAddr = 36;
  block.addSuccessor(block);
  block.addSuccessor(exit);
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 64));
  for (const [i, name] of registers.entries()) {
    const addr = 36 + i * 4;
    exit.addInstruction(
      new IRInstruction(
        addr,
        addr + 4,
        IROpcode.Assign,
        [],
        new AssignExpression(
          reg(name),
          i === 0 && live
            ? reg(live)
            : new ConstantExpression(new IRConstant(0, 64)),
        ),
      ),
    );
  }
  recoverByteSwapLoops(fn, ir, arch);
  return new CCodeGenerator().generateBlock(fn.body, 1);
}
const converted = sample();
for (
  const line of [
    "uint8_t tmp = bytes2[0];",
    "bytes2[0] = bytes2[1];",
    "bytes2[1] = tmp;",
    "bytes2 += 2;",
    "remaining -= 2;",
    "remaining > 1",
  ]
) {
  if (!converted.includes(line)) {
    throw Error("missing " + line + " in " + converted);
  }
}
for (
  const original of [
    ...registers.map((name) => sample(name)),
    sample("", 2),
    sample("", 1, 16),
    sample("", 1, 8, "x10"),
  ]
) {
  if (original.includes("bytes2")) {
    throw Error("unsafe byte loop rewrite: " + original);
  }
}
console.log("PASS byte swaps preserve live outputs, access widths and offsets");
