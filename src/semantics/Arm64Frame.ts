import { fixedStorage } from "../ir/Storage.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IRConstant,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  memoryReference,
  RegisterExpression,
} from "../ir/IR.ts";

// Only elide the contiguous save area when every pair, including FP/LR,
// is restored to the same registers from the same SP-relative slot.
function pair(i: IRInstruction, mode: number) {
  const [a, b, m] = i.operands;
  if (
    !(a instanceof IRRegister && b instanceof IRRegister &&
      m instanceof IRMemoryRef && m.base?.name === "sp") ||
    m.index ||
    !i.bytes || !/^[0-9a-f]{8}$/i.test(i.bytes) ||
    ((parseInt(i.bytes.slice(4, 6), 16) >> 7) |
        (parseInt(i.bytes.slice(6), 16) & 1) << 1) !== mode
  ) return;
  return { a: a.name, b: b.name, offset: m.offset };
}

// A caller with a separate sub/add of SP can reserve a slot below the
// register pairs. In that case neither end of the save area updates SP.
export function arm64Frame(
  ops: IRInstruction[],
  allowScalarSaves = false,
  allocation = 0,
  firstSlot = allocation ? 16 : 0,
) {
  const pairs: { a: string; b: string }[] = [];
  const saved = new Set<string>();
  let size = allocation;
  while (ops[pairs.length]?.mnemonic === "stp") {
    const i = ops[pairs.length];
    const p = pair(i, pairs.length || allocation ? 2 : 3);
    if (
      !p || i.operands.length !== 3 || p.a === p.b || saved.has(p.a) ||
      saved.has(p.b)
    ) return;
    if (!pairs.length && !allocation) size = -p.offset;
    else if (p.offset !== firstSlot + pairs.length * 16) return;
    const frame = p.a === "fp" && p.b === "lr";
    if (
      !frame && ![p.a, p.b].every((n) => /^x(?:19|2[0-8])$/.test(n)) &&
      !(allowScalarSaves &&
        [p.a, p.b].every((n) => /^d(?:[89]|1[0-5])$/.test(n)))
    ) return;
    pairs.push(p);
    saved.add(p.a);
    saved.add(p.b);
    if (frame) break;
  }
  if (!saved.has("lr") || size !== firstSlot + 16 * pairs.length) return;
  const setup = ops[pairs.length];
  const compact = size === 16 && setup?.mnemonic === "mov" &&
    setup.operands.length === 2;
  if (!compact && (setup?.mnemonic !== "add" || setup.operands.length !== 3)) {
    return;
  }
  const [fp, sp, offset] = setup.operands;
  if (
    !(fp instanceof IRRegister && fp.name === "fp" &&
      sp instanceof IRRegister && sp.name === "sp" &&
      (compact ||
        offset instanceof IRConstant && Number(offset.value) === size - 16))
  ) return;
  return {
    saved,
    start: pairs.length + 1,
    restore(i: IRInstruction) {
      if (i.mnemonic !== "ldp" || !pairs.length) return;
      const n = pairs.length - 1, expected = pairs[n];
      const postIndex = n === 0 && !allocation;
      const p = pair(i, postIndex ? 1 : 2);
      if (
        !p || p.offset !== firstSlot + n * 16 || expected.a !== p.a ||
        expected.b !== p.b
      ) return;
      const post = i.operands[3];
      if (
        !postIndex
          ? i.operands.length !== 3
          : !(post instanceof IRConstant && Number(post.value) === size)
      ) return;
      saved.delete(p.a);
      saved.delete(p.b);
      return pairs.pop();
    },
  };
}

