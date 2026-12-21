import { foldIntegerBinary } from "../src/ir/ConstantFolding.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { parseBinary } from "../src/ir/IRTypes.ts";
import { type BitSize, IRConstant, TypeInfo } from "../src/ir/Operands.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { EsilParser } from "../src/r2/esil.ts";

class Value {
  constructor(public text: string, public constant?: IRConstant) {}
}

function literal(value: IRConstant): Value {
  return new Value(
    value.value.toString() + (value.size === 64 ? "ULL" : "U"),
    value,
  );
}

// Keep only expressions with one machine width and well-defined unsigned C
// semantics. ESIL pops the left operand first. A variable shift could exceed
// the C operand width, so it needs more information than this path has.
function binary(
  token: string,
  left: Value,
  right: Value,
  bits: BitSize,
): Value | undefined {
  const op = parseBinary(token);
  if (!op || !["+", "-", "*", "&", "|", "^", "<<", ">>"].includes(op)) {
    return undefined;
  }
  if (left.constant && right.constant) {
    const result = foldIntegerBinary(
      op,
      left.constant,
      right.constant,
      integerSemantics(bits),
    );
    return result ? literal(result) : undefined;
  }
  if (
    (op === "<<" || op === ">>") &&
    (!right.constant || Number(right.constant.value) >= bits)
  ) return undefined;
  if (left.text.length + right.text.length > 2048) return undefined;
  return new Value(`(${left.text} ${op} ${right.text})`);
}

// Recognize complete register assignments, never a partial ESIL prefix.
// Reject other effects, unknown inputs, mixed widths and missing returns.
export class Leaf {
  private result?: Value;
  private parser?: EsilParser;
  private registers?: Map<string, Value>;
  private bits: BitSize = 0;
  private argc = 0;

  constructor(private cc: string) {}

  private read(token: string): Value | undefined {
    const saved = this.registers?.get(token);
    if (saved) return saved;
    if (/^(0[x][a-fA-F0-9]+|[0-9]+)$/.test(token)) {
      return literal(
        new IRConstant(BigInt.asUintN(this.bits, BigInt(token)), this.bits),
      );
    }
    let index = -1;
    if (this.cc === "arm64") {
      const prefix = this.bits === 32 ? "w" : "x";
      if (token === prefix + "0" && this.result) return this.result;
      if (token === prefix + "zr") return literal(new IRConstant(0, this.bits));
      if (token.length === 2 && token[0] === prefix) {
        index = "01234567".indexOf(token[1]);
      }
    } else {
      if (token === "rax") return this.result;
      index = ["rdi", "rsi", "rdx", "rcx", "r8", "r9"].indexOf(token);
    }
    if (index < 0) return undefined;
    if (index + 1 > this.argc) this.argc = index + 1;
    return new Value("arg" + (index + 1));
  }

  private evaluate(expr: IRExpression, depth: number): Value | undefined {
    if (depth > 12) return undefined;
    if (expr instanceof RegisterExpression) {
      return this.read(expr.register.name);
    }
    if (expr instanceof ConstantExpression) {
      const n = expr.constant.value;
      if (typeof n === "number" && !Number.isSafeInteger(n)) return undefined;
      return literal(
        new IRConstant(BigInt.asUintN(this.bits, BigInt(n)), this.bits),
      );
    }
    if (!(expr instanceof BinaryOpExpression) || expr.floating) {
      return undefined;
    }
    const left = this.evaluate(expr.left, depth + 1);
    const right = this.evaluate(expr.right, depth + 1);
    if (!left || !right) return undefined;
    return binary(expr.op, left, right, this.bits);
  }

  // Lift nested arithmetic and compound assignments with the production
  // parser. Only caller-saved registers may be written. Flags are dead at
  // return and any later expression that reads them will fail evaluation.
  private lift(esil: string): boolean {
    if (!this.parser) this.parser = new EsilParser();
    const lift = this.parser.liftAll(esil);
    if (!lift.complete || lift.effects.length !== 1) return false;
    const effect = lift.effects[0];
    if (
      !(effect instanceof AssignExpression) ||
      !(effect.dst instanceof RegisterExpression)
    ) return false;
    const dst = effect.dst.register.name;
    if (this.cc === "arm64") {
      if (
        this.bits === 32
          ? !/^w([0-9]|1[0-7])$/.test(dst)
          : !/^x([0-9]|1[0-7])$/.test(dst)
      ) return false;
    } else if (
      !["rax", "rcx", "rdx", "rdi", "rsi", "r8", "r9", "r10", "r11"].includes(
        dst,
      )
    ) return false;
    const value = this.evaluate(effect.src, 0);
    if (!value) return false;
    if (dst === "w0" || dst === "x0" || dst === "rax") {
      this.result = value;
    } else {
      if (!this.registers) this.registers = new Map<string, Value>();
      this.registers.set(dst, value);
    }
    return true;
  }

  append(esil: string): boolean {
    if (!esil) return false;
    const tokens = esil.split(",");
    let n = tokens.length;
    let dst = "rax";
    let width = 64;
    if (this.cc === "arm64") {
      dst = "x0";
      // r2 spells out the zero-extension from wN to xN. Only discard
      // that second assignment if all three register numbers agree.
      if (
        n >= 6 && tokens[n - 4] === "=" && tokens[n - 1] === "=" &&
        tokens[n - 5] === tokens[n - 3] && tokens[n - 3].startsWith("w") &&
        tokens[n - 2] === "x" + tokens[n - 3].slice(1)
      ) {
        n -= 3;
        dst = "w0";
        width = 32;
      }
    } else if (this.cc !== "amd64") return false;
    if (this.bits && this.bits !== width) return false;
    this.bits = width;
    // Simple assignments to the return register need no AST or register map.
    if (
      (n !== 3 && n !== 5) || tokens[n - 2] !== dst || tokens[n - 1] !== "="
    ) {
      return this.lift(
        n === tokens.length ? esil : tokens.slice(0, n).join(","),
      );
    }
    const right = this.read(tokens[0]);
    if (!right) return false;
    if (n === 3) {
      this.result = right;
    } else {
      const left = this.read(tokens[1]);
      if (!left) return false;
      this.result = binary(tokens[2], left, right, width);
    }
    return this.result !== undefined;
  }

  render(name: string): string {
    if (!this.result) return "";
    const type = TypeInfo.integer(this.bits, false).name;
    const params: string[] = [];
    for (let i = 1; i <= this.argc; i++) params.push(type + " arg" + i);
    const signature = params.length ? params.join(", ") : "void";
    const id = name.replace(/[^a-zA-Z0-9_]/g, "_");
    return `${type} ${id}(${signature}) {\n    return ${this.result.text};\n}`;
  }
}
