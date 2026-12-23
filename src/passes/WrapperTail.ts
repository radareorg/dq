import type { ArchModel } from "../arch/ArchUtils.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  branchTarget,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  memoryReference,
  RegisterExpression,
} from "../ir/IR.ts";
import {
  fixedStorage,
  storageBitWidth,
  storageOf,
  storageOffset,
} from "../ir/Storage.ts";

type Target = {
  addr: number;
  name: string;
  callconv?: string;
  attributes?: { interrupt?: boolean; variadic?: boolean };
};

// Single-block wrappers may shuffle arguments around a balanced save area.
// Track addresses relative to the incoming SP. A return-address register,
// frame pointer or saved GPR must come back from its own full-width slot.
export function markWrapperTail(
  block: IRBasicBlock,
  arch: ArchModel,
  lookup: (addr: number) => Target | undefined,
  callerCC?: string,
) {
  const ops = block.instructions, jump = ops.at(-1);
  if (
    !jump || jump.opcode !== IROpcode.Jmp || jump.tailCall ||
    block.predecessors.size ||
    block.successors.size || block.switchOp || jump.conditionalCall ||
    jump.fail !== undefined ||
    jump.operands.some((o) => !(o instanceof IRConstant)) ||
    ops.some((i, index) =>
      i.unlifted?.length || i.sourceStatement !== undefined ||
      i.syscallClobbers ||
      instructionHasStateBarrier(i) ||
      index > 0 && i.addr !== ops[index - 1].endAddr
    )
  ) return;
  const target = branchTarget(jump);
  if (
    target === undefined || !Number.isSafeInteger(target) ||
    target >= block.addr && target < jump.endAddr ||
    jump.operands.some((o) =>
      o instanceof IRConstant && Number(o.value) !== target
    )
  ) return;
  const control = instructionExprs(jump);
  if (
    control.length > 1 ||
    control.some((e) =>
      !(e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
        arch.isProgramCounter(e.dst.register.name) &&
        e.src instanceof ConstantExpression &&
        Number(e.src.constant.value) === target)
    )
  ) return;
  const bytes = arch.stackSlotSize(), bits = bytes * 8;
  if (bits !== 32 && bits !== 64) return;
  const saves = new Map<number, string>();
  const saved = (r: string) =>
    arch.isFramePointer(r) || arch.isLinkRegister(r) ||
    arch.isCalleeSavedRegister(r);
  let stackName: string | undefined;
  const stack = (r: IRRegister) => {
    if (
      r.entry || r.temporary || r.readAt !== undefined || r.size !== bits ||
      !arch.isStackPointer(r.name)
    ) return false;
    stackName ??= r.name;
    return arch.sameRegister(r.name, stackName);
  };
  let sp = 0, restoring = false;
  for (const inst of ops.slice(0, -1)) {
    if (
      inst.isCall() || inst.isJump() || inst.isReturn() ||
      inst.opcode === IROpcode.Cmov || inst.opcode === IROpcode.Trap
    ) return;
    const effects = instructionExprs(inst);
    if (!effects.length && inst.opcode !== IROpcode.Nop) return;
    // A push can store below the old SP before changing SP. A pop can
    // use an instruction-local temporary and update SP before writing FP.
    const temps = new Map<string, string>();
    const slot = (ref: IRMemoryRef) => {
      if (
        !fixedStorage(ref) || !stack(ref.base) || ref.symbol ||
        ref.address.bits !== bits ||
        ref.indexSignedBits !== undefined || storageBitWidth(ref) !== bits ||
        storageOffset(ref) !== BigInt(ref.offset)
      ) return;
      const at = sp + ref.offset;
      if (Number.isSafeInteger(at) && at % bytes === 0 && at < 0) return at;
    };
    for (const e of effects) {
      if (!(e instanceof AssignExpression)) return;
      const dst = storageOf(e.dst), src = e.src;
      const reg = src instanceof RegisterExpression ? src.register : undefined;
      if (dst instanceof IRMemoryRef) {
        const at = slot(dst);
        if (
          restoring || at === undefined || !reg || reg.size !== bits ||
          reg.temporary || !saved(reg.name) ||
          saves.has(at) || arch.includesRegister([...saves.values()], reg.name)
        ) return;
        saves.set(at, reg.name);
        continue;
      }
      if (
        !(dst instanceof IRRegister) || dst.entry || dst.readAt !== undefined
      ) return;
      if (stack(dst)) {
        const adjustment = constantAdjustment(src);
        if (
          !adjustment?.offset ||
          !(adjustment.base instanceof RegisterExpression) ||
          !stack(adjustment.base.register) ||
          !arch.sameRegister(dst.name, adjustment.base.register.name) ||
          adjustment.offset % bytes
        ) return;
        if (adjustment.offset > 0) restoring = true;
        else if (restoring) return;
        sp += adjustment.offset;
        if (sp > 0 || sp <= -(2 ** (bits - 1))) return;
        continue;
      }
      const load = memoryReference(src);
      if (load) {
        const at = slot(load);
        if (at === undefined || at < sp || dst.size !== bits) return;
        const name = saves.get(at);
        if (!name) return;
        restoring = true;
        if (dst.temporary) {
          if (temps.has(dst.name)) return;
          temps.set(dst.name, name);
        } else if (!arch.sameRegister(name, dst.name)) return;
        saves.delete(at);
        continue;
      }
      if (reg?.temporary) {
        if (
          dst.size !== bits || reg.size !== bits ||
          !arch.sameRegister(temps.get(reg.name), dst.name)
        ) return;
        temps.delete(reg.name);
        continue;
      }
      if (dst.temporary) return;
      if (arch.isFramePointer(dst.name)) {
        const adjustment = constantAdjustment(src);
        const origin = adjustment?.base ?? src;
        if (
          restoring || !(origin instanceof RegisterExpression) ||
          !stack(origin.register) || dst.size !== bits ||
          adjustment &&
            (adjustment.offset === undefined || adjustment.offset < 0 ||
              adjustment.offset > -sp) ||
          !arch.includesRegister([...saves.values()], dst.name)
        ) return;
        continue;
      }
      if (
        !reg || reg.entry || reg.readAt !== undefined ||
        dst.size !== reg.size || !arch.isGeneralPurposeRegister(reg.name) ||
        !arch.isGeneralPurposeRegister(dst.name) || saved(dst.name) ||
        saved(reg.name)
      ) return;
    }
    if (temps.size || [...saves.keys()].some((at) => at < sp)) return;
  }
  if (sp !== 0 || saves.size) return;
  const callee = lookup(target);
  if (
    !callee?.name || callee.addr !== target || callee.attributes?.interrupt ||
    callee.attributes?.variadic ||
    callerCC && callee.callconv && callerCC !== callee.callconv
  ) return;
  jump.tailCall = true;
  jump.callTargetAddr = target;
  jump.callTarget = callee.name;
}
