import { registerDefinitionBefore } from "../analysis/RegisterInputs.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { conditionCodeFact, flagComparison } from "../arch/Instructions.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalExpression,
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IRConstant,
  type IRExpression,
  type IRFunction,
  IROpcode,
  IRRegister,
  memoryBitWidth,
  MemoryExpression,
  operandLiteral,
  RegisterExpression,
} from "../ir/IR.ts";
import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

function upperBound(
  block: IRBasicBlock,
  at: number,
  index: IRRegister,
  arch: ArchModel,
) {
  const def = registerDefinitionBefore(
    block.instructions,
    at,
    index.name,
    arch,
  );
  if (def !== undefined) {
    if (
      def?.src instanceof BinaryOpExpression && def.src.op === "&" &&
      def.src.right instanceof ConstantExpression
    ) return Number(def.src.right.constant.value);
    return;
  }
  if (block.predecessors.size !== 1) return;
  const [parent] = block.predecessors;
  const jump = parent.instructions.at(-1), cmp = parent.instructions.at(-2);
  if (
    !jump || !cmp || jump.opcode !== IROpcode.CJmp ||
    jump.fail !== block.addr ||
    jump.jump === block.addr || parent.successors.size !== 2 ||
    cmp.mnemonic !== "cmp" ||
    cmp.unlifted?.length || jump.unlifted?.length
  ) return;
  const code = conditionCodeFact(jump.mnemonic ?? "");
  const pair = flagComparison(cmp);
  if (
    code?.kind !== "unsigned" || !pair || !(pair[0] instanceof IRRegister) ||
    pair[0].name !== index.name || pair[0].size !== index.size
  ) return;
  const limit = Number(operandLiteral(pair[1]));
  return code.op === ">" ? limit : code.op === ">=" ? limit - 1 : undefined;
}

// Fold only when the index is bounded at this use and every reachable
// pointer and its NUL-terminated string reside in immutable storage.
export function recoverStringPointerTables(
  fn: IRFunction,
  arch: ArchModel,
  r2: Radare2Interface,
) {
  if (!r2.readReadOnlyBytes || !r2.getStringAt) return;
  for (const block of fn.basicBlocks.values()) {
    for (const [at, op] of block.instructions.entries()) {
      const e = op.expr;
      if (
        !(e instanceof AssignExpression &&
          e.dst instanceof RegisterExpression &&
          e.src instanceof MemoryExpression) ||
        instructionExprs(op).length !== 1 ||
        op.opcode !== IROpcode.Assign || op.unlifted?.length
      ) {
        continue;
      }
      const ref = e.src.memref, index = ref.index, width = ref.scale;
      if (
        !ref.base || !index || index.entry || index.temporary ||
        index.readAt !== undefined ||
        ref.base.entry || ref.base.readAt !== undefined ||
        ref.hardwareRegister || ref.addressMask !== undefined ||
        ![4, 8].includes(width) || memoryBitWidth(ref) !== width * 8 ||
        ref.address.unit !== "bytes" ||
        ref.address.bits !== width * 8 || e.dst.register.size !== width * 8
      ) continue;
      const base = registerDefinitionBefore(
        block.instructions,
        at,
        ref.base.name,
        arch,
      )?.src;
      if (!(base instanceof ConstantExpression)) continue;
      const upper = upperBound(block, at, index, arch);
      if (
        !Number.isSafeInteger(upper) || upper === undefined || upper < 1 ||
        upper > 15
      ) continue;
      const addr = Number(base.constant.value) + ref.offset;
      const order = r2.getByteOrder?.();
      if (
        !order || !Number.isSafeInteger(addr) || addr < 0 || addr % width
      ) continue;
      const bytes = r2.readReadOnlyBytes(addr, (upper + 1) * width);
      if (bytes?.length !== (upper + 1) * width) continue;
      let result: IRExpression | undefined;
      for (let i = upper; i >= 0; i--) {
        const pointer = Number(
          integerFromBytes(
            bytes,
            i * width,
            integerSemantics(width * 8),
            order === "little",
          ),
        );
        if (!Number.isSafeInteger(pointer) || !pointer) {
          result = undefined;
          break;
        }
        const str = r2.getStringAt(pointer);
        if (
          !str || str.offset !== pointer ||
          !/^[\x20-\x7e]{1,256}$/.test(str.string)
        ) {
          result = undefined;
          break;
        }
        const text = r2.readReadOnlyBytes(pointer, str.string.length + 1);
        if (
          !text || text.length !== str.string.length + 1 || text.at(-1) !== 0 ||
          text.some((c, j) =>
            j < str.string.length && c !== str.string.charCodeAt(j)
          )
        ) {
          result = undefined;
          break;
        }
        const literal = new IRConstant(pointer, width * 8);
        literal.resolvedString = str.string;
        const value = new ConstantExpression(literal);
        result = result
          ? new ConditionalExpression(
            new BinaryOpExpression(
              "==",
              new RegisterExpression(index),
              new ConstantExpression(new IRConstant(i, index.size)),
            ),
            value,
            result,
          )
          : value;
      }
      if (result) e.src = result;
    }
  }
}
