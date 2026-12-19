import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRExpression,
  IRInstruction,
  RegisterExpression,
  SystemEffectExpression,
  UnaryOpExpression,
  UnimplementedExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { sameIRValue } from "../ir/ValueEquality.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";
import type { EsilParser } from "../r2/esil.ts";

/** Match predicate_expr's flag combinations, including composite signed tests. */
function isPredicate(expr: IRExpression, reads?: string[]): boolean {
  if (expr instanceof RegisterExpression) {
    const { name, size } = expr.register;
    return size === 1 && name !== "done" && (!reads || reads.includes(name));
  }
  if (expr instanceof UnaryOpExpression && expr.op === "!") {
    return isPredicate(expr.operand, reads);
  }
  return expr instanceof BinaryOpExpression &&
    (expr.op === "^" || expr.op === "|") &&
    isPredicate(expr.left, reads) && isPredicate(expr.right, reads);
}

/** amducode uses separate one-bit GPRs for each flag and for completion. */
export function amdStatus(profile: ArchModel, sizes: Map<string, number>) {
  const flags = new Set<string>();
  for (const [name, bits] of sizes) {
    if (bits === 1 && name !== "done") flags.add(name);
  }
  return {
    flags,
    mayOverlap(a: string, b: string) {
      return !profile.registerBank(a) || !profile.registerBank(b) ||
        profile.overlappingRegisters(a).has(b);
    },
  };
}

/** alu_expr takes the top bit of (b & ~a) | ((b | ~a) & (a - b)).
 * This is unsigned borrow only when the very same inputs were subtracted.
 * A third input (SBB), a different mask or a different bit must stay explicit. */
export function simplifyAmdBorrow(effect: IRExpression): void {
  if (
    !(effect instanceof AssignExpression &&
      effect.dst instanceof RegisterExpression &&
      effect.dst.register.size === 1)
  ) return;
  const binary = (expr: IRExpression | undefined, op: Op) =>
    expr instanceof BinaryOpExpression && expr.op === op && !expr.floating
      ? expr
      : undefined;
  const bit = binary(effect.src, Op.And);
  if (
    !(bit?.left instanceof ConstantExpression && bit.left.constant.value === 1)
  ) return;
  const shift = binary(bit.right, Op.Shr);
  if (!(shift?.right instanceof ConstantExpression)) return;
  const width = Number(shift.right.constant.value) + 1;
  if (![8, 16, 32, 64].includes(width)) return;
  const sum = binary(shift.left, Op.Or);
  const generate = binary(sum?.left, Op.And);
  const propagate = binary(sum?.right, Op.And);
  const complement = binary(generate?.right, Op.Xor);
  const either = binary(propagate?.left, Op.Or);
  const diff = binary(propagate?.right, Op.Sub);
  if (
    !generate || !either || !diff ||
    !(complement?.left instanceof ConstantExpression)
  ) return;
  const mask = complement.left;
  const limit = (1n << BigInt(width)) - 1n;
  if (
    BigInt.asUintN(64, BigInt(mask.constant.value)) !== limit ||
    !(diff.left instanceof RegisterExpression) ||
    !(diff.right instanceof RegisterExpression ||
      diff.right instanceof ConstantExpression) ||
    !sameIRValue(diff.left, complement.right) ||
    !sameIRValue(diff.right, generate.left) ||
    !sameIRValue(either.left, generate.left) ||
    !sameIRValue(either.right, complement)
  ) return;
  const unsigned = integerSemantics(64);
  const narrow = (value: IRExpression) =>
    width === 64 || (value instanceof ConstantExpression &&
        BigInt.asUintN(64, BigInt(value.constant.value)) <= limit)
      ? value
      : new BinaryOpExpression(Op.And, value, mask, unsigned);
  effect.src = new BinaryOpExpression(
    Op.Lt,
    narrow(diff.left),
    narrow(diff.right),
    unsigned,
  );
}

/** The decoder models a sequential patch. ROM microaddresses have no
 * corresponding PC in the patch. BREAK itself only stops ESIL evaluation. */
export function amdControl(
  op: InstructionInfo,
  inst: IRInstruction,
  parser: EsilParser,
): IRExpression | undefined {
  const details = op.opex;
  const esil = op.esil?.replace(/\s/g, "") ?? "";
  if (details?.modeled === false) {
    const raw = details.raw && /^0x[\da-f]+$/i.test(details.raw)
      ? details.raw
      : op.bytes;
    const id = op.id === undefined ? "" : ` id ${op.id}`;
    return new UnimplementedExpression(
      `unmodeled AMD micro-op at 0x${inst.addr.toString(16)}${id}${
        raw ? " (" + raw + ")" : ""
      }`,
    );
  }
  const writesOnly = (name: string) =>
    !op.regs_write ||
    (op.regs_write.length === 1 && op.regs_write[0] === name);
  if (op.type === "trap") {
    return details?.modeled && inst.mnemonic === "crash" && esil === "0,10,TRAP"
      ? new SystemEffectExpression("control", "trap", [])
      : new UnknownEffectExpression("unverified AMD trap", [], op.esil);
  }
  if (op.type === "ret" && inst.mnemonic === "sw_complete") {
    return details?.modeled && writesOnly("done") && esil === "1,done,=,BREAK"
      ? new SystemEffectExpression("amducode", "complete", "all")
      : new UnknownEffectExpression("unverified AMD completion", [], op.esil);
  }
  if (op.type !== "ujmp" && op.type !== "ucjmp") return;
  const conditional = op.type === "ucjmp";
  const target = details?.microaddr;
  const invalid = () =>
    new UnknownEffectExpression("unverified AMD ROM transfer", [], op.esil);
  if (
    !details?.modeled || !details.external || target === undefined ||
    !Number.isSafeInteger(target) || target < 0 || target > 0x1fff ||
    inst.jump !== undefined || (op.val !== undefined && op.val !== target) ||
    !writesOnly("rom") ||
    details.operands?.some((operand) =>
      operand.type === "imm" && Number(operand.value) !== target
    ) ||
    (conditional && inst.fail !== inst.endAddr) ||
    (!conditional && inst.fail !== undefined)
  ) return invalid();

  const tokens = esil.split(",");
  const guard = tokens.indexOf("?{");
  if (conditional && (guard < 1 || tokens.pop() !== "}")) return invalid();
  const body = tokens.slice(conditional ? guard + 1 : 0);
  if (
    body.length !== 4 || !/^(?:0x[\da-f]+|\d+)$/i.test(body[0]) ||
    body[1] !== "rom" || body[2] !== "=" || body[3] !== "BREAK"
  ) return invalid();
  const lift = parser.liftAll(esil, inst.addr);
  if (!lift.complete || lift.effects.length !== 1) return invalid();
  const effect = lift.effects[0];
  const branch = effect instanceof ConditionalEffectExpression
    ? effect
    : undefined;
  if (
    conditional !== !!branch ||
    (branch && (branch.whenTrue.length !== 1 || branch.whenFalse.length ||
      !isPredicate(branch.condition, op.regs_read)))
  ) return invalid();
  const write = branch ? branch.whenTrue[0] : effect;
  if (
    !(write instanceof AssignExpression &&
      write.dst instanceof RegisterExpression &&
      write.dst.register.name === "rom" &&
      write.src instanceof ConstantExpression &&
      write.src.constant.value === target)
  ) return invalid();
  write.src.constant.integerFormat = { base: 16, bits: 64, literal: true };
  const exit = new SystemEffectExpression("amducode", "rom-jump", "all", [
    write.src,
  ]);
  return branch
    ? new ConditionalEffectExpression(branch.condition, [exit])
    : exit;
}
