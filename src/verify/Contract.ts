import { checkWrapper, type Wrapper } from "./Wrapper.ts";
import { type CallSetup, checkCallSetup } from "./CallSetup.ts";
import { checkReadFlow, type ReadFlow } from "./ReadFlow.ts";
import { checkEarly, type EarlyReturns } from "./EarlyReturns.ts";
import { checkPrologue } from "./Prologue.ts";
import { type Target, targetFor } from "./Targets.ts";
import { parseExpression, register } from "./Expression.ts";
import { bv, type Snapshot, view } from "./Machine.ts";
import { type Bounds, disjoin } from "./Memory.ts";
import { type CallChecks, type LoopChecks } from "./AArch64.ts";

export interface Contract {
  bits: 32 | 64;
  arch?: Target["arch"];
  wrapper?: Wrapper;
  callSetup?: CallSetup;
  flow?: ReadFlow;
  early?: EarlyReturns;
  prologue?: { before: string; saves: Record<string, string> };
  tail?: { target: string | number; args: string[] };
  calls?: {
    address: string | number;
    requires?: string[];
    returns?: string;
    expects?: string[];
  }[];
  abi?: "aapcs64";
  loops?: {
    address: number | string;
    maxVisits: number;
    invariant: string[];
  }[];
  memory?: string[];
  requires?: string[];
  expects?: string[];
  returns?: string;
  at?: { address: number | string; before?: string[]; after?: string[] }[];
  independent?: { source: string; sink: string }[];
}

export interface Query {
  regionStart?: string;
  label: string;
  smt: string;
  variables: string[];
  // A satisfiable witness is required for preconditions and site reachability.
  requireSat?: string;
  requireUnsat?: string;
}

