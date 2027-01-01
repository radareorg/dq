import {
  hasFixedBaseOffset,
  instructionExprs,
  type IRInstruction,
  type IRMemoryRef,
  memoryBitWidth,
  MemoryExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

// Only translate a lifted memory reference when its decoded operand agrees.
// In particular a read of the FS selector is not a read of the segment base.
export function threadPointerReads(
  insts: readonly IRInstruction[],
  host?: Pick<Radare2Interface, "usesAmd64FsTls">,
) {
  let refs: Set<IRMemoryRef> | undefined;
  for (const inst of insts) {
    if (
      /^(wrfsbase|lfs|syscall|sysenter)$/.test(inst.mnemonic ?? "") ||
      inst.opex?.operands?.some((o) =>
        o.type === "reg" && o.value === "fs" && o.rw !== 1
      )
    ) return;
    const operand = inst.opex?.operands?.find((o) =>
      o.type === "mem" && o.segment === "fs"
    );
    if (
      !operand || inst.operandSource !== "opex" || operand.base ||
      operand.index !== undefined ||
      operand.rw !== 1 || inst.unlifted?.length ||
      ![1, 2, 4, 8].includes(Number(operand.size)) ||
      (operand.disp ?? 0) % Number(operand.size) !== 0
    ) continue;
    if (!refs) {
      if (!host?.usesAmd64FsTls?.()) return;
      refs = new Set();
    }
    const eligible = refs;
    for (const effect of instructionExprs(inst)) {
      walkIRExpression(effect, {
        visitExpression(node) {
          if (!(node instanceof MemoryExpression)) return;
          const m = node.memref;
          if (
            hasFixedBaseOffset(m) && m.base.name === "fs" &&
            m.base.size === 64 &&
            m.address.bits === 64 && !m.hardwareRegister &&
            m.offset === (operand.disp ?? 0) &&
            memoryBitWidth(m) === 8 * Number(operand.size)
          ) eligible.add(m);
        },
      });
    }
  }
  return refs;
}
