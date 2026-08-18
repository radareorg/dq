// Reaching definitions preserve values from the program point where a copy
// was made, even when the copied register is overwritten later.

import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function reg(name: string): RegisterExpression {
  return new RegisterExpression(new IRRegister(name, 64));
}

function add(name: string, value: number): BinaryOpExpression {
  return new BinaryOpExpression(
    BinaryOperator.Add,
    reg(name),
    new ConstantExpression(new IRConstant(value, 64)),
  );
}

function assign(
  addr: number,
  dst: string,
  src: RegisterExpression | BinaryOpExpression,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg(dst), src),
  );
}

const fn = new IRFunction("tail_call_shuffle", 0x1000, TypeInfo.integer(32));
const block = fn.createBlock(0x1000);
block.instructions.push(
  assign(0x1000, "x8", reg("x0")),
  assign(0x1004, "x0", add("x1", 104)),
  assign(0x1008, "x1", add("x8", 104)),
  new IRInstruction(0x100c, 0x1010, IROpcode.Call),
);
block.endAddr = 0x1010;

const atCall = new ReachingDefsPass().analyze(fn).get(0x100c)!;
assert(
  "first shuffled argument keeps the original x1 value",
  atCall.regs.get("x0")?.toString() === "(x1 + 104)",
);
assert(
  "second shuffled argument uses the saved original x0 value",
  atCall.regs.get("x1")?.toString() === "(x0 + 104)",
);