// A frame restore proves a register tail branch. A frameless shuffle
// additionally needs a resolved function entry outside the wrapper.
export function markArm64TailBranch(
  block: IRBasicBlock,
  arch: ArchModel,
  lookup?: (addr: number) => { addr: number; name: string } | undefined,
): void {
  const ops = block.instructions;
  const jump = ops.at(-1), release = ops.at(-2);
  if (
    !jump || jump.opcode !== IROpcode.Jmp || jump.tailCall ||
    block.successors.size || block.switchOp ||
    jump.unlifted?.length || jump.conditionalCall
  ) return;
  if (jump.mnemonic === "b" && jump.jump !== undefined && lookup && release) {
    const scratch = (e: unknown) =>
      e instanceof RegisterExpression && e.register.size === 64 &&
      /^x(?:[0-9]|1[0-7])$/.test(e.register.name);
    if (
      ops.some((i) => i.addr === jump.jump) ||
      !ops.slice(0, -1).every((i) =>
        i.mnemonic === "mov" && !i.unlifted?.length &&
        instructionExprs(i).length === 1 &&
        i.expr instanceof AssignExpression && scratch(i.expr.dst) &&
        scratch(i.expr.src)
      )
    ) return;
    const target = lookup(jump.jump);
    if (target?.addr === jump.jump && target.name) {
      jump.tailCall = true;
      jump.callTarget = target.name;
      jump.callTargetAddr = target.addr;
    }
    return;
  }
  if (
    jump.mnemonic !== "br" || jump.jump !== undefined ||
    !(jump.operands[0] instanceof IRRegister) ||
    jump.operands[0].size !== 64 ||
    arch.isLinkRegister(jump.operands[0].name) ||
    release?.mnemonic !== "add"
  ) return;
  const [dst, src, size] = release.operands;
  if (
    !(dst instanceof IRRegister && src instanceof IRRegister &&
      dst.size === 64 && src.size === 64 && arch.isStackPointer(dst.name) &&
      arch.sameRegister(dst.name, src.name) &&
      size instanceof IRConstant && Number.isSafeInteger(Number(size.value)) &&
      size.value > 0)
  ) return;
  for (let i = ops.length - 3; i >= 0 && ops[i].mnemonic === "ldp"; i--) {
    const [fp, lr, slot] = ops[i].operands;
    if (
      !(slot instanceof IRMemoryRef) || slot.index ||
      slot.base?.size !== 64 || !arch.sameRegister(slot.base.name, dst.name)
    ) return;
    if (
      fp instanceof IRRegister && lr instanceof IRRegister &&
      fp.size === 64 && lr.size === 64 && arch.isFramePointer(fp.name) &&
      arch.isLinkRegister(lr.name)
    ) {
      jump.tailCall = true;
      return;
    }
  }
}

// AAPCS64 has no mandatory home area. A fresh entry frame stays private
// up to the first direct register-only call if no address was materialized.
export function markPrivateFrame(
  entry: IRBasicBlock | undefined,
  signature: (
    addr: number,
  ) => import("../r2/RadareInterface.ts").AnalyzedSignature | null | undefined,
) {
  if (!entry || entry.predecessors.size) return;
  const ops = entry.instructions;
  const first = ops[0];
  if (first?.mnemonic !== "sub" || first.unlifted?.length) return;
  const [allocation, extra] = instructionExprs(first);
  const stackPointer = (e: unknown) =>
    e instanceof RegisterExpression && e.register.name === "sp" &&
    e.register.size === 64 && !e.register.temporary;
  if (
    extra || !(allocation instanceof AssignExpression) ||
    !stackPointer(allocation.dst) ||
    !(allocation.src instanceof BinaryOpExpression) ||
    allocation.src.op !== "-" ||
    !stackPointer(allocation.src.left) ||
    !(allocation.src.right instanceof ConstantExpression)
  ) return;
  const bytes = Number(allocation.src.right.constant.value);
  if (
    !Number.isSafeInteger(bytes) || bytes <= 0 || bytes % 16 || bytes > 4095
  ) return;
  let stored = false;
  for (let i = 1; i < ops.length && i <= 32; i++) {
    const inst = ops[i];
    if (inst.unlifted?.length) return;
    if (inst.isCall()) {
      if (
        inst.mnemonic !== "bl" || !stored || instructionExprs(inst).some((e) =>
          !(e instanceof AssignExpression &&
            e.dst instanceof RegisterExpression &&
            e.src instanceof ConstantExpression &&
            /^(?:lr|x30|pc)$/.test(e.dst.register.name))
        ) ||
        inst.callTargetAddr === undefined || inst.conditionalCall ||
        inst.tailCall ||
        inst.callSummary?.variadic !== false ||
        inst.callSummary.attributes.interrupt
      ) {
        return;
      }
      const sig = signature(inst.callTargetAddr);
      if (
        sig?.reflowExactSignature && !sig.reflowInferredSignature &&
        !sig.goSignature &&
        sig.args && sig.argc === sig.args.length &&
        sig.args.every((arg) =>
          /^[xwds][0-7]$/.test(arg.cc ?? "")
        ) &&
        new Set(
            sig.args.map((a) => a.cc?.replace(/^w/, "x").replace(/^s/, "d")),
          ).size === sig.args.length
      ) {
        inst.privateFrameBytes = bytes;
      }
      return;
    }
    const effects = instructionExprs(inst);
    if (!effects.length || inst.isJump() || inst.isReturn()) return;
    for (const e of effects) {
      if (
        !(e instanceof AssignExpression) ||
        !(e.src instanceof ConstantExpression ||
          e.src instanceof RegisterExpression &&
            !/^(?:w?sp|fp|[xw]29)$/.test(e.src.register.name))
      ) return;
      if (e.dst instanceof RegisterExpression) {
        if (/^(?:w?sp|fp|[xw]29)$/.test(e.dst.register.name)) return;
      } else {
        const ref = memoryReference(e.dst);
        if (!ref || !fixedStorage(ref) || ref.base.name !== "sp") return;
        stored = true;
      }
    }
  }
}
