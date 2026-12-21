import { comparisonOps } from "./BranchInference.ts";
import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type FunctionNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { Contract, Query } from "./Contract.ts";
import { parseExpression } from "./Expression.ts";
import { bv, view } from "./Machine.ts";
import { disjoin } from "./Memory.ts";
import type { Target } from "./Targets.ts";

export interface EarlyReturns {
  from: string;
  until: string;
  cases: { when: string; w0: number }[];
}

// A local claim starts at CMP with free registers. The code preceding CMP
// need not be modeled. The alternatives are RET or reaching the continuation.
export function checkEarly(
  code: ReadonlyMap<number, number>,
  target: Target,
  s: EarlyReturns,
): Query[] {
  const { from, until, cases } = s;
  const addr = (v: string) =>
    typeof v === "string" && /^0x[0-9a-f]+$/i.test(v) && code.has(Number(v));
  if (
    Object.keys(s).length !== 3 || !addr(from) || !addr(until) ||
    Number(until) <= Number(from) || !Array.isArray(cases) || !cases.length ||
    cases.length > 16
  ) throw Error("invalid early return region");
  const variables = target.registers;
  const defs = [
    "(set-logic QF_BV)",
    ...variables.map((v) => `(declare-const ${v} (_ BitVec 64))`),
  ];
  const stop = { pc: Number(until), guards: [] as string[] };
  const out = target.run(
    code,
    Number(from),
    variables,
    "v",
    defs,
    undefined,
    undefined,
    undefined,
    undefined,
    stop,
  );
  if (!stop.guards.length) throw Error("missing continuation");
  const continued = disjoin(stop.guards);
  let expected = "false", value = bv(0, 32);
  for (const item of [...cases].reverse()) {
    if (
      Object.keys(item).length !== 2 || !Number.isInteger(item.w0) ||
      item.w0 < -2147483648 || item.w0 > 4294967295
    ) throw Error("invalid early return value");
    const guard = parseExpression(target, item.when, 64, variables);
    expected = `(or ${guard} ${expected})`;
    value = `(ite ${guard} ${bv(item.w0, 32)} ${value})`;
  }
  const violation =
    `(or (= ${expected} ${continued}) (and ${expected} (distinct ${value} ${
      view(out[0], 32)
    })))`;
  const label = `early returns from ${from} only, ${
    cases.map((c) => c.when + " -> w0 = " + c.w0).join(", ")
  }, otherwise continue at ${until}`;
  return [{
    variables,
    label,
    regionStart: from,
    smt: [...defs, `(assert ${violation})`, "(check-sat)", ""].join("\n"),
  }];
}

export function astCase(ast: FunctionNode, index: number) {
  const node = ast.body.statements[index];
  if (
    !(node instanceof IfNode) || node.elseBlock ||
    node.thenBlock.statements.length !== 1
  ) return;
  const cond = node.condition, ret = node.thenBlock.statements[0];
  if (
    !(cond instanceof BinaryExpr) || cond.floating || cond.floatCompareBits ||
    !(cond.left instanceof VarRefExpr) || !(cond.right instanceof VarRefExpr) ||
    !["==", "!=", ">", "<", ">=", "<="].includes(cond.op) ||
    !(ret instanceof ReturnNode)
  ) return;
  const [left, right] = [cond.left.name, cond.right.name];
  // Match the declared signedness of the C locals, not a load's raw type.
  const types = [left, right].map((name) => {
    const decl = ast.body.statements.slice(0, index).filter((s) =>
      s instanceof VariableDeclNode && s.name === name
    );
    if (decl.length === 1 && /^x([0-9]|[12][0-9]|30)$/.test(name)) {
      return decl[0].typeInfo?.name;
    }
  });
  if (!types[0] || types[0] !== types[1] || !/^u?int64_t$/.test(types[0])) {
    return;
  }
  let expr = ret.expr;
  if (expr instanceof CastExpr && !expr.safeCast && expr.toType.size === 32) {
    expr = expr.expr;
  }
  if (
    !(expr instanceof ConstExpr) || expr.literalKind ||
    !(typeof expr.value === "bigint" ||
      typeof expr.value === "number" && Number.isSafeInteger(expr.value))
  ) return;
  const op = types[0] === "int64_t" && /^[<>]/.test(cond.op)
    ? "s" + cond.op
    : cond.op;
  return {
    left,
    op,
    right,
    w0: Number(BigInt.asIntN(32, BigInt(expr.value))),
  };
}

export function constantReturn(code: ReadonlyMap<number, number>, pc: number) {
  const mov = code.get(pc);
  if (
    mov === undefined || code.get(pc + 4) !== 0xd65f03c0 ||
    ![0x52800000, 0x12800000].includes((mov & 0xffe0001f) >>> 0)
  ) return;
  const imm = (mov >>> 5) & 65535;
  return mov & 0x40000000 ? imm : ~imm;
}

// Recognize a chain of branches around constant-return blocks. In AST
// mode each condition and result comes from the corresponding source if.
export function earlyReturns(
  code: ReadonlyMap<number, number>,
  entry: number,
  ast?: FunctionNode,
): Contract | undefined {
  let pc = entry;
  // Skip initial 64-bit LDRs. Their results are arbitrary region inputs.
  while (pc < entry + 256 && (code.get(pc) ?? 0) >>> 22 === 0x3e5) pc += 4;
  const cmp = code.get(pc);
  if (cmp === undefined || ((cmp & 0xffe0fc1f) >>> 0) !== 0xeb00001f) return;
  const a = (cmp >>> 5) & 31, b = (cmp >>> 16) & 31;
  if (a === 31 || b === 31) return;
  const from = "0x" + pc.toString(16);
  pc += 4;
  const cases: EarlyReturns["cases"] = [];
  while (cases.length < 16) {
    const branch = code.get(pc);
    if (branch === undefined || ((branch & 0xfffffff0) >>> 0) !== 0x54000060) {
      break;
    }
    const op = comparisonOps[(branch & 15) ^ 1];
    const w0 = constantReturn(code, pc + 4);
    if (!op || w0 === undefined) break;
    if (ast) {
      const index = ast.body.statements.findIndex((s) =>
        s instanceof IfNode && s.condition.addrRange[0] === pc
      );
      const item = astCase(ast, index);
      if (!item) return;
      cases.push({
        when: [item.left, item.op, item.right].join(" "),
        w0: item.w0,
      });
    } else cases.push({ when: `x${a} ${op} x${b}`, w0 });
    pc += 12;
  }
  if (!cases.length || !code.has(pc)) return;
  return {
    arch: "aarch64",
    bits: 64,
    early: { from, until: "0x" + pc.toString(16), cases },
  };
}
