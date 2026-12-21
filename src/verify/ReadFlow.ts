import type { ReadTrace } from "./AArch64.ts";
import type { Query } from "./Contract.ts";
import { parseExpression } from "./Expression.ts";
import { bv, view } from "./Machine.ts";
import { disjoin } from "./Memory.ts";
import type { Target } from "./Targets.ts";
import { isAddress } from "../r2/AddressRange.ts";

// Steps are ordered. A matching case exits immediately. Only the remaining
// paths observe later reads and eventually transfer to the tail destination.
export interface ReadFlow {
  steps: ({ read: string; bits: 32 | 64 } | { when: string; w0: number })[];
  tail: { target: string; args: string[] };
}

export function checkReadFlow(
  code: ReadonlyMap<number, number>,
  entry: number,
  target: Target,
  flow: ReadFlow,
): Query[] {
  const { steps, tail } = flow;
  if (
    Object.keys(flow).length !== 2 || !Array.isArray(steps) || !steps.length ||
    steps.length > 32 ||
    !tail || Object.keys(tail).length !== 2 ||
    typeof tail.target !== "string" || !/^0x[0-9a-f]+$/i.test(tail.target) ||
    !isAddress(Number(tail.target)) || Number(tail.target) % 4 ||
    !Array.isArray(tail.args) || !tail.args.length || tail.args.length > 8
  ) throw Error("invalid read flow");
  const trace: ReadTrace = { reads: [], tails: [] };
  const defs: string[] = [];
  const regs = target.registers;
  const out = target.run(
    code,
    entry,
    regs,
    "v",
    defs,
    undefined,
    undefined,
    undefined,
    { trace, visits: new Map(), badLinks: [] },
  );
  const variables = [...regs];
  const expr = (s: string) => parseExpression(target, s, 64, variables);
  const checks: string[] = [];
  const guards = (paths: { guard: string }[]) =>
    paths.length ? disjoin(paths.map((p) => p.guard)) : "false";
  let active = "true", reads = 0, returns = 0;
  for (const step of steps) {
    if (Object.keys(step).length !== 2) throw Error("invalid read flow step");
    if ("read" in step) {
      if (![32, 64].includes(step.bits) || reads >= 16) {
        throw Error("invalid read width or count");
      }
      const address = expr(step.read);
      const events = trace.reads.filter((r) => r.index === reads);
      checks.push(`(= ${active} ${guards(events)})`);
      for (const e of events) {
        checks.push(
          e.bits === step.bits
            ? `(or (not ${e.guard}) (= ${address} ${e.address}))`
            : `(not ${e.guard})`,
        );
      }
      const value = "m" + reads++;
      variables.push(value);
      if (step.bits === 32) {
        defs.push(`(assert (= ((_ extract 63 32) ${value}) ${bv(0, 32)}))`);
      }
    } else {
      if (
        !Number.isInteger(step.w0) || step.w0 < -2147483648 ||
        step.w0 > 4294967295
      ) throw Error("invalid W0 return");
      const guard = expr(step.when);
      checks.push(
        `(or (not (and ${active} ${guard})) (= ${view(out[0], 32)} ${
          bv(step.w0, 32)
        }))`,
      );
      active = `(and ${active} (not ${guard}))`;
      returns++;
    }
  }
  if (!reads || !returns || !trace.tails.length) {
    throw Error("expected reads, returns and a tail transfer");
  }
  if (trace.reads.some((r) => r.index >= reads)) {
    throw Error("undeclared read in machine code");
  }
  checks.push(
    `(= ${active} ${guards(trace.tails)})`,
    `(= ${out[30]} x30)`,
    `(= ${out[31]} sp)`,
  );
  for (const t of trace.tails) {
    if (t.destination !== Number(tail.target)) {
      checks.push(`(not ${t.guard})`);
    }
  }
  for (const [i, arg] of tail.args.entries()) {
    checks.push(`(or (not ${active}) (= ${out[i]} ${expr(arg)}))`);
  }
  const label =
    `all exits, ${reads} ordered reads, ${returns} W0 cases, tail ${tail.target} (${
      tail.args.join(", ")
    }), SP and LR unchanged`;
  const predicate = checks.reduce((a, b) => `(and ${a} ${b})`);
  const smt = [
    "(set-logic QF_BV)",
    ...variables.map((v) => `(declare-const ${v} (_ BitVec 64))`),
    ...defs,
    `(assert (not ${predicate}))`,
    "(check-sat)",
    "",
  ].join("\n");
  return [{ variables, label, smt }];
}
