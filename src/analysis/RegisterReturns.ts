import { snapshotBefore } from "../passes/DefinitionState.ts";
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
import {
  holdsEntryRegister,
  ReachingDefsPass,
  type Snapshot,
} from "../passes/ReachingDefsPass.ts";

/** Return-address ESIL may mask the register before writing the PC. */
export function returnTargetRegister(
  expression: IRExpression,
): RegisterExpression | undefined {
  if (expression instanceof RegisterExpression) return expression;
  if (
    expression instanceof BinaryOpExpression && expression.op === "&" &&
    expression.left instanceof RegisterExpression &&
    expression.right instanceof ConstantExpression
  ) return expression.left;
}

/** A return opcode is an indirect transfer when its destination was replaced. */
export function recoverRegisterReturns(fn: IRFunction, arch: ArchModel): void {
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
    returnTargetRegister(inst.expr.src) !== undefined
  );
  if (!returns.length) return;
  const targets = returns.map((inst) =>
    returnTargetRegister((inst.expr as AssignExpression).src)!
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
  const exits = new Map<number, Snapshot>();
  const snapshots = new ReachingDefsPass(arch, true).analyze(fn, exits);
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
    const target = returnTargetRegister(transferTarget)!;
    const name = target.register.name;
    const key = arch.canonicalRegister(name) ?? name;
    const known = snapshotBefore(snapshots, inst)?.regs.get(key);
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
    const ordinary = (value: IRExpression): boolean => {
      if (value instanceof RegisterExpression) {
        return value.register.entry === true &&
          (arch.isLinkRegister(value.register.name) ||
            arch.sameRegister(value.register.name, inst.returnAddressRegister));
      }
      return value instanceof MemoryExpression && !!value.memref.base &&
        arch.isStackBase(value.memref.base.name) && !value.memref.index &&
        value.memref.addressMask === undefined;
    };
    if (ordinary(value)) continue;
    if (!known && !inst.returnAddressBias && arch.isLinkRegister(name)) {
      // An untouched link and an epilogue restore disagree as values at a
      // join, but both are ordinary ABI returns. Check each incoming edge
      // when the return is the first instruction after the join.
      const block = fn.basicBlocks.get(inst.addr);
      if (
        block?.instructions[0] === inst && block.addr !== fn.addr &&
        block.predecessors.size > 1 &&
        [...block.predecessors].every((pred) => {
          const regs = exits.get(pred.addr)?.regs;
          const incoming = regs?.get(key);
          return incoming
            ? ordinary(unwrap(incoming, target.register.size))
            : holdsEntryRegister(regs, name, arch);
        })
      ) continue;
    }
    inst.expr = new SystemEffectExpression("control", "indirect-jump", "all", [
      transferTarget,
    ]);
    inst.exprs = undefined;
  }
}