export function queries(
  code: ReadonlyMap<number, number>,
  entry: number,
  c: Contract,
  loadCallee?: (address: number) => ReadonlyMap<number, number>,
): Query[] {
  const {
    bits,
    requires = [],
    expects = [],
    independent = [],
    at: points = [],
    loops = [],
    calls = [],
  } = c;
  if (
    ![32, 64].includes(bits) || !Array.isArray(requires) ||
    !Array.isArray(expects) || !Array.isArray(independent) ||
    !Array.isArray(points) || !Array.isArray(loops) || !Array.isArray(calls) ||
    Object.keys(c).some((k) =>
      ![
        "bits",
        "arch",
        "requires",
        "expects",
        "returns",
        "independent",
        "at",
        "memory",
        "abi",
        "loops",
        "calls",
        "tail",
        "wrapper",
        "callSetup",
        "flow",
        "early",
        "prologue",
      ].includes(k)
    )
  ) throw Error("invalid contract");
  const target = targetFor(c.arch);
  if (
    target.integerLeavesOnly &&
    (bits !== 64 || c.abi !== undefined || c.memory !== undefined ||
      calls.length || loops.length)
  ) throw Error("RV64 supports 64-bit register leaves only");
  const expression = (
    text: string,
    bits: number,
    initial: string[],
    current = initial,
  ) => parseExpression(target, text, bits, initial, current);
  if (c.wrapper !== undefined) {
    if (
      target.arch !== "aarch64" || bits !== 32 ||
      Object.keys(c).some((k) => !["arch", "bits", "wrapper"].includes(k))
    ) throw Error("expected a standalone 32-bit wrapper contract");
    return checkWrapper(code, entry, c.wrapper, target.registers);
  }
  if (c.callSetup !== undefined) {
    if (
      target.arch !== "aarch64" || bits !== 64 ||
      Object.keys(c).some((k) => !["arch", "bits", "callSetup"].includes(k))
    ) throw Error("expected a standalone call setup");
    return checkCallSetup(code, entry, c.callSetup, target.registers);
  }
  if (c.flow !== undefined) {
    if (
      target.arch !== "aarch64" || bits !== 64 ||
      Object.keys(c).some((k) => !["arch", "bits", "flow"].includes(k))
    ) throw Error("expected a standalone AArch64 read flow");
    return checkReadFlow(code, entry, target, c.flow);
  }
  if (c.early !== undefined) {
    if (
      target.arch !== "aarch64" || bits !== 64 ||
      Object.keys(c).some((k) => !["arch", "bits", "early"].includes(k))
    ) throw Error("expected a standalone early return contract");
    return checkEarly(code, target, c.early);
  }
  if (c.prologue !== undefined) {
    if (
      target.arch !== "aarch64" || bits !== 64 ||
      Object.keys(c).some((k) => !["arch", "bits", "prologue"].includes(k))
    ) throw Error("expected a standalone AArch64 prologue contract");
    return checkPrologue(code, entry, c.prologue, target.registers);
  }
  const program = new Map(code);
  const callChecks: CallChecks = { visits: new Map(), badLinks: [] };
  if (c.tail !== undefined) {
    const { target: address, args } = c.tail;
    if (
      target.arch !== "aarch64" || bits !== 64 || calls.length ||
      independent.length || c.returns !== undefined ||
      Object.keys(c.tail).length !== 2 ||
      !(typeof address === "number" ||
        (typeof address === "string" &&
          /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(address))) ||
      !Number.isSafeInteger(Number(address)) || Number(address) < 0 ||
      Number(address) % 4 ||
      !Array.isArray(args) || !args.length || args.length > 8
    ) throw Error("invalid tail transfer contract");
    callChecks.tail = { target: Number(address), mismatches: [] };
  }
  if (calls.length && (independent.length || calls.length > 16)) {
    throw Error("expected at most 16 callees in a single-run check");
  }
  for (const call of calls) {
    const { address, requires = [], expects = [], returns } = call;
    const target = Number(address);
    if (
      Object.keys(call).some((k) =>
        !["address", "requires", "expects", "returns"].includes(k)
      ) ||
      !(typeof address === "number" ||
        (typeof address === "string" &&
          /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(address))) ||
      !Number.isSafeInteger(target) || target < 0 || target % 4 ||
      callChecks.visits.has(target) ||
      !Array.isArray(requires) || !Array.isArray(expects) ||
      (!requires.length && !expects.length && returns === undefined)
    ) throw Error("invalid callee contract");
    callChecks.visits.set(target, []);
    if (loadCallee) {
      for (const [pc, word] of loadCallee(target)) {
        if (program.has(pc) && program.get(pc) !== word) {
          throw Error("conflicting instruction bytes");
        }
        program.set(pc, word);
      }
    }
  }
  const loopChecks: LoopChecks = { limits: new Map(), excess: [] };
  const at = [...points];
  for (const loop of loops) {
    const { address, maxVisits, invariant } = loop;
    if (
      Object.keys(loop).length !== 3 || !Number.isInteger(maxVisits) ||
      maxVisits < 1 || maxVisits > 64 || !Array.isArray(invariant) ||
      !invariant.length || loopChecks.limits.has(Number(address))
    ) throw Error("invalid loop contract");
    loopChecks.limits.set(Number(address), maxVisits);
    at.push({ address, before: invariant });
  }
  if (
    !expects.length && c.returns === undefined && !independent.length &&
    !at.length && !calls.length && c.abi === undefined && !c.tail
  ) {
    throw Error("no obligations");
  }
  if (c.abi !== undefined && c.abi !== "aapcs64") throw Error("invalid ABI");
  const memory = c.memory === undefined ? [] : c.memory;
  if (
    !Array.isArray(memory) || memory.length > 16 ||
    (memory.length && (bits !== 64 || independent.length))
  ) throw Error("expected up to 16 memory cells in a 64-bit single-run check");
  const inputs = [
    ...target.registers,
    ...memory.map((_, i) => "m" + i),
  ];
  const bounds: Bounds = {
    cells: memory.map((text) => expression(text, bits, target.registers)),
    violations: [],
  };
  const defs = [
    "(set-logic QF_BV)",
    ...inputs.map((x) => `(declare-const ${x} (_ BitVec 64))`),
  ];
  if (target.zero !== undefined) {
    defs.push(`(assert (= ${inputs[target.zero]} ${bv(0, 64)}))`);
  }
  if (c.abi) defs.push(`(assert (= (bvand sp ${bv(15, 64)}) ${bv(0, 64)}))`);
  for (const [i, cell] of bounds.cells.entries()) {
    defs.push(`(assert (= (bvand ${cell} ${bv(7, 64)}) ${bv(0, 64)}))`);
    for (let j = 0; j < i; j++) {
      defs.push(
        `(assert (or (distinct ${cell} ${bounds.cells[j]}) (= m${i} m${j})))`,
      );
    }
  }
  const sites = new Map<number, Snapshot[]>();
  for (const site of at) {
    const { address, before = [], after = [] } = site;
    if (
      Object.keys(site).some((k) =>
        !["address", "before", "after"].includes(k)
      ) ||
      !(typeof address === "number" ||
        (typeof address === "string" &&
          /^(?:0x[0-9a-f]+|[0-9]+)$/i.test(address))) ||
      !Number.isSafeInteger(Number(address)) || Number(address) < 0 ||
      Number(address) % 4 ||
      !Array.isArray(before) || !Array.isArray(after) ||
      !(before.length || after.length)
    ) {
      throw Error("invalid at assertion");
    }
    sites.set(Number(address), []);
  }
  const output = target.run(
    program,
    entry,
    inputs,
    "v",
    defs,
    sites,
    bounds,
    loopChecks,
    callChecks,
  );
  const assumptions = (initial: string[]) =>
    requires.map((s) => `(assert ${expression(s, bits, initial)})`);
  defs.push(...assumptions(inputs));
  function query(label: string, lines: string[], variables = inputs): Query {
    return { label, smt: [...lines, "(check-sat)", ""].join("\n"), variables };
  }
  const result: Query[] = [{
    ...query("requires", defs),
    requireSat: "unsatisfiable requires",
  }];
  if (loopChecks.excess.length) {
    result.push({
      ...query("loop visit bound", [
        ...defs,
        `(assert ${disjoin(loopChecks.excess)})`,
      ]),
      requireUnsat: "loop visit bound exceeded",
    });
  }
  if (bounds.violations.length) {
    result.push({
      ...query("memory coverage", [
        ...defs,
        `(assert ${disjoin(bounds.violations)})`,
      ]),
      requireUnsat: "access outside declared memory or misaligned SP",
    });
  }
  if (callChecks.badLinks.length) {
    result.push({
      ...query("callee return addresses", [
        ...defs,
        `(assert ${disjoin(callChecks.badLinks)})`,
      ]),
      requireUnsat: "callee may return to a different address",
    });
  }
  if (calls.length) {
    obligation("restore caller return address", `(= x30 ${output[30]})`);
  }
  for (const call of calls) {
    const target = Number(call.address);
    const visits = callChecks.visits.get(target)!;
    const label = "call 0x" + target.toString(16);
    if (!visits.length) throw Error("no completed " + label);
    result.push({
      ...query("reachable " + label, [
        ...defs,
        `(assert ${disjoin(visits.map((v) => v.guard))})`,
      ]),
      requireSat: "unreachable " + label,
    });
    const checkCall = (
      property: string,
      predicate: (v: Snapshot) => string,
    ) => {
      const violations = visits.map((v) =>
        `(and ${v.guard} (not ${predicate(v)}))`
      );
      result.push(
        query(label + " " + property, [
          ...defs,
          `(assert ${disjoin(violations)})`,
        ]),
      );
    };
    for (const text of call.requires ?? []) {
      checkCall("requires " + text, (v) => expression(text, bits, v.before));
    }
    for (const text of call.expects ?? []) {
      checkCall(
        "expects " + text,
        (v) => expression(text, bits, v.before, v.after!),
      );
    }
    const value = call.returns;
    if (value !== undefined) {
      checkCall(
        "returns " + value,
        (v) =>
          `(= ${view(v.after![0], bits)} ${expression(value, bits, v.before)})`,
      );
    }
  }
  for (const [pc, visits] of sites) {
    const label = "0x" + pc.toString(16);
    if (!visits.length) throw Error("no instruction reached at " + label);
    const guard = visits.map((v) => v.guard).reduce((a, b) => `(or ${a} ${b})`);
    result.push({
      ...query("reachable " + label, [...defs, `(assert ${guard})`]),
      requireSat: "unreachable under requires at " + label,
    });
  }
  for (const site of at) {
    const pc = Number(site.address);
    const visits = sites.get(pc)!;
    for (const phase of ["before", "after"] as const) {
      for (const text of site[phase] ?? []) {
        const label = `at 0x${pc.toString(16)} ${phase} ${text}`;
        // A violation is a feasible visit with a false predicate. Include
        // every incoming path at a join, even when registers differ.
        const violation = visits.map((visit) => {
          const regs = visit[phase];
          if (!regs) throw Error("cannot check after RET");
          return `(and ${visit.guard} (not ${
            expression(text, bits, inputs, regs)
          }))`;
        }).reduce((a, b) => `(or ${a} ${b})`);
        result.push(query(label, [...defs, `(assert ${violation})`]));
      }
    }
  }
  function obligation(label: string, predicate: string) {
    result.push(query(label, [...defs, `(assert (not ${predicate}))`]));
  }
  if (c.tail && callChecks.tail) {
    const { target: destination, mismatches } = callChecks.tail;
    const checks = c.tail.args.map((arg, i) =>
      `(= ${output[i]} ${expression(arg, 64, inputs)})`
    );
    checks.push(`(= ${output[30]} x30)`, `(= ${output[31]} sp)`);
    if (mismatches.length) checks.push(`(not ${disjoin(mismatches)})`);
    const args = c.tail.args.map((arg, i) =>
      `x${i} = ${arg.replace(/(?:in\.)?\b(x\d+|sp|m\d+)\b/g, "in.$1")}`
    ).join(", ");
    obligation(
      `tail 0x${destination.toString(16)} (${args}, SP and LR unchanged)`,
      checks.reduce((a, b) => `(and ${a} ${b})`),
    );
  }
  if (c.abi) {
    const preserved = inputs.slice(19, 32).map((name, i) =>
      `(= ${name} ${output[19 + i]})`
    );
    obligation(
      "preserve x19-x29, return address and sp",
      preserved.reduce((a, b) => `(and ${a} ${b})`),
    );
  }
  if (c.returns !== undefined) {
    obligation(
      "returns " + c.returns,
      `(= ${view(output[target.result], bits)} ${
        expression(c.returns, bits, inputs)
      })`,
    );
  }
  for (const s of expects) {
    obligation("expects " + s, expression(s, bits, inputs, output));
  }
  for (const pair of independent) {
    if (Object.keys(pair).length !== 2) {
      throw Error("invalid independence clause");
    }
    const source = register(pair.source, bits, target),
      sink = register(pair.sink, bits, target);
    if (source === target.zero) throw Error("RV64 x0 is constant");
    const second = [...inputs];
    // Share every bit outside the source, including the upper X half for W.
    second[source] = bits === 64
      ? "other"
      : `(concat ((_ extract 63 32) ${inputs[source]}) other)`;
    const lines = [
      ...defs,
      `(declare-const other (_ BitVec ${bits}))`,
      ...assumptions(second),
    ];
    const alternate = target.run(
      code,
      entry,
      second,
      "u",
      lines,
      undefined,
      undefined,
      { limits: loopChecks.limits, excess: [] },
    );
    lines.push(
      `(assert (distinct ${view(output[sink], bits)} ${
        view(alternate[sink], bits)
      }))`,
    );
    result.push(
      query(`independent ${pair.source} -> ${pair.sink}`, lines, [
        ...inputs,
        "other",
      ]),
    );
  }
  return result;
}
