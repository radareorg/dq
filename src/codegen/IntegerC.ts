import {
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  UnaryExpr,
} from "../ast/HighLevelAST.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";

/** C lowering for machine bit vectors; never relies on signed overflow. */
export class IntegerC {
  readonly helpers = new Map<string, string>();
  constructor(
    private render: (expression: ExprNode) => string,
    private showCasts: () => boolean = () => true,
  ) {}

  private cast(type: string, value: string): string {
    return this.showCasts() ? `(${type})${value}` : value;
  }

  private type(bits: number, signed = false): string {
    const width = [8, 16, 32, 64, 128].find((width) => width >= bits) ?? 128;
    return width === 128
      ? signed ? "__int128_t" : "__uint128_t"
      : `${signed ? "int" : "uint"}${width}_t`;
  }

  private unsigned(expression: ExprNode, bits: number): string {
    if (
      expression instanceof ConstExpr && typeof expression.value !== "string" &&
      BigInt(expression.value) >= 0n &&
      BigInt(expression.value) < (1n << BigInt(bits))
    ) {
      return this.render(expression);
    }
    const shape = parseCTypeShape(expression.typeInfo?.name);
    let value = this.render(expression);
    const storageBits = expression.integer?.bits ?? shape?.scalar?.bits;
    // A signed source-level parameter can occupy an unsigned register view.
    if (
      storageBits && storageBits < bits && !shape?.scalar?.unsigned &&
      (!(expression instanceof ConstExpr) ||
        typeof expression.value !== "string" &&
          BigInt(expression.value) < 0n) &&
      !(expression instanceof CastExpr)
    ) {
      value = this.cast(this.type(storageBits), value);
    }
    return this.cast(this.type(bits), value);
  }

  private boundedCount(expression: ExprNode, bits: number): boolean {
    if (expression instanceof ConstExpr) {
      return typeof expression.value !== "string" &&
        BigInt(expression.value) >= 0n &&
        BigInt(expression.value) < BigInt(bits);
    }
    if (expression instanceof BinaryExpr && expression.op === "&") {
      return [expression.left, expression.right].some((value) =>
        value instanceof ConstExpr &&
        typeof value.value !== "string" && BigInt(value.value) >= 0n &&
        BigInt(value.value) < BigInt(bits)
      );
    }
    return false;
  }

  unary(expression: UnaryExpr): string | undefined {
    const type = expression.integer;
    if (!type) return undefined;
    if (expression.op === "-") {
      return `(${this.cast(this.type(type.bits), "0")} - ${
        this.unsigned(expression.operand, type.bits)
      })`;
    }
    if (expression.op === "~") {
      return `(~${this.unsigned(expression.operand, type.bits)})`;
    }
    return undefined;
  }

  binary(expression: BinaryExpr): string | undefined {
    if (expression.address && expression.op === "&") {
      return this.cast(
        "uintptr_t",
        this.render(
          expression.left.address ? expression.left : expression.right,
        ),
      );
    }
    if (expression.address && ["+", "-"].includes(String(expression.op))) {
      return `(${
        this.cast("uintptr_t", this.render(expression.left))
      } ${expression.op} ${
        this.cast("uintptr_t", this.render(expression.right))
      })`;
    }
    const type = expression.integer;
    if (!type) return undefined;
    const bits = type.bits, u = this.type(bits), s = this.type(bits, true);
    const left = this.unsigned(expression.left, bits),
      right = this.unsigned(expression.right, bits);
    const op = String(expression.op);
    if (
      ["+", "-", "*", "&", "|", "^", "<", "<=", ">", ">=", "==", "!="].includes(
        op,
      )
    ) {
      const cast = type.signed && ["<", "<=", ">", ">="].includes(op);
      if (bits < 32 && ["+", "-", "*"].includes(op)) {
        const value = this.cast(
          u,
          `(${this.cast("uint32_t", left)} ${op} ${
            this.cast("uint32_t", right)
          })`,
        );
        return this.showCasts() ? `(${value})` : value;
      }
      return `(${cast ? this.cast(s, left) : left} ${op} ${
        cast ? this.cast(s, right) : right
      })`;
    }
    if (
      ["<<", ">>", ">>>"].includes(op) &&
      this.boundedCount(expression.right, bits)
    ) {
      return `(${left} ${op === ">>>" ? ">>" : op} ${
        this.render(expression.right)
      })`;
    }
    const operation = ({
      "<<": "shl",
      ">>": "shr",
      ">>>": "shr",
      asr: "sar",
      rol: "rol",
      ror: "ror",
      "~/": "sdiv",
      "~%": "smod",
      "/": "div",
      "%": "mod",
      signext: "sext",
    } as Record<string, string>)[op];
    if (!operation) return undefined;
    const period = type.operandBits ?? bits;
    const name = `reflow_${operation}${bits}${
      period !== bits ? `_${period}` : ""
    }`;
    let body: string;
    const max = `((${u})-1)`;
    if (operation === "shl" || operation === "shr") {
      body = `return b >= ${bits} ? 0 : a ${
        operation === "shl" ? "<<" : ">>"
      } b;`;
    } else if (operation === "sar") {
      const input = this.type(period, true);
      body =
        `${s} value = (${s})(${input})a;\nreturn b >= ${bits} ? (value < 0 ? ${max} : 0) : (${u})(value >> b);`;
    } else if (operation === "rol" || operation === "ror") {
      body = `b %= ${period};\nreturn (a ${
        operation === "rol" ? "<<" : ">>"
      } b) | (a ${
        operation === "rol" ? ">>" : "<<"
      } ((${period} - b) % ${period}));`;
    } else if (operation === "sext") {
      body =
        `if (!b || b >= ${bits}) {\n    return a;\n}\n${u} sign = (${u})1 << (b - 1);\nreturn ((a & (${max} >> (${bits} - b))) ^ sign) - sign;`;
    } else if (operation === "sdiv" || operation === "smod") {
      body =
        `${s} x = (${s})a, y = (${s})b;\nif (!y) {\n    return 0;\n}\nif (a == ((${u})1 << ${
          bits - 1
        }) && y == -1) {\n    return ${
          operation === "sdiv" ? "a" : "0"
        };\n}\nreturn (${u})(x ${operation === "sdiv" ? "/" : "%"} y);`;
    } else {
      body = `return b ? a ${operation === "div" ? "/" : "%"} b : 0;`;
    }
    this.helpers.set(
      name,
      `static inline ${u} ${name}(${u} a, ${u} b) {\n${
        body.split("\n").map((line) => "    " + line).join("\n")
      }\n}`,
    );
    return `${name}(${left}, ${right})`;
  }
}
