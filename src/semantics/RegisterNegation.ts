import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  RegisterExpression,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";

// Some ESIL backends lower NEG to (x ^ mask) + 1 and rely on the
// register write for truncation. Preserve that boundary before a wider
// storage alias replaces the destination, especially for negating zero.
export function recoverRegisterNegation(effect: IRExpression) {
  if (
    !(effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression)
  ) return;
  const reg = effect.dst.register, bits = reg.size;
  if ((bits !== 32 && bits !== 64) || reg.temporary) return;
  function split(e: IRExpression, op: string, literal: bigint) {
    if (!(e instanceof BinaryOpExpression) || e.op !== op || e.floating) return;
    for (const [x, y] of [[e.left, e.right], [e.right, e.left]]) {
      if (
        x instanceof ConstantExpression &&
        exactInteger(x.constant.value) === literal
      ) return y;
    }
  }
  const complement = split(effect.src, "+", 1n);
  if (!complement) return;
  const value = split(complement, "^", (1n << BigInt(bits)) - 1n);
  if (
    !(value instanceof RegisterExpression) ||
    value.register.name !== reg.name ||
    value.register.size !== bits || value.register.temporary
  ) return;
  effect.src = new UnaryOpExpression("-", value, integerSemantics(bits));
}
