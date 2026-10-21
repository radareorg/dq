import {
  DelayedTransferAdapter,
  DelayedTransferFact,
} from "../analysis/DelayedControlFlow.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.ts";

/** radare2 mips_cs ES_TRAP_DS / ES_J_D protocol, not arbitrary token stripping. */
export const mipsDelayAdapter: DelayedTransferAdapter = {
  name: "mips-esil-delayed-transfer",
  recognizes: (op) => typeof op.esil === "string" && op.esil.startsWith("$ds,"),
  slotSizes: () => [4],
  decode(op, inst, arch, parser): DelayedTransferFact | undefined {
    if (op.size !== 4 || op.delay !== undefined && op.delay !== 1) {
      return undefined;
    }
    const tokens = op.esil!.split(",").map((token) => token.trim()).filter(
      Boolean,
    );
    if (
      tokens.length < 13 || tokens[0] !== "$ds" || tokens[1] !== "!" ||
      tokens[2] !== "!" || tokens[3] !== "?{" ||
      !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(tokens[4]) ||
      Number(tokens[4]) !== inst.addr ||
      tokens[5] !== "1" || tokens[6] !== "TRAP" || tokens[7] !== "BREAK" ||
      tokens[8] !== "}"
    ) return undefined;
    const body = tokens.slice(9);
    const targetIndex = body.indexOf("SETJT");
    if (
      targetIndex < 1 || body.lastIndexOf("SETJT") !== targetIndex ||
      body[targetIndex + 1] !== "1" || body[targetIndex + 2] !== "SETD" ||
      body.lastIndexOf("SETD") !== targetIndex + 2
    ) return undefined;
    body.splice(targetIndex, 3, arch.programCounterName(), "=");
    const lift = parser.liftAll(body.join(","), inst.addr);
    if (!lift.complete) return undefined;
    const transfer = lift.effects.at(-1);
    const conditional = transfer instanceof ConditionalEffectExpression
      ? transfer
      : undefined;
    const jump =
      conditional?.whenTrue.length === 1 && !conditional.whenFalse.length
        ? conditional.whenTrue[0]
        : transfer;
    if (
      !(jump instanceof AssignExpression) ||
      !(jump.dst instanceof RegisterExpression) ||
      !arch.isProgramCounter(jump.dst.register.name)
    ) return undefined;
    const direct = jump.src instanceof ConstantExpression &&
      typeof jump.src.constant.value === "number" &&
      Number.isSafeInteger(jump.src.constant.value);
    const returning = inst.isReturn() &&
      jump.src instanceof RegisterExpression &&
      arch.isLinkRegister(jump.src.register.name);
    const before = lift.effects.slice(0, -1);
    if (
      !(direct || returning) ||
      !(inst.isJump() || inst.isCall() || inst.isReturn()) ||
      conditional && inst.opcode !== IROpcode.CJmp ||
      direct && typeof (inst as any).jump === "number" &&
        (inst as any).jump !==
          (jump.src as ConstantExpression).constant.value ||
      !before.every((effect) =>
        effect instanceof AssignExpression &&
        effect.dst instanceof RegisterExpression &&
        arch.isLinkRegister(effect.dst.register.name)
      )
    ) return undefined;
    return {
      kind: inst.isCall() ? "call" : inst.isReturn() ? "return" : "branch",
      target: jump.src,
      predicate: conditional?.condition,
      before,
      slotSizes: [4],
      execution: "always",
      provenance: "r2-mips-esil-trap-ds/setjt/setd",
    };
  },
};
