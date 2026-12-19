import type { ArchModel } from "../arch/ArchUtils.ts";
import { fixedAssignments } from "../arch/Instructions.ts";
import {
  AssignExpression,
  hasFixedBaseOffset,
  type IRInstruction,
  IROpcode,
  memoryBitWidth,
  memoryReference,
  operandLiteral,
  operandName,
} from "../ir/IR.ts";
import { isAddress, isReadRange } from "../r2/AddressRange.ts";
import { EsilParser } from "../r2/esil.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import { sameStorage } from "../ir/Storage.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { DisassemblyParser } from "./DisassemblyParser.ts";

export const allocationSignature = {
  ret: "void *",
  args: [{ name: "size", type: "size_t" }],
};

// A caller can be analyzed before the wrapper. Stop at its first terminal
// transfer and require the exact end when a function extent is available.
export function isAllocationWrapper(
  r2: Pick<
    Radare2Interface,
    "getOpsAt" | "getNameAt" | "getCallConventionRegs"
  >,
  arch: ArchModel,
  addr: number,
  size?: number,
): boolean {
  const ops = r2.getOpsAt?.(addr, 10);
  if (!ops?.length) return false;
  const parser = new DisassemblyParser(arch);
  const body: IRInstruction[] = [];
  let end = addr;
  for (const op of ops) {
    if (op.addr !== end || !isReadRange(end, op.size ?? 0) || op.delay) {
      return false;
    }
    const inst = parser.parseOp(op);
    if (
      inst.addr !== end || inst.condCode || inst.opcode === IROpcode.CJmp ||
      op.endAddr !== undefined && op.endAddr !== inst.endAddr ||
      op.opex?.operands?.length && inst.operandSource !== "opex"
    ) return false;
    end = inst.endAddr;
    body.push(inst);
    if (inst.isReturn() || inst.isJump()) break;
  }
  if (size !== undefined && end - addr !== size) return false;
  const last = body.at(-1)!;
  const tail = last.isJump();
  const call = tail ? last : body.find((inst) => inst.isCall());
  if (
    !call || call.jump === undefined || !isAddress(call.jump) ||
    call.jump >= addr && call.jump < end ||
    call.opType && call.opType !== (tail ? "jmp" : "call") ||
    call.fail !== undefined && (tail || call.fail !== call.endAddr) ||
    call.operands.length !== 1 || operandLiteral(call.operands[0]) !== call.jump
  ) return false;
  const name = r2.getNameAt?.(call.jump);
  const calloc = name === "sym.imp.calloc";
  if (!calloc && (tail || name !== "sym.imp.malloc")) return false;

  const from = r2.getCallConventionRegs?.(addr);
  const to = r2.getCallConventionRegs?.(call.jump);
  const defaults = arch.getArgumentRegisters();
  const input = (from?.args ?? defaults)[0];
  const args = to?.args ?? defaults;
  const bytes = args[calloc ? 1 : 0];
  const result = arch.returnValueRegisters()[0];
  const output = from?.ret ?? from?.rets?.[0] ?? result;
  const width = arch.stackSlotSize(), bits = width * 8;
  const same = (a?: string, b?: string) =>
    arch.sameRegister(a, b) && arch.registerBitWidth(a) === bits &&
    arch.registerBitWidth(b) === bits;
  if (
    !input || !bytes || !output ||
    [input, bytes, output, ...(calloc ? [args[0]] : [])].some((reg) =>
      arch.isStackBase(reg) || arch.isLinkRegister(reg) ||
      arch.isProgramCounter(reg) || arch.isZeroRegister(reg)
    ) ||
    !same(output, to?.ret ?? to?.rets?.[0] ?? result)
  ) return false;

  const effects = wrapperEffects(body, call, arch);
  if (!effects) return false;
  const { before, after } = effects;
  if (calloc) {
    const count = args[0], one = before.pop();
    if (
      !one || !count || arch.overlappingRegisters(count).has(bytes) ||
      arch.registerBitWidth(count) !== bits || operandLiteral(one.src) !== 1 ||
      !arch.registerWriteDefines(operandName(one.dst), count)
    ) return false;
  }
  const transfer = before.pop();
  if (!transfer || !same(operandName(transfer.dst), bytes)) return false;
  if (tail) return !before.length && same(operandName(transfer.src), input);

  // The frame must reserve separate space for the size and both saved words.
  if (!last.isReturn() || before.length !== 5 || after.length !== 3) {
    return false;
  }
  const [reserve, fp, link, setup, spill] = before;
  const sp = operandName(reserve.dst);
  const adjustment = (effect: AssignExpression) => {
    const step = constantAdjustment(effect.src);
    return step && same(operandName(step.base), sp) ? step.offset : undefined;
  };
  const frame = adjustment(after[2]);
  const saved = adjustment(setup);
  const slot = memoryReference(spill.dst);
  const reload = memoryReference(transfer.src);
  if (
    !arch.isStackPointer(sp) || !same(operandName(after[2].dst), sp) ||
    !frame || frame <= 0 || frame % (2 * width) ||
    adjustment(reserve) !== -frame ||
    saved === undefined || saved + 2 * width > frame ||
    !arch.isFramePointer(operandName(setup.dst)) ||
    !same(operandName(setup.dst), operandName(fp.src)) ||
    !arch.isLinkRegister(operandName(link.src)) ||
    !same(operandName(spill.src), input) ||
    !slot || !reload || !hasFixedBaseOffset(slot) ||
    !same(slot.base.name, sp) ||
    slot.offset < 0 || slot.offset + width > saved ||
    memoryBitWidth(slot) !== bits || !sameStorage(slot, reload, arch)
  ) return false;
  return [fp, link].every((save, index) => {
    const ref = memoryReference(save.dst);
    const reg = operandName(save.src);
    return ref && hasFixedBaseOffset(ref) && same(ref.base.name, sp) &&
      ref.offset === saved + width * index && memoryBitWidth(ref) === bits &&
      after.slice(0, 2).some((restore) => {
        const source = memoryReference(restore.src);
        return source && sameStorage(ref, source, arch) &&
          same(reg, operandName(restore.dst));
      });
  });
}

