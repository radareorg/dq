import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  MemberAccessExpr,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { integerPredicate } from "../ast/Condition.ts";
import { TypeInfo } from "../ir/IR.ts";
import { typeShape } from "../types/CTypeParser.ts";

/** C lowering for machine bit vectors; never relies on signed overflow. */
export class IntegerC {
  readonly helpers = new Map<string, string>();
  constructor(
    private render: (expression: ExprNode) => string,
    private showCasts: () => boolean = () => true,
    private storage?: (node: VarRefExpr) => Parameters<typeof typeShape>[0],
  ) {}

  // Hiding a subregister read changes comparisons when the declared
  // variable holds more bits or the comparison changes signedness.
  needsIntegerView(node: CastExpr, ordered = false): boolean {
    const input = node.expr;
    const source = typeShape(
      input instanceof VarRefExpr
        ? this.storage?.(input) ?? input.typeInfo
        : input.typeInfo,
    );
    const target = typeShape(node.toType);
    return source?.scalar?.category === "integer" && !source.pointerDepth &&
      target?.scalar?.category === "integer" && !target.pointerDepth &&
      target.scalar.bits > 0 && (target.scalar.bits < source.scalar.bits ||
        ordered && !!source.scalar.unsigned !== !!target.scalar.unsigned);
  }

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
      expression instanceof CastExpr &&
      expression.toType.name === this.type(bits)
    ) {
      return this.render(expression);
    }
    if (
      expression instanceof ConstExpr && typeof expression.value !== "string" &&
      BigInt(expression.value) >= 0n &&
      BigInt(expression.value) < (1n << BigInt(bits))
    ) {
      return this.render(expression);
    }
    const shape = typeShape(expression.typeInfo);
    let value = this.render(integerPredicate(expression) ?? expression);
    const storageBits = expression.integer?.bits ?? shape?.scalar?.bits;
    if (value.startsWith(`(${this.type(bits)})`)) return value;
    // A signed source-level parameter can occupy an unsigned register view.
    if (
      storageBits && storageBits < bits && !shape?.scalar?.unsigned &&
      (!(expression instanceof ConstExpr) ||
        typeof expression.value !== "string" &&
          BigInt(expression.value) < 0n) &&
      !(expression instanceof CastExpr)
    ) {
      const view = this.type(storageBits);
      if (!value.startsWith(`(${view})`)) value = this.cast(view, value);
    }
    return this.cast(this.type(bits), value);
  }

  private boundedCount(raw: ExprNode, bits: number): boolean {
    // Rendering may wrap the count in a width cast; the cast keeps the value.
    const expression = raw instanceof CastExpr ? raw.expr : raw;
    if (expression instanceof ConstExpr) {
      return typeof expression.value !== "string" &&
        BigInt(expression.value) >= 0n &&
        BigInt(expression.value) < BigInt(bits);
    }
    // An unsigned `% (2^k)` never exceeds 2^k - 1, whatever the operand.
    if (
      expression instanceof BinaryExpr && expression.op === "%" &&
      expression.integer && !expression.integer.signed &&
      expression.right instanceof ConstExpr &&
      typeof expression.right.value !== "string"
    ) {
      const width = BigInt(expression.right.value);
      return width > 1n && (width & (width - 1n)) === 0n &&
        width <= BigInt(bits);
    }
    if (expression instanceof BinaryExpr && expression.op === "&") {
      return [expression.left, expression.right].some((value) => {
        if (
          !(value instanceof ConstExpr) || typeof value.value === "string"
        ) {
          return false;
        }
        const constant = BigInt(value.value);
        if (constant < 0n) return false;
        // x & c can never exceed c.
        if (constant < BigInt(bits)) return true;
        // `x & (2^k - 1)` bounds any operand to at most k bits, so the
        // result is a valid shift count below the operand width.
        const width = constant + 1n;
        return (width & (width - 1n)) === 1n && width <= BigInt(bits);
      });
    }
    return false;
  }

  /** Exact non-negative integer value of a constant expression. */
  private constantNumber(expression: ExprNode): number | undefined {
    if (
      !(expression instanceof ConstExpr) ||
      typeof expression.value === "string"
    ) {
      return undefined;
    }
    const value = BigInt(expression.value);
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : undefined;
  }

  unary(expression: UnaryExpr): string | undefined {
    const type = expression.integer;
    if (!type) return undefined;
    if (expression.op === "bswap") {
      return `__builtin_bswap${type.bits}(${this.render(expression.operand)})`;
    }
    if (expression.op === "bitreverse") {
      const t = this.type(type.bits), name = `reflow_bitreverse${type.bits}`;
      this.helpers.set(
        name,
        `static inline ${t} ${name}(${t} x) {
    ${t} r = 0;
    for (unsigned i = 0; i < ${type.bits}; ++i, x >>= 1) r = (r << 1) | (x & 1);
    return r;
}
`,
      );
      return `${name}(${this.render(expression.operand)})`;
    }
    if (expression.op === "popcnt") {
      if (type.bits === 32) {
        return `__builtin_popcount(${this.unsigned(expression.operand, 32)})`;
      }
      return `__builtin_popcountll(${this.unsigned(expression.operand, 64)})`;
    }
    if (expression.op === "-") {
      // Preserve unsigned arithmetic even when presentation casts are
      // hidden. A narrow operand also needs a cast after C promotion.
      const word = this.type(type.bits);
      let value = this.unsigned(expression.operand, type.bits);
      if (!value.startsWith("(" + word + ")")) {
        value = "(" + word + ")(" + value + ")";
      }
      const negated = "(-" + value + ")";
      return type.bits < 32 ? "(" + word + ")" + negated : negated;
    }
    if (expression.op === "~") {
      return `(~${this.unsigned(expression.operand, type.bits)})`;
    }
    return undefined;
  }

  // The machine integer helpers already return zero on division by
  // zero. Elide an identical outer test only for plain local integers.
  // Never speculate a load or call on the path that returned zero.
  guardedDivision(expression: ConditionalExpr): string | undefined {
    const { condition, whenTrue: zero, whenFalse: value } = expression;
    if (
      !(condition instanceof UnaryExpr) || condition.op !== "!" ||
      !(condition.operand instanceof VarRefExpr) ||
      !(zero instanceof ConstExpr) || zero.value !== 0 ||
      !(value instanceof BinaryExpr) || value.floating || !value.integer ||
      !["/", "~/", "%", "~%"].includes(value.op) ||
      !(value.left instanceof VarRefExpr) ||
      !(value.right instanceof VarRefExpr) ||
      condition.operand.name !== value.right.name
    ) return;
    for (const input of [value.left, value.right]) {
      const storage = this.storage?.(input);
      const name = typeof storage === "string" ? storage : storage?.name;
      if (
        !name || !/^u?int(8|16|32|64)_t$/.test(name) ||
        typeShape(storage)?.scalar?.bits !== value.integer.bits
      ) return;
    }
    return this.binary(value);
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
    // Flag calculations can subtract an address from a constant.
    // Keep the numeric view even in compact C. Pointer differences
    // between two addresses keep their ordinary C representation.
    if (
      (!type || !this.showCasts()) && expression.op === "-" &&
      !expression.floating &&
      expression.left instanceof ConstExpr &&
      typeof expression.left.value !== "string" &&
      expression.right instanceof VarRefExpr &&
      typeShape(this.storage?.(expression.right) ?? expression.right.typeInfo)
        ?.pointerDepth
    ) {
      return `(${this.render(expression.left)} - (uintptr_t)${
        this.render(expression.right)
      })`;
    }
    if (!type) return undefined;
    const bits = type.bits, u = this.type(bits), s = this.type(bits, true);
    const op = String(expression.op);
    // Widen the operands before the product. Casting the completed
    // expression cannot recover a high half already lost to C promotion.
    if (
      !this.showCasts() && op === "*" && !expression.floating && bits >= 64 &&
      (bits === 128 ||
        [expression.left, expression.right].some((n) =>
          (n.integer?.bits ?? bits) < bits ||
          n instanceof BinaryExpr && n.op === "signext" ||
          n instanceof CastExpr && n.toType.size < bits
        ))
    ) {
      const factor = (node: ExprNode) => {
        let value: string;
        const width = node.integer?.bits;
        if (
          node instanceof CastExpr &&
          !node.toType.isPointer && !node.toType.isArray &&
          typeShape(node.toType)?.scalar?.category === "integer"
        ) {
          value = `(${node.toType.name})${this.render(node.expr)}`;
        } else {
          value = this.render(node);
          if (width && width < bits && [8, 16, 32, 64].includes(width)) {
            value = `(${this.type(width)})${value}`;
          }
        }
        return `(${u})${value}`;
      };
      return `(${factor(expression.left)} * ${factor(expression.right)})`;
    }
    let left = this.unsigned(expression.left, bits);
    const right = this.unsigned(expression.right, bits);
    // ESIL can evaluate a logical shift at word width after reading a
    // narrower register. Widening signed C storage directly shifts in ones.
    if (!this.showCasts() && (op === ">>" || op === ">>>")) {
      const input = expression.left;
      const view = input instanceof CastExpr
        ? typeShape(input.toType)?.scalar
        : undefined;
      if (view?.unsigned && view.bits < bits && view.bits > 0) {
        left = `(${this.type(view.bits)})${left}`;
      }
    }
    // Drop the subtraction around a loaded or returned value being tested
    // for zero. Keep the machine-width conversion and evaluate it once.
    if (
      op === "-" &&
      (expression.left instanceof MemExpr ||
        expression.left instanceof CallExpr) &&
      this.constantNumber(expression.right) === 0
    ) return left;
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
      // A raw load renders as uintN_t even in compact mode. Keep the
      // signed view for comparisons or an empty-stack test becomes >= 0
      // on an unsigned value, which is always true.
      const operand = (node: ExprNode, text: string) => {
        // Constant propagation can replace a register by its unsigned
        // bit pattern. In compact C that can widen a signed comparison.
        if (
          cast && node instanceof ConstExpr && !this.showCasts() &&
          typeof node.value !== "string" && [8, 16, 32, 64].includes(bits) &&
          (typeof node.value === "bigint" || Number.isSafeInteger(node.value))
        ) {
          const raw = BigInt(node.value);
          const signed = BigInt.asIntN(bits, raw);
          if (signed !== raw) {
            if (
              node.integerFormat || node.address || node.literalKind ||
              node.typeInfo?.isPointer || node.asciiComment !== undefined ||
              node.doubleValue !== undefined
            ) return `(${s})${text}`;
            return this.render(
              new ConstExpr(
                node.addrRange,
                signed,
                TypeInfo.integer(bits, true),
              ),
            );
          }
        }
        if (
          !this.showCasts() && ["<", "<=", ">", ">=", "==", "!="].includes(op)
        ) {
          // Division helpers return unsigned bit patterns, including the
          // remainder of a negative dividend. Restore the branch's view.
          if (
            cast && node instanceof BinaryExpr && !node.floating &&
            node.integer?.bits === bits &&
            ["~/", "~%", "/", "%"].includes(node.op)
          ) return `(${s})${text}`;
          // A propagated signed byte promotes to -1 where the other
          // register's unsigned low byte promotes to 255. Compare bits.
          const narrowEquality = bits < 32 && (op === "==" || op === "!=");
          if (
            narrowEquality && (node instanceof CastExpr ||
              node instanceof BinaryExpr && node.op === "signext")
          ) {
            return `(${u})${text}`;
          }
          if (node instanceof CastExpr && node.expr instanceof VarRefExpr) {
            const ordered = op !== "==" && op !== "!=";
            // A low register view selects bits. At that same width the
            // ordered branch determines how to interpret the sign bit.
            if (ordered && node.registerTruncation) {
              const target = typeShape(node.toType);
              if (
                target && !target.pointerDepth &&
                target.scalar?.category === "integer" &&
                target.scalar.bits === bits &&
                !!target.scalar.unsigned === type.signed
              ) return `(${cast ? s : u})${text}`;
            }
            if (this.needsIntegerView(node, ordered)) {
              return `(${node.toType.name})${text}`;
            }
          }
          // A C assignment expression has the converted type of its lvalue.
          const ref = node instanceof AssignmentNode && !node.indirectStore
            ? node.target
            : node;
          // A subscript or field still reads the declared storage type.
          // Its signedness can differ from the branch's interpretation.
          const shape = ref instanceof VarRefExpr
            ? typeShape(this.storage?.(ref) ?? ref.typeInfo)
            : ref instanceof ArrayAccessExpr || ref instanceof MemberAccessExpr
            ? typeShape(ref.typeInfo)
            : undefined;
          const scalar = shape?.scalar;
          if (
            !shape?.pointerDepth && scalar && (scalar.bits > bits ||
              narrowEquality && scalar.bits === bits && !scalar.unsigned ||
              (op !== "==" && op !== "!=" && !!scalar.unsigned === type.signed))
          ) return `(${cast ? s : u})${text}`;
        }
        return !cast
          ? text
          : node instanceof MemExpr
          ? `(${s})${text}`
          : this.cast(s, text);
      };
      return `(${operand(expression.left, left)} ${op} ${
        operand(expression.right, right)
      })`;
    }
    if (
      ["<<", ">>", ">>>"].includes(op) &&
      this.boundedCount(expression.right, bits)
    ) {
      // The left operand determines the C shift width and signedness.
      // A signed left shift may overflow and a signed >> replicates bit 31.
      let value = left;
      if (!value.startsWith(`(${u})`)) value = `(${u})${value}`;
      const shift = `(${value} ${op === ">>>" ? ">>" : op} ${
        this.render(expression.right)
      })`;
      return bits < 32 ? `(${u})${shift}` : shift;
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
      ctz: "ctz",
      clz: "clz",
    } as Record<string, string>)[op];
    if (!operation) return undefined;
    const period = type.operandBits ?? bits;
    // Sign-extension of a constant-width source is a pair of C casts: the
    // inner cast truncates to the source width and signs it back up.
    if (operation === "sext") {
      const width = this.constantNumber(expression.right);
      if (
        width !== undefined && width >= 8 && width < bits &&
        (width & (width - 1)) === 0
      ) {
        // A signed narrowing cast carries the actual operation even in
        // compact mode. Omitting it can turn an extension into x = x.
        if (!this.showCasts() || type.signed && type.operandBits === width) {
          return `(${this.type(width, true)})${this.render(expression.left)}`;
        }
        return this.cast(
          this.type(bits),
          this.cast(this.type(width, true), left),
        );
      }
    }
    // Unsigned modulo by a power-of-two constant is a bitmask.
    if (operation === "mod") {
      const width = this.constantNumber(expression.right);
      if (
        width !== undefined && width > 1 && width < 2 ** bits &&
        (BigInt(width) & (BigInt(width) - 1n)) === 0n
      ) {
        const mask = new ConstExpr(expression.addrRange, width - 1);
        const and = new BinaryExpr(
          expression.addrRange,
          "&" as any,
          expression.left,
          mask,
        );
        and.integer = expression.integer;
        return this.render(and);
      }
    }
    // A representable positive divisor cannot trap on zero or INT_MIN / -1.
    if (
      ["div", "mod", "sdiv", "smod"].includes(operation) && period === bits &&
      [8, 16, 32, 64].includes(bits) && expression.right instanceof ConstExpr
    ) {
      const signed = operation.startsWith("s");
      const divisor = this.constantNumber(expression.right);
      if (
        divisor !== undefined && divisor > 0 &&
        divisor < 2 ** (bits - Number(signed))
      ) {
        const view = signed ? s : u;
        let value = signed ? this.cast(s, left) : left;
        if (!this.showCasts()) {
          const input = expression.left;
          const storage = input instanceof VarRefExpr
            ? typeShape(this.storage?.(input) ?? input.typeInfo)?.scalar
            : undefined;
          if (
            !storage || storage.bits !== bits ||
            Boolean(storage.unsigned) === signed
          ) {
            value = `(${view})${value}`;
          }
        }
        return this.cast(
          u,
          `(${value} ${operation.endsWith("div") ? "/" : "%"} ${divisor})`,
        );
      }
    }
    const name = `reflow_${operation}${bits}${
      period !== bits ? `_${period}` : ""
    }`;
    let body: string;
    const max = `((${u})-1)`;
    if (operation === "ctz" || operation === "clz") {
      const count = this.constantNumber(expression.right);
      if (
        count !== undefined && [8, 16, 32, 64].includes(count) && count <= bits
      ) {
        const helper = "reflow_" + operation + "_u" + count;
        const input = this.type(count);
        const value = operation === "ctz"
          ? "__builtin_ctzll(x)"
          : count === 64
          ? "__builtin_clzll(x)"
          : `__builtin_clzll(x) - ${64 - count}`;
        this.helpers.set(
          helper,
          `static inline ${input} ${helper}(${input} x) {\n    return x ? ${value} : ${count};\n}`,
        );
        return `${helper}(${left})`;
      }
    }
    if (operation === "ctz") {
      body =
        `if (b > ${bits}) b = ${bits};\nif (!b) return 0;\nif (b < ${bits}) a &= ((${u})1 << b) - 1;\nreturn a ? __builtin_ctzll(a) : b;`;
    } else if (operation === "clz") {
      body =
        "if (b > 64) b = 64;\nif (!b) return 0;\na <<= 64 - b;\nreturn a ? __builtin_clzll(a) : b;";
    } else if (operation === "shl" || operation === "shr") {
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
        `if (!b) return 0;\nif (b >= ${bits}) return a;\n${u} sign = (${u})1 << (b - 1);\nreturn ((a & (${max} >> (${bits} - b))) ^ sign) - sign;`;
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

  selection(call: CallExpr): string | undefined {
    const type = call.integer;
    if (!type || ![8, 16, 32, 64].includes(type.bits)) return;
    const op = call.func.slice(2);
    const magnitude = op === "abs" || op === "absdiff";
    const arg = this.type(type.bits, magnitude || type.signed);
    const result = this.type(type.bits, type.signed);
    const name = `reflow_${
      type.signed || magnitude ? "" : "u"
    }${op}${type.bits}`;
    const params = op === "clamp"
      ? ["x", "lo", "hi"]
      : op === "abs"
      ? ["a"]
      : ["a", "b"];
    if (params.length !== call.args.length) return;
    const body = op === "min"
      ? "a < b ? a : b"
      : op === "max"
      ? "a > b ? a : b"
      : op === "clamp"
      ? "x < lo ? lo : x > hi ? hi : x"
      : op === "abs"
      ? `a < 0 ? 0u - (${result})a : (${result})a`
      : `a > b ? (${result})a - (${result})b : (${result})b - (${result})a`;
    this.helpers.set(
      name,
      `static inline ${result} ${name}(${
        params.map((p) => arg + " " + p).join(", ")
      }) {\n    return ${body};\n}`,
    );
    return name + "(" + call.args.map((x) => this.render(x)).join(", ") + ")";
  }

  saturating(call: CallExpr): string | undefined {
    const bits = call.integer?.bits;
    if (!bits || ![8, 16, 32, 64].includes(bits) || call.args.length !== 2) {
      return;
    }
    const operation = call.func === "__sat_add" ? "add" : "sub";
    const name = `reflow_sat_${operation}${bits}`;
    const type = this.type(bits, true);
    this.helpers.set(
      name,
      `static inline ${type} ${name}(${type} a, ${type} b) {
    ${type} result;
    if (__builtin_${operation}_overflow(a, b, &result)) {
        return a < 0 ? INT${bits}_MIN : INT${bits}_MAX;
    }
    return result;
}`,
    );
    return `${name}(${this.unsigned(call.args[0], bits)}, ${
      this.unsigned(call.args[1], bits)
    })`;
  }

  /** Overflow or carry at the arithmetic destination width. */
  overflow(value: ExprNode | undefined, signed = true): string | undefined {
    if (
      !(value instanceof BinaryExpr) || value.floating ||
      value.op !== "+" && value.op !== "-"
    ) return;
    const bits =
      (!signed || value.integer?.signed ? value.integer?.bits : undefined) ??
        Math.max(
          ...[value.left, value.right].map((side) =>
            side instanceof ConstExpr
              ? 0
              : side.integer?.bits ?? typeShape(side.typeInfo)?.scalar?.bits ??
                64
          ),
        );
    if (![8, 16, 32, 64].includes(bits)) return;
    const operation = value.op === "+" ? "add" : "sub";
    const name = `reflow_${operation}_${
      signed ? "overflows" : operation === "add" ? "carry" : "borrow"
    }${bits}`;
    const type = this.type(bits, signed);
    this.helpers.set(
      name,
      `static inline bool ${name}(${type} a, ${type} b) {\n    ${type} result;\n    return __builtin_${operation}_overflow(a, b, &result);\n}`,
    );
    return `${name}(${this.unsigned(value.left, bits)}, ${
      this.unsigned(value.right, bits)
    })`;
  }
}
