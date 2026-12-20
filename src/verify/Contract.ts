import { bv, execute, inputs, view } from "./AArch64.ts";

export interface Contract {
  bits: 32 | 64;
  requires?: string[];
  expects?: string[];
  returns?: string;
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

function register(name: string, bits: number) {
  if (
    typeof name !== "string" || !/^[wx]([0-9]|[12][0-9]|30)$/.test(name) ||
    name[0] !== (bits === 64 ? "x" : "w")
  ) throw Error("invalid register " + name);
  return Number(name.slice(1));
}

// Only emit known operators, register terms and normalized numerals. radius2 also
// checks that predicates are Boolean and return expressions are bit vectors.
function expression(
  text: string,
  bits: number,
  initial: string[],
  current = initial,
) {
  if (typeof text !== "string" || text.length > 4096) {
    throw Error("expected a short expression");
  }
  const tokens = text.match(
    /0x[\da-fA-F]+|\d+|(?:in\.)?[xw]\d+|s?[<>]=?|==|!=|&&|\|\||\S/g,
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
    return view(
      (old ? initial : current)[register(old ? token.slice(3) : token, bits)],
      bits,
    );
  }
  const result = parse();
  if (pos !== tokens.length) throw Error("unexpected token " + tokens[pos]);
  return result;
}

export interface Query {
  label: string;
  smt: string;
  variables: string[];
}

export function queries(
  code: ReadonlyMap<number, number>,
  entry: number,
  c: Contract,
): Query[] {
  const { bits, requires = [], expects = [], independent = [] } = c;
  if (
    ![32, 64].includes(bits) || !Array.isArray(requires) ||
    !Array.isArray(expects) || !Array.isArray(independent) ||
    Object.keys(c).some((k) =>
      !["bits", "requires", "expects", "returns", "independent"].includes(k)
    )
  ) throw Error("invalid contract");
  if (!expects.length && c.returns === undefined && !independent.length) {
    throw Error("no obligations");
  }
  const defs = [
    "(set-logic QF_BV)",
    ...inputs.map((x) => `(declare-const ${x} (_ BitVec 64))`),
  ];
  const output = execute(code, entry, inputs, "v", defs);
  const assumptions = (initial: string[]) =>
    requires.map((s) => `(assert ${expression(s, bits, initial)})`);
  defs.push(...assumptions(inputs));
  function query(label: string, lines: string[], variables = inputs): Query {
    return { label, smt: [...lines, "(check-sat)", ""].join("\n"), variables };
  }
  const result = [query("requires", defs)];
  function obligation(label: string, predicate: string) {
    result.push(query(label, [...defs, `(assert (not ${predicate}))`]));
  }
  if (c.returns !== undefined) {
    obligation(
      "returns " + c.returns,
      `(= ${view(output[0], bits)} ${expression(c.returns, bits, inputs)})`,
    );
  }
  for (const s of expects) {
    obligation("expects " + s, expression(s, bits, inputs, output));
  }
  for (const pair of independent) {
    if (Object.keys(pair).length !== 2) {
      throw Error("invalid independence clause");
    }
    const source = register(pair.source, bits),
      sink = register(pair.sink, bits);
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
    const alternate = execute(code, entry, second, "u", lines);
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
