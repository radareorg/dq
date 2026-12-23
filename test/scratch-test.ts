import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  IRBasicBlock,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { scratchDead } from "../src/ir/Scratch.ts";
const arch = ArchModel.fromRegisterProfile({
  reg_info: ["wide", "hi", "other"].map((name, i) => ({
    name,
    size: i === 1 ? 32 : 64,
    offset: i * 32,
    type_str: "gpr",
  })),
});
const reg = (n: string) =>
  new RegisterExpression(new IRRegister(n, n === "hi" ? 32 : 64));
const write = (dst: string, src = reg("other")) =>
  new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg(dst), src),
  );
const left = new IRBasicBlock(4),
  right = new IRBasicBlock(8),
  join = new IRBasicBlock(12);
const paths = new Set([left, right]);
left.addInstruction(write("wide"));
right.addSuccessor(join);
join.addInstruction(write("wide"));
const dead = () => scratchDead(arch, ["wide"], [], paths);
if (!dead()) throw Error("both branches kill the scratch");
right.addInstruction(write("other", reg("hi")));
if (dead()) throw Error("overlapping read on one path");
right.instructions = [write("hi")];
join.instructions = [];
if (dead()) throw Error("partial writes do not cover the whole register");
join.addSuccessor(right);
if (dead()) throw Error("unknown cycle");
right.instructions = [
  new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      reg("wide"),
      new MemoryExpression(new IRMemoryRef(reg("wide").register)),
    ),
  ),
];
if (dead()) throw Error("address read precedes overwrite");
right.instructions = [write("wide")];
right.instructions[0].opcode = IROpcode.Cmov;
if (dead()) throw Error("conditional overwrite");
right.instructions = [new IRInstruction(0, 4, IROpcode.Call), write("wide")];
if (dead()) throw Error("unknown implicit input");
