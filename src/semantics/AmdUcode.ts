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
