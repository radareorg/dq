import { executeRV } from "./RV64.ts";
import { bv, inputs as registers, type Snapshot, view } from "./Machine.ts";
import { type Bounds, disjoin } from "./Memory.ts";
import { type CallChecks, execute, type LoopChecks } from "./AArch64.ts";

export interface Contract {
  bits: 32 | 64;
  arch?: "aarch64" | "rv64";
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

const operators = new Map([
  ["||", "or"],
  ["&&", "and"],
  ["|", "bvor"],
  ["^", "bvxor"],
  ["&", "bvand"],
  ["==", "="],
  ["!=", "distinct"],
  ["<", "bvult"],
  ["<=", "bvule"],
  [">", "bvugt"],
  [">=", "bvuge"],
  ["s<", "bvslt"],
  ["s<=", "bvsle"],
  ["s>", "bvsgt"],
  ["s>=", "bvsge"],
  ["+", "bvadd"],
  ["-", "bvsub"],
  ["*", "bvmul"],
]);
const precedence = [
  ["||"],
  ["&&"],
  ["|"],
  ["^"],
  ["&"],
  ["==", "!="],
  ["<", "<=", ">", ">=", "s<", "s<=", "s>", "s>="],
  ["+", "-"],
  ["*"],
];

function register(name: string, bits: number, rv = false) {
  if (rv && (name === "x31" || name === "sp")) return name === "sp" ? 2 : 31;
  if (
    typeof name !== "string" || !/^[wx]([0-9]|[12][0-9]|30)$/.test(name) ||
    name[0] !== (bits === 64 ? "x" : "w")
  ) throw Error("invalid register " + name);
  return Number(name.slice(1));
}

// Only emit known operators, register terms and normalized numerals. radius2 also
// checks that predicates are Boolean and return expressions are bit vectors.
function parseExpression(
  rv: boolean,
  text: string,
  bits: number,
  initial: string[],
  current = initial,
) {
  if (typeof text !== "string" || text.length > 4096) {
    throw Error("expected a short expression");
  }
  const tokens = text.match(
    /0x[\da-fA-F]+|\d+|(?:in\.)?(?:[xwm]\d+|sp)|s?[<>]=?|==|!=|&&|\|\||\S/g,
  ) ?? [];
  let pos = 0;
  function parse(level = 0): string {
    if (level < precedence.length) {
      let left = parse(level + 1);
      while (precedence[level].includes(tokens[pos])) {
        const op = operators.get(tokens[pos++]);
        left = `(${op} ${left} ${parse(level + 1)})`;
      }
      return left;
    }
    const token = tokens[pos++];
    if (!token) throw Error("missing operand in " + text);
    if (token === "(") {
      const term = parse();
      if (tokens[pos++] !== ")") throw Error("missing )");
      return term;
    }
    if (token === "!" || token === "~" || token === "-") {
      return `(${token === "!" ? "not" : token === "~" ? "bvnot" : "bvneg"} ${
        parse(level)
      })`;
    }
    if (/^\d/.test(token)) {
      const n = BigInt(token);
      if (n >= (1n << BigInt(bits))) {
        throw Error("constant exceeds contract width");
      }
      return bv(n, bits);
    }
    const old = token.startsWith("in.");
    const name = old ? token.slice(3) : token;
    const values = old ? initial : current;
    if (!rv && name === "sp" && bits === 64) return values[31];
    if (/^m(0|[1-9]\d*)$/.test(name)) {
      const term = values[32 + Number(name.slice(1))];
      if (!term) throw Error("undeclared memory cell " + name);
      return term;
    }
    return view(values[register(name, bits, rv)], bits);
  }
  const result = parse();
  if (pos !== tokens.length) throw Error("unexpected token " + tokens[pos]);
  return result;
}

export interface Query {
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
      ]
        .includes(
          k,
        )
    )
  ) throw Error("invalid contract");
  const rv = c.arch === "rv64";
  if (c.arch !== undefined && !rv && c.arch !== "aarch64") {
    throw Error("unsupported architecture");
  }
  if (
    rv &&
    (bits !== 64 || c.abi !== undefined || c.memory !== undefined ||
      calls.length || loops.length)
  ) throw Error("RV64 supports 64-bit register leaves only");
  const expression = (
    text: string,
    bits: number,
    initial: string[],
    current = initial,
  ) => parseExpression(rv, text, bits, initial, current);
  const program = new Map(code);
  const callChecks: CallChecks = { visits: new Map(), badLinks: [] };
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
    !at.length && !calls.length && c.abi === undefined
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
    ...registers,
    rv ? "x31" : "sp",
    ...memory.map((_, i) => "m" + i),
  ];
  const bounds: Bounds = {
    cells: memory.map((text) => expression(text, bits, [...registers, "sp"])),
    violations: [],
  };
  const defs = [
    "(set-logic QF_BV)",
    ...inputs.map((x) => `(declare-const ${x} (_ BitVec 64))`),
  ];
  if (rv) defs.push(`(assert (= x0 ${bv(0, 64)}))`);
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
  const output = rv
    ? executeRV(program, entry, inputs, "v", defs, sites)
    : execute(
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
    function checkCall(property: string, predicate: (v: Snapshot) => string) {
      const violations = visits.map((v) =>
        `(and ${v.guard} (not ${predicate(v)}))`
      );
      result.push(
        query(label + " " + property, [
          ...defs,
          `(assert ${disjoin(violations)})`,
        ]),
      );
    }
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
      `(= ${view(output[rv ? 10 : 0], bits)} ${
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
    const source = register(pair.source, bits, rv),
      sink = register(pair.sink, bits, rv);
    if (rv && source === 0) throw Error("RV64 x0 is constant");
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
    const alternate = rv ? executeRV(code, entry, second, "u", lines) : execute(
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
