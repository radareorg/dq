import { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  IRExpression,
  IRFunction,
  MemoryExpression,
  RegisterExpression,
  SystemEffectExpression,
  temporaryRegisters,
} from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { ReachingDefsPass } from "../passes/ReachingDefsPass.ts";

/** A return opcode is an indirect transfer when its destination was replaced. */
export function recoverRegisterReturns(fn: IRFunction, arch: ArchModel): void {
  const registerTarget = (
    expression: IRExpression,
  ): RegisterExpression | undefined => {
    if (expression instanceof RegisterExpression) return expression;
    if (
      expression instanceof BinaryOpExpression && expression.op === "&" &&
      expression.left instanceof RegisterExpression &&
      expression.right instanceof ConstantExpression
    ) return expression.left;
    return undefined;
  };
  const instructions = [...fn.basicBlocks.values()].flatMap((block) =>
    block.instructions
  );
  for (const inst of instructions) {
    if (
      inst.isReturn() && inst.returnAddressRegister &&
      inst.expr instanceof AssignExpression &&
      inst.expr.src instanceof ConstantExpression
    ) {
      inst.expr = new SystemEffectExpression(
        "control",
        "indirect-jump",
        "all",
        [inst.expr.src],
      );
      inst.exprs = undefined;
    }
  }
  const returns = instructions.filter((inst) =>
    inst.isReturn() &&
    inst.expr instanceof AssignExpression &&
    inst.expr.dst instanceof RegisterExpression &&
    arch.isProgramCounter(inst.expr.dst.register.name) &&
    registerTarget(inst.expr.src) !== undefined
  );
  if (!returns.length) return;
  const targets = returns.map((inst) =>
    registerTarget((inst.expr as AssignExpression).src)!
  );
  // Ordinary untouched link returns need no extra dataflow analysis.
  if (
    targets.every((target) => arch.isLinkRegister(target.register.name)) &&
    !instructions.some((inst) =>
      instructionExprs(inst).some((effect) =>
        effect instanceof AssignExpression &&
        effect.dst instanceof RegisterExpression &&
        targets.some((target) =>
          arch.sameRegister(
            (effect.dst as RegisterExpression).register.name,
            target.register.name,
          )
        )
      )
    )
  ) return;
  arch.setTemporaryRegisters(temporaryRegisters(fn));
  const snapshots = new ReachingDefsPass(arch, true).analyze(fn);
  const unwrap = (expression: IRExpression, width: number): IRExpression => {
    if (
      expression instanceof BinaryOpExpression && expression.op === "&" &&
      expression.right instanceof ConstantExpression &&
      exactInteger(expression.right.constant.value) ===
        (1n << BigInt(width)) - 1n
    ) {
      return unwrap(expression.left, width);
    }
    return expression;
  };
  for (const inst of returns) {
    const transferTarget = (inst.expr as AssignExpression).src;
    const target = registerTarget(transferTarget)!;
    const known = snapshots.get(inst.addr)?.regs.get(
      arch.canonicalRegister(target.register.name) ?? target.register.name,
    );
    let value = known ? unwrap(known, target.register.size) : target;
    if (inst.returnAddressBias) {
      if (
        !(value instanceof BinaryOpExpression) || value.op !== "+" ||
        !(value.right instanceof ConstantExpression) ||
        exactInteger(value.right.constant.value) !==
          BigInt(inst.returnAddressBias)
      ) continue;
      value = unwrap(value.left, target.register.size);
    }
    const entryLink = value instanceof RegisterExpression &&
      value.register.entry &&
      (arch.isLinkRegister(value.register.name) ||
        arch.sameRegister(value.register.name, inst.returnAddressRegister));
    const stackRestore = value instanceof MemoryExpression &&
      value.memref.base &&
      arch.isStackBase(value.memref.base.name) && !value.memref.index &&
      value.memref.addressMask === undefined;
    if (entryLink || stackRestore) continue;
    inst.expr = new SystemEffectExpression("control", "indirect-jump", "all", [
      transferTarget,
    ]);
    inst.exprs = undefined;
  }
}
