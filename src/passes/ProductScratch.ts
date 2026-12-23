import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRFunction,
  IRInstruction,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.ts";
import { scratchDead } from "../ir/Scratch.ts";

// A wide multiply can write an ABI argument register and then inspect a
// narrow alias to compute the quotient. Hosts may report both as inputs.
// Consider only trailing, unnamed positions of an inferred leaf signature.
export function discardProductScratch(fn: IRFunction, arch: ArchModel) {
  const entry = fn.entryBlock;
  if (
    !entry || fn.basicBlocks.size !== 1 || entry.predecessors.size ||
    entry.instructions.some((i) => i.isCall() || i.tailCall)
  ) return;
  const regs = arch.getArgumentRegisters();
  while (fn.args.length) {
    const arg = fn.args.at(-1)!, ref = arg.ref;
    if (
      typeof ref !== "string" || arg.name !== "arg" + fn.args.length ||
      !arch.sameRegister(regs[fn.args.length - 1], ref)
    ) break;
    const found = entry.instructions.some((inst, index) => {
      if (
        inst.unlifted?.length || inst.sourceStatement !== undefined ||
        instructionHasStateBarrier(inst) || inst.flagResult ||
        inst.opcode === IROpcode.Cmov || inst.isJump()
      ) return false;
      const effects = instructionExprs(inst);
      const at = effects.findIndex((effect) =>
        effect instanceof AssignExpression &&
        effect.dst instanceof RegisterExpression &&
        arch.registerWriteCovers(effect.dst.register.name, ref) &&
        effect.src instanceof BinaryOpExpression && effect.src.op === "*" &&
        !effect.src.floating &&
        (effect.src.left instanceof ConstantExpression ||
          effect.src.right instanceof ConstantExpression)
      );
      if (at < 0) return false;
      // ESIL flag temporaries after the product read the new value. The
      // prefix through the write must be independent of the old one.
      const write = new IRInstruction(inst.addr, inst.endAddr, IROpcode.Assign);
      write.exprs = effects.slice(0, at + 1);
      return scratchDead(arch, [ref], [
        ...entry.instructions.slice(0, index),
        write,
      ]);
    });
    if (!found) break;
    fn.args.pop();
    fn.localVarFacts = fn.localVarFacts.filter((v) =>
      v.kind !== "arg" || v.name !== arg.name
    );
  }
}
