import type { ir, ScriptAPI } from "../../src/api/index.ts";

declare const pdq: ScriptAPI;

// Keep the original divisors, then consult the engine's incoming register facts.
// Both hooks only read, so built-in recovery stays enabled.
const divisions: {
  address: number;
  operation: string;
  divisor: ir.IRExpression;
}[] = [];
const findings: { address: string; operation: string }[] = [];
pdq.on("ir", ({ ir: fn }) => {
  const { Div, SDiv, Mod, SMod } = pdq.ir.BinaryOperator;
  const operators: readonly string[] = [Div, SDiv, Mod, SMod];
  let address = 0;
  let modeled = false;
  pdq.ir.walkIR(fn, {
    visitInstruction(inst) {
      address = inst.addr;
      modeled = !pdq.ir.instructionHasUnknownEffect(inst);
    },
    visitExpression(expr) {
      if (
        modeled && expr instanceof pdq.ir.BinaryOpExpression &&
        operators.includes(expr.op)
      ) {
        divisions.push({
          address,
          operation: expr.op === Div || expr.op === SDiv
            ? "division"
            : "remainder",
          divisor: expr.right,
        });
      }
    },
  });
}, { readOnly: true });
pdq.on("ast", ({ snapshots, r2 }) => {
  const arch = pdq.ArchModel.fromRadare2(r2);
  function isZero(
    expr: ir.IRExpression,
    regs?: ReadonlyMap<string, ir.IRExpression | null>,
  ): boolean {
    if (expr instanceof pdq.ir.ConstantExpression) {
      return expr.constant.value === 0 || expr.constant.value === 0n;
    }
    if (expr instanceof pdq.ir.RegisterExpression) {
      const reg = expr.register;
      if (arch.isZeroRegister(reg.name)) return true;
      if (reg.entry || reg.readAt !== undefined) return false;
      const known = regs?.get(arch.canonicalRegister(reg.name) ?? reg.name);
      // Snapshot values are frozen: do not resolve their register reads again.
      return known != null && isZero(known);
    }
    return expr instanceof pdq.ir.BinaryOpExpression &&
      expr.op === pdq.ir.BinaryOperator.SignExt && isZero(expr.left, regs);
  }
  const seen = new Set<string>();
  for (const { address, operation, divisor } of divisions) {
    const key = `${address}:${operation}`;
    if (!seen.has(key) && isZero(divisor, snapshots.get(address)?.regs)) {
      seen.add(key);
      findings.push({ address: `0x${address.toString(16)}`, operation });
    }
  }
}, { readOnly: true });
pdq.setRenderer(({ ast }) => ({
  code: JSON.stringify({ function: ast.name, findings }, null, 2),
  format: "json",
}));
