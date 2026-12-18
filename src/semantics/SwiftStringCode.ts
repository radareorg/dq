import { instructionHasStateBarrier, type IRFunction } from "../ir/IR.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";

export type StringImage = Pick<
  Radare2Interface,
  | "getOpsAt"
  | "getMangledName"
  | "getMangledNames"
  | "getNameAt"
  | "readReadOnlyBytes"
  | "getFunctionSignature"
>;
export type Code = readonly InstructionInfo[];

export interface StringResults {
  keys: string[];
  // A bigint is an Int result. A string names a verified enum case.
  values: (bigint | string)[];
  miss: bigint | string | null;
  guard?: { call: number; expected: bigint; miss: bigint };
}

export const findCase =
  "$ss21_findStringSwitchCase5cases6stringSiSays06StaticB0VG_SStF";
export const compareStrings =
  "$ss27_stringCompareWithSmolCheck__9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF";

function symbol(image: StringImage, addr: number) {
  if ((image.getMangledNames?.(addr)?.length ?? 0) > 1) return;
  return image.getMangledName?.(addr)?.replace(/^_/, "");
}

export function stringImport(
  image: StringImage,
  op: InstructionInfo | undefined,
) {
  if (
    op?.mnemonic !== "bl" || op.type !== "call" || !op.jump ||
    op.fail !== op.addr + 4
  ) return;
  const name = image.getNameAt?.(op.jump);
  if (!name?.startsWith("sym.imp.")) return;
  const mangled = symbol(image, op.jump);
  if (mangled) {
    if (!image.getFunctionSignature?.(op.jump)?.reflowExactSignature) {
      return mangled;
    }
    return;
  }
  if (
    name === "sym.imp.swift_bridgeObjectRetain" ||
    name === "sym.imp.swift_bridgeObjectRelease"
  ) {
    return name.slice(8);
  }
}

// Read the original opcodes: JSON numeric operands can round 64-bit String
// words, and display disassembly substitutes names for literal addresses.
// Require the decoded slice to match every IR block and transfer.
export function swiftStringCode(
  fn: IRFunction,
  image: StringImage,
  initializer: boolean,
) {
  const blocks = [...fn.basicBlocks.values()].sort((a, b) => a.addr - b.addr);
  const items = blocks.flatMap((b) => b.instructions);
  if (
    !items.length || items.length > 512 || blocks[0] !== fn.entryBlock ||
    fn.exceptionHandlers.length || fn.diagnostics.length ||
    !initializer && !items.some((i) => i.isCall()) ||
    blocks.some((b) =>
      !b.instructions.length || b.switchOp ||
      b.addr !== b.instructions[0].addr ||
      b.instructions.slice(0, -1).some((i) => i.isJump() || i.isReturn())
    )
  ) return;
  const ops = image.getOpsAt?.(fn.addr, items.length);
  if (
    !ops || ops.length !== items.length || items.some((i, j) => {
      const o = ops[j];
      return o.addr !== fn.addr + 4 * j || o.size !== 4 || !o.opcode ||
        o.addr !== i.addr || i.endAddr !== o.addr + 4 ||
        i.bytes && i.bytes !== o.bytes || i.unlifted?.length ||
        i.sourceStatement || i.sourceReturn ||
        i.sourceCondition ||
        i.isCall() !== (o.type === "call") ||
        i.isReturn() !== (o.mnemonic === "ret") ||
        i.isJump() !== (o.type === "jmp" || o.type === "cjmp") ||
        i.isCall() && (i.conditionalCall || i.callTargetAddr !== o.jump) ||
        i.isJump() && (i.jump !== o.jump || i.fail !== o.fail);
    })
  ) return;
  // A public init can be a single tail branch to its specialization with
  // the unused metatype argument removed. Verify that exact specialization.
  if (
    initializer && ops.length === 1 && ops[0].mnemonic === "b" && ops[0].jump
  ) {
    const target = ops[0].jump, name = symbol(image, fn.addr);
    if (
      !name || fn.entryBlock.successors.size || !fn.attributes.thunk ||
      !items[0].isJump() || items[0].mnemonic !== "b" ||
      fn.summary?.forwardTarget?.address !== target || fn.summary.variadic ||
      symbol(image, target) !== name + "Tf4nd_n" ||
      image.getFunctionSignature?.(target)?.reflowExactSignature
    ) return;
    const body = image.getOpsAt?.(target, 32);
    if (!body) return;
    const end = body.findIndex((o) => o.mnemonic === "ret");
    const result = body.slice(0, end + 1);
    if (
      end < 0 ||
      result.some((o, j) =>
        !o.opcode || o.addr !== target + 4 * j || o.size !== 4
      )
    ) return;
    return result;
  }
  if (items.some(instructionHasStateBarrier)) return;
  for (const block of blocks) {
    const last = block.instructions.at(-1)!;
    const edges = last.isReturn()
      ? []
      : last.isJump()
      ? [last.jump, ...last.fail === undefined ? [] : [last.fail]]
      : [last.endAddr];
    if (
      block.successors.size !== edges.length ||
      edges.some((a) =>
        a === undefined || ![...block.successors].some((b) => b.addr === a)
      )
    ) return;
  }
  return ops;
}

export function stringFrame(ops: Code) {
  return ops[0]?.opcode === "stp x20, x19, [sp, -0x20]!" &&
    ops[1]?.opcode === "stp x29, x30, [sp, 0x10]" &&
    ops[2]?.opcode === "add x29, sp, 0x10";
}

export function stringReturn(ops: Code, i: number) {
  return ops[i]?.opcode === "ldp x29, x30, [sp, 0x10]" &&
    ops[i + 1]?.opcode === "ldp x20, x19, [sp], 0x20" &&
    ops[i + 2]?.opcode === "ret";
}
