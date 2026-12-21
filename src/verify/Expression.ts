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
    /0x[\da-fA-F]+|\d+|bv(?:32|64)|(?:in\.)?(?:[xwm]\d+|sp)|s?[<>]=?|==|!=|&&|\|\||\S/g,
  ) ?? [];
  let pos = 0;
  function parse(level = 0, width = bits): string {
    if (level < precedence.length) {
      let left = parse(level + 1, width);
      while (precedence[level].includes(tokens[pos])) {
        const op = operators.get(tokens[pos++]);
        left = `(${op} ${left} ${parse(level + 1, width)})`;
      }
      return left;
    }
    const token = tokens[pos++];
    if (!token) throw Error("missing operand in " + text);
    if (token === "(" || token === "bv32" || token === "bv64") {
      if (token !== "(") {
        if (target.integerLeavesOnly || tokens[pos++] !== "(") {
          throw Error("expected an AArch64 width scope");
        }
        width = Number(token.slice(2));
      }
      let term = parse(0, width);
      if (tokens[pos] === "?") {
        pos++;
        const yes = parse(0, width);
        if (tokens[pos++] !== ":") throw Error("missing : in select");
        term = `(ite ${term} ${yes} ${parse(0, width)})`;
      }
      if (tokens[pos++] !== ")") throw Error("missing )");
      return term;
    }
    if (token === "!" || token === "~" || token === "-") {
      return `(${token === "!" ? "not" : token === "~" ? "bvnot" : "bvneg"} ${
        parse(level, width)
      })`;
    }
    if (/^\d/.test(token)) {
      const n = BigInt(token);
      if (n >= (1n << BigInt(width))) {
        throw Error("constant exceeds contract width");
      }
      return bv(n, width);
    }
    const old = token.startsWith("in.");
    const name = old ? token.slice(3) : token;
    const values = old ? initial : current;
    if (/^m(0|[1-9]\d*)$/.test(name)) {
      if (width !== bits) throw Error("memory requires contract width");
      const term = values[32 + Number(name.slice(1))];
      if (!term) throw Error("undeclared memory cell " + name);
      return term;
    }
    return view(values[register(name, width, target)], width);
  }
  const result = parse();
  if (pos !== tokens.length) throw Error("unexpected token " + tokens[pos]);
  return result;
}
