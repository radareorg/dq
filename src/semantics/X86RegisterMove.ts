import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import { registerSlice } from "../ir/Storage.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

// ESIL reads an exact register view, but a source variable normally names
// its whole storage. Make the extraction explicit before aliases disappear.
export function expandZeroExtendingMove(
  arch: ArchModel,
  effect: IRExpression,
): void {
  if (
    !(effect instanceof AssignExpression) ||
    !(effect.dst instanceof RegisterExpression) ||
    !(effect.src instanceof RegisterExpression)
  ) return;
  const src = effect.src.register;
  const dst = effect.dst.register;
  const bits = arch.registerBitWidth(src.name);
  if ((bits !== 8 && bits !== 16) || bits >= dst.size || src.temporary) return;

  let parent = src.name;
  for (const view of arch.registerViews(src.name)) {
    const width = arch.registerBitWidth(view);
    if (
      width > arch.registerBitWidth(parent) && width <= 64 &&
      arch.registerBitOffset(src.name, view) !== undefined
    ) parent = view;
  }
  const slice = registerSlice(arch, src.name, parent);
  if (!slice) return;
  const width = arch.registerBitWidth(parent);
  const container = new RegisterExpression(new IRRegister(parent, width));
  const immediate = (n: number) =>
    new ConstantExpression(new IRConstant(n, width));
  const value = slice.shift === 0n ? container : new BinaryOpExpression(
    BinaryOperator.UShr,
    container,
    immediate(Number(slice.shift)),
    integerSemantics(width),
  );
  effect.src = new BinaryOpExpression(
    BinaryOperator.And,
    value,
    immediate(Number(slice.mask)),
    integerSemantics(dst.size),
  );
}
