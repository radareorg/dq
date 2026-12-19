import { ArchModel } from "../arch/ArchUtils.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRExpression,
  IRFunction,
  MemoryExpression,
  RegisterExpression,
  walkIR,
  walkIRExpression,
} from "../ir/IR.ts";
import {
  type Snapshot,
  visitSnapshotValues,
} from "../passes/ReachingDefsPass.ts";

/** Recover byte-address values from proven function-entry pointer parameters. */
export function recoverAddressSemantics(
  fn: IRFunction,
  arch: ArchModel,
  snapshots: ReadonlyMap<number, Snapshot>,
): void {
  const pointerInputs = fn.args.filter((argument) =>
    argument.ref && argument.type.isPointer
  );
  const visited = new WeakSet<IRExpression>();
  const mark = (expression: IRExpression): void => {
    if (visited.has(expression)) return;
    visited.add(expression);
    if (
      expression instanceof RegisterExpression &&
      (arch.isStackBase(expression.register.name) ||
        expression.register.entry &&
          pointerInputs.some((argument) =>
            typeof argument.ref === "string" &&
            // The input location holds the address. Its pointee may be a byte.
            expression.register.size === arch.registerBitWidth(argument.ref) &&
            arch.sameRegister(argument.ref, expression.register.name)
          ))
    ) {
      expression.address = { bits: expression.register.size, unit: "bytes" };
    } else if (
      expression instanceof MemoryExpression &&
      expression.memref.typeInfo?.isPointer
    ) {
      expression.address = expression.memref.address;
    } else if (expression instanceof BinaryOpExpression) {
      mark(expression.left);
      mark(expression.right);
      const left = expression.left.address, right = expression.right.address;
      if (
        (expression.op === "+" && !!left !== !!right) ||
        expression.op === "-" && left && !right
      ) {
        expression.address = left ?? right;
      }
      if (expression.op === "&") {
        const value = left ? expression.left : expression.right;
        const mask = left ? expression.right : expression.left;
        if (
          value.address && mask instanceof ConstantExpression &&
          (BigInt(mask.constant.value) &
              ((1n << BigInt(value.address.bits)) - 1n)) ===
            ((1n << BigInt(value.address.bits)) - 1n)
        ) {
          expression.address = value.address;
        }
      }
    }
  };
  const visitor = { visitExpression: mark };
  walkIR(fn, visitor);
  visitSnapshotValues(snapshots, (value) => {
    if (!visited.has(value)) walkIRExpression(value, visitor);
  });
}
