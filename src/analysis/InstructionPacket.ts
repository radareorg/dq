import type { InstructionInfo } from "../r2/RadareInterface.ts";

/** Only complete packet ESIL is safe to consume as one instruction. */
export function opaquePacket(op: InstructionInfo): boolean {
  const packet = op.opex?.packet;
  if (!packet) return false;
  const size = op.size ?? 0;
  if (
    packet.version !== 1 || packet.modeled !== true ||
    typeof op.esil !== "string" || !op.esil.trim() ||
    !Number.isSafeInteger(op.addr) || op.addr < 0 ||
    !Number.isSafeInteger(size) || size <= 0 || size > 32 ||
    (op.bytes !== undefined &&
      (typeof op.bytes !== "string" || op.bytes.length !== 2 * size ||
        !/^[0-9a-f]+$/i.test(op.bytes))) ||
    !Array.isArray(packet.slots) || !packet.slots.length
  ) return true;
  return packet.slots.some((slot) =>
    !slot?.mnemonic || !Array.isArray(slot.bits) || !slot.bits.length ||
    slot.bits.some((range) =>
      !Array.isArray(range) || range.length !== 2 ||
      !Number.isSafeInteger(range[0]) || !Number.isSafeInteger(range[1]) ||
      range[0] < 0 || range[1] <= 0 || range[0] + range[1] > size * 8
    )
  );
}
