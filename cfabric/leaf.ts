import { foldIntegerBinary } from "../src/ir/ConstantFolding.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { parseBinary } from "../src/ir/IRTypes.ts";
import { type BitSize, IRConstant, TypeInfo } from "../src/ir/Operands.ts";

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
  private bits: BitSize = 0;
  private argc = 0;

  constructor(private cc: string) {}

  private read(token: string): Value | undefined {
    if (/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(token)) {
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

  append(esil: string): boolean {
    let assignment = esil;
    let dst = "rax";
    let width = 64;
    if (this.cc === "arm64") {
      dst = "x0";
      // r2 spells out the zero-extension from w0 to x0.
      if (esil.endsWith(",w0,=,w0,x0,=")) {
        assignment = esil.slice(0, -8);
        dst = "w0";
        width = 32;
      }
    } else if (this.cc !== "amd64") return false;
    if (this.bits && this.bits !== width) return false;
    this.bits = width;
    const tokens = assignment.split(",");
    const n = tokens.length;
    if (
      (n !== 3 && n !== 5) || tokens[n - 2] !== dst || tokens[n - 1] !== "="
    ) return false;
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
