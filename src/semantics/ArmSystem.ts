import { extractMnemonic } from "../arch/Instructions.ts";
import {
  IRRegister,
  RegisterExpression,
  SystemEffectExpression,
} from "../ir/IR.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";

// Keep architectural state visible and ordered. In particular, reading the
// status a second time after CPSID cannot replace a saved interrupt mask.
export function armSystemEffect(op: InstructionInfo) {
  if (op.esil?.trim() || op.cond && op.cond !== "al" || op.opex?.packet) return;
  const mnemonic = extractMnemonic(op);
  const text = op.opcode?.trim().toLowerCase();
  if (mnemonic === "cpsid" || mnemonic === "cpsie") {
    if (text !== mnemonic + " i") return;
    return new SystemEffectExpression(
      "arm",
      mnemonic === "cpsid" ? "irq-disable" : "irq-enable",
      ["primask"],
    );
  }
  if (mnemonic === "dmb" || mnemonic === "dsb" || mnemonic === "isb") {
    if (text !== mnemonic + " sy" && text !== mnemonic) return;
    return new SystemEffectExpression("arm", mnemonic, []);
  }
  if (mnemonic !== "mrs" && mnemonic !== "msr") return;
  const read = mnemonic === "mrs";
  const operands = op.opex?.operands;
  if (operands?.length !== 2) return;
  const reg = operands[read ? 0 : 1], sys = operands[read ? 1 : 0];
  if (
    reg.type !== "reg" || typeof reg.value !== "string" ||
    !/^(?:r(?:[0-9]|1[0-2])|ip|fp|sl|sb|lr)$/.test(reg.value) ||
    sys.type !== "sysreg" || typeof sys.value !== "string"
  ) return;
  const name = sys.value;
  if (
    name !== "ipsr" && name !== "primask" && name !== "basepri" &&
    name !== "faultmask"
  ) return;
  const gpr = new IRRegister(reg.value, 32);
  if (read) {
    return new SystemEffectExpression(
      "arm",
      `read-${name}`,
      [reg.value],
      [],
      gpr,
    );
  }
  if (name === "ipsr") return;
  return new SystemEffectExpression("arm", `write-${name}`, [name], [
    new RegisterExpression(gpr),
  ]);
}
