import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  someRegisterWrite,
} from "../ir/IR.ts";

// A narrow test in a caller cannot clear upper bits. A narrow write in
// the callee can, if it defines the entire ABI register on every exit.
// Inspect the original operand as ESIL may already spell eax as rax.
export function returnsZeroExtended(
  fn: IRFunction,
  arch: ArchModel,
  storage: string,
  bits: number,
): boolean {
  if (
    fn.entryBlock?.addr !== fn.addr || fn.exceptionHandlers.length ||
    fn.observableRegisters || fn.callsPreserveRegisters ||
    fn.attributes.interrupt || fn.attributes.thunk || fn.attributes.noreturn ||
    fn.returnRegister && !arch.sameRegister(fn.returnRegister, storage) ||
    bits >= arch.registerBitWidth(storage)
  ) return false;
  const pending: IRBasicBlock[] = [];
  for (const block of fn.basicBlocks.values()) {
    const last = block.instructions.at(-1);
    if (
      !last ||
      block.instructions.some((op, i, ops) =>
        op.addr !== (i ? ops[i - 1].endAddr : block.addr) ||
        op.endAddr <= op.addr || op.delaySlots || op.tailCall ||
        op.unlifted?.length ||
        op.sourceStatement !== undefined || op.sourceReturn !== undefined ||
        op !== last && (op.isJump() || op.isReturn())
      )
    ) return false;
    if (last.isReturn()) {
      if (block.successors.size || last.mnemonic !== "ret") return false;
      pending.push(block);
      continue;
    }
    const targets = last.opcode === IROpcode.CJmp
      ? [last.jump, last.fail ?? last.endAddr]
      : [last.isJump() ? last.jump : last.endAddr];
    if (
      new Set(targets).size !== targets.length ||
      targets.length !== block.successors.size || targets.some((addr) => {
        const next = addr === undefined ? undefined : fn.basicBlocks.get(addr);
        return !next || !block.successors.has(next) ||
          !next.predecessors.has(block);
      })
    ) return false;
  }
  if (!pending.length) return false;
  const aliases = arch.registerViews(storage);
  const seen = new Set<IRBasicBlock>();
  let proved = false;
  paths: while (pending.length) {
    const block = pending.pop()!;
    if (seen.has(block)) continue;
    seen.add(block);
    for (let i = block.instructions.length - 1; i >= 0; i--) {
      const op = block.instructions[i];
      if (op.isCall() || instructionHasStateBarrier(op)) return false;
      const writes = someRegisterWrite(op, (name) => aliases.has(name));
      if (!writes) {
        if (
          op.isReturn() || op.isJump() || op.opcode === IROpcode.Cmp ||
          op.opcode === IROpcode.Nop
        ) continue;
        return false;
      }
      const dst = op.operands[0];
      if (
        !(dst instanceof IRRegister) || dst.size !== bits ||
        arch.registerBitWidth(dst.name) !== bits ||
        !arch.registerWriteDefines(dst.name, storage) ||
        !/^(?:mov|movzx|movsx|movz|ldr|add|sub|and|or|xor|eor|orr)$/.test(
          op.mnemonic ?? "",
        )
      ) return false;
      let resultWrite = false;
      for (const effect of instructionExprs(op)) {
        if (
          !(effect instanceof AssignExpression &&
            effect.dst instanceof RegisterExpression)
        ) return false;
        const name = effect.dst.register.name;
        if (arch.isFlagRegister(name)) continue;
        if (
          resultWrite || !arch.sameRegister(name, storage) ||
          arch.registerBitWidth(name) < bits
        ) return false;
        resultWrite = true;
      }
      if (!resultWrite) return false;
      proved = true;
      continue paths;
    }
    if (block === fn.entryBlock || !block.predecessors.size) return false;
    for (const prev of block.predecessors) pending.push(prev);
  }
  return proved;
}
