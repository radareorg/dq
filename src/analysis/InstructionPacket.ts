import { hasInstructionBytes } from "../r2/InstructionBytes.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";

/** Only complete packet ESIL is safe to consume as one instruction. */
export function opaquePacket(op: InstructionInfo): boolean {
  const packet = op.opex?.packet;
  if (packet === undefined) return false;
  const size = op.size ?? 0;
  if (
    !packet || packet.version !== 1 || packet.modeled !== true ||
    typeof op.esil !== "string" || !op.esil.trim() ||
    !hasInstructionBytes(op) ||
    !Array.isArray(packet.slots) || !packet.slots.length
  ) return true;
  return packet.slots.some((slot) =>
    typeof slot?.mnemonic !== "string" || !slot.mnemonic ||
    // Generic ESIL sequences effects within one instruction. It cannot
    // schedule a delayed write or transfer across issue groups.
    (slot.delay_cycles !== undefined && slot.delay_cycles !== 0) ||
    (slot.nop_cycles !== undefined && slot.nop_cycles !== 1) ||
    (slot.operands !== undefined && (!Array.isArray(slot.operands) ||
      slot.operands.some((operand) =>
        !operand || !atIssue(operand.cycles) || !atIssue(operand.high_cycles)
      ))) ||
    !Array.isArray(slot.bits) || !slot.bits.length ||
    slot.bits.some((range) =>
      !Array.isArray(range) || range.length !== 2 ||
      !Number.isSafeInteger(range[0]) || !Number.isSafeInteger(range[1]) ||
      range[0] < 0 || range[1] <= 0 || range[0] + range[1] > size * 8
    )
  );
}

function atIssue(range?: [number, number]): boolean {
  return range === undefined ||
    Array.isArray(range) && range.length === 2 && range[0] === 1 &&
      range[1] === 1;
}