// A single instruction can save two words. Account for each write and
// reject extra effects even on the control transfers themselves.
function wrapperEffects(
  body: IRInstruction[],
  call: IRInstruction,
  arch: ArchModel,
) {
  const esil = new EsilParser(
    arch.getRegisterSizes(),
    arch.programCounterName(),
    true,
  );
  const before: AssignExpression[] = [], after: AssignExpression[] = [];
  let writes = before;
  for (const inst of body) {
    const effects = inst.esil
      ? esil.liftAll(inst.esil, inst.addr).effects
      : fixedAssignments(inst);
    if (inst === call) {
      if (inst.esil) {
        const pc = effects.at(-1), link = effects[0];
        if (
          !(pc instanceof AssignExpression) ||
          !arch.isProgramCounter(operandName(pc.dst)) ||
          operandLiteral(pc.src) !== inst.jump
        ) return;
        if (inst.isCall()) {
          if (
            effects.length !== 2 || !(link instanceof AssignExpression) ||
            !arch.isLinkRegister(operandName(link.dst)) ||
            !arch.isProgramCounter(operandName(link.src))
          ) return;
        } else if (effects.length !== 1) return;
      }
      writes = after;
      continue;
    }
    if (inst.isCall()) return;
    if (inst.isReturn()) {
      if (!inst.esil && !inst.operands.length) continue;
      const ret = effects[0];
      if (
        effects.length !== 1 || !(ret instanceof AssignExpression) ||
        !arch.isProgramCounter(operandName(ret.dst)) ||
        !arch.isLinkRegister(operandName(ret.src))
      ) return;
      continue;
    }
    if (!effects.length) return;
    for (const effect of effects) {
      if (!(effect instanceof AssignExpression)) return;
      writes.push(effect);
    }
  }
  return { before, after };
}
