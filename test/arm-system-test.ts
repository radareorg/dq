import { armSystemEffect } from "../src/semantics/ArmSystem.ts";
import {
  expressionHasStateBarrier,
  someExpressionRegisterWrite,
} from "../src/ir/IR.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import type { InstructionInfo } from "../src/r2/RadareInterface.ts";

const mapper = new ExprMapper({
  localVarMap: new StackSlotNameMap(),
  currentInsts: [],
  getArgRegisters: () => [],
});
function transfer(name: string, read: boolean): InstructionInfo {
  const reg = { type: "reg", value: "r4" },
    sys = { type: "sysreg", value: name };
  return {
    addr: 4,
    opcode: read ? "mrs r4, " + name : "msr " + name + ", r4",
    opex: { operands: read ? [reg, sys] : [sys, reg] },
  };
}
for (const name of ["primask", "basepri", "faultmask", "ipsr"]) {
  const get = armSystemEffect(transfer(name, true));
  if (
    !get || get.output?.name !== "r4" || !expressionHasStateBarrier(get) ||
    !someExpressionRegisterWrite(get, (n) => n === "r4") ||
    get.clobbers[0] !== "r4" ||
    mapper.mapExpr(get).typeInfo?.name !== "uint32_t"
  ) throw Error("read " + name);
  const set = armSystemEffect(transfer(name, false));
  if (
    name === "ipsr" ? !!set : !set || set.output || set.clobbers[0] !== name ||
      set.operands[0].toString() !== "r4" || !expressionHasStateBarrier(set)
  ) throw Error("write " + name);
}
for (const opcode of ["isb sy", "dmb sy", "dsb sy", "cpsid i", "cpsie i"]) {
  const effect = armSystemEffect({ addr: 4, opcode });
  if (!effect || !expressionHasStateBarrier(effect) || effect.terminates) {
    throw Error(opcode);
  }
}
for (
  const op of [
    transfer("", true),
    transfer("cpsr", false),
    { ...transfer("ipsr", true), cond: "ne" },
    { ...transfer("primask", true), esil: "r3,r4,=" },
    { addr: 4, opcode: "cpsid if" },
    { addr: 4, opcode: "dmb ish" },
  ]
) {
  if (armSystemEffect(op)) throw Error("ambiguous " + op.opcode);
}
console.log("PASS ARM system reads, writes, masks and ordering barriers");
