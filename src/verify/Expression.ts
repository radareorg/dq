import { registerName, type Target } from "./Targets.ts";
import { bv, view } from "./Machine.ts";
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

export function register(name: string, bits: number, target: Target) {
  if (typeof name === "string") {
    if (name === "sp" && bits === 64) return target.stack;
    const i = Number(name.slice(1));
    if (
      Number.isInteger(i) && i >= 0 && i < target.registers.length &&
      name === registerName(target, i, bits) && name !== "sp"
    ) return i;
  }
  throw Error("invalid register " + name);
}

// Only emit known operators, register terms and normalized numerals. radius2 also
// checks that predicates are Boolean and return expressions are bit vectors.
export function parseExpression(
  target: Target,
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
      let term = parse();
      if (tokens[pos] === "?") {
        pos++;
        const yes = parse();
        if (tokens[pos++] !== ":") throw Error("missing : in select");
        term = `(ite ${term} ${yes} ${parse()})`;
      }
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
    if (/^m(0|[1-9]\d*)$/.test(name)) {
      const term = values[32 + Number(name.slice(1))];
      if (!term) throw Error("undeclared memory cell " + name);
      return term;
    }
    return view(values[register(name, bits, target)], bits);
  }
  const result = parse();
  if (pos !== tokens.length) throw Error("unexpected token " + tokens[pos]);
  return result;
}
