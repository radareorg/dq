import { conditionCodeToOperator } from "../arch/Instructions.ts";
import { someAst } from "../ast/AstTraversal.ts";
import {
  type AddrRange,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  IRConstant,
  type IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import {
  swiftDirectScalar,
  transferSwiftRegisters,
} from "./SwiftDirectResults.ts";
import { compareSwiftTag } from "./SwiftEnumSwitch.ts";
import { EmptyDiscriminator } from "./SwiftEmptyCases.ts";
import type { PayloadArm } from "./SwiftPayloadLayout.ts";

const int = new TypeInfo("Int", 64);
const full = (name: string) => name.replace(/^w/, "x");
const arithmetic = new Map([
  ["add", BinaryOperator.Add],
  ["sub", BinaryOperator.Sub],
  ["mul", BinaryOperator.Mul],
  ["eor", BinaryOperator.Xor],
]);

// Track only the words available for this case. An optimizer can compute
// results for several cases speculatively, then select just one. Unknown
// input to a pure operation must never become a valid return or argument.
export class PayloadRegisters {
  empty?: EmptyDiscriminator;
  private flags?: (op: BinaryOperator) => boolean | ExprNode | undefined;

  private constructor(
    private arm: PayloadArm,
    private tested: Map<IRInstruction, number>,
    private raw: string | undefined,
    readonly values: Map<string, ExprNode>,
    private tags = new Set<string>(),
  ) {}

  static entry(
    arm: PayloadArm,
    words: number,
    addr: number,
    tested: Map<IRInstruction, number>,
  ) {
    const values = new Map<string, ExprNode>();
    arm.bindings.forEach((name, i) =>
      values.set("x" + i, new VarRefExpr([addr, addr], name, int))
    );
    const state = new PayloadRegisters(arm, tested, "x" + words, values);
    if (arm.empty) {
      state.empty = new EmptyDiscriminator(
        arm.empty.index,
        arm.empty.count,
        words,
      );
    }
    return state;
  }

  fork() {
    const next = new PayloadRegisters(
      this.arm,
      this.tested,
      this.raw,
      new Map(this.values),
      new Set(this.tags),
    );
    next.flags = this.flags;
    return next;
  }

  private read(op: IROperand, range: AddrRange) {
    if (op instanceof IRConstant) {
      return swiftDirectScalar(new ConstExpr(range, op.value), "Int");
    }
    if (!(op instanceof IRRegister)) return;
    if (op.name === "xzr") return new ConstExpr(range, 0, int);
    return swiftDirectScalar(this.values.get(op.name), "Int");
  }

  // Snapshot both operands at CMP, even if a MOV reuses the register
  // containing the tag before CSEL consumes the flags.
  private compare(i: IRInstruction, reg: IRRegister, range: AddrRange) {
    const limit = i.mnemonic === "ands" ? new IRConstant(0, 32) : i.operands[1];
    const empty = this.empty;
    const ordinal = empty?.get(reg.name);
    if (empty && ordinal !== undefined && limit instanceof IRConstant) {
      const n = Number(limit.value);
      if (!Number.isSafeInteger(n)) return;
      return (op: BinaryOperator) => {
        empty.used = true;
        return compareSwiftTag(op, ordinal, n);
      };
    }
    if (
      this.tags.has(full(reg.name)) && this.arm.mask === 255 &&
      limit instanceof IRConstant
    ) {
      const n = Number(limit.value);
      return Number.isSafeInteger(n)
        ? (op: BinaryOperator) => compareSwiftTag(op, this.arm.tag, n)
        : undefined;
    }
    const a = this.read(reg, range), b = this.read(limit, range);
    if (a && b) return (op: BinaryOperator) => new BinaryExpr(range, op, a, b);
  }

  test(i: IRInstruction) {
    const code = i.opcode === IROpcode.CJmp
      ? i.mnemonic?.replace(/^b/, "")
      : i.condCode;
    const [reg, bit] = i.operands;
    let test: boolean | ExprNode | undefined;
    if (
      (i.mnemonic === "cbz" || i.mnemonic === "cbnz") &&
      reg instanceof IRRegister
    ) {
      const ordinal = this.empty?.get(reg.name);
      if (this.empty && ordinal !== undefined) {
        this.empty.used = true;
        test = (ordinal === 0) === (i.mnemonic === "cbz");
      } else if (this.tags.has(full(reg.name)) && this.arm.mask === 255) {
        test = (this.arm.tag === 0) === (i.mnemonic === "cbz");
      } else if (reg.name.startsWith("x")) {
        const range: AddrRange = [i.addr, i.endAddr];
        const value = this.read(reg, range);
        if (value) {
          test = new BinaryExpr(
            range,
            i.mnemonic === "cbz" ? BinaryOperator.Eq : BinaryOperator.Ne,
            value,
            new ConstExpr(range, 0, int),
          );
        }
      }
    } else if (
      (i.mnemonic === "tbz" || i.mnemonic === "tbnz") &&
      reg instanceof IRRegister &&
      bit instanceof IRConstant &&
      (full(reg.name) === this.raw || this.tags.has(full(reg.name)))
    ) {
      const n = Number(bit.value);
      if (
        !Number.isInteger(n) || n < 0 || n >= 8 || !(this.arm.mask & (1 << n))
      ) return;
      test = !!(this.arm.tag & (1 << n)) === (i.mnemonic === "tbnz");
    } else if (code && /^(eq|ne|lt|le|gt|ge)$/.test(code)) {
      const op = conditionCodeToOperator(code);
      if (op) test = this.flags?.(op);
    }
    if (typeof test === "boolean") {
      this.tested.set(i, (this.tested.get(i) ?? 0) | (test ? 1 : 2));
    }
    return test;
  }

  step(i: IRInstruction): boolean {
    const [a, b, c] = i.operands;
    const range: AddrRange = [i.addr, i.endAddr];
    if (!(a instanceof IRRegister)) return false;
    const dst = full(a.name);
    if (!/^x\d+$/.test(dst)) return false;
    // TST sets flags without overwriting the incoming tag. Only use
    // bits known for this arm, since nested cases can share the byte.
    if (
      i.mnemonic === "tst" && i.operands.length === 2 &&
      (dst === this.raw || this.tags.has(dst)) && b instanceof IRConstant
    ) {
      const mask = Number(b.value);
      if (
        !Number.isInteger(mask) || mask <= 0 || (mask & this.arm.mask) !== mask
      ) return false;
      const value = this.arm.tag & mask;
      this.flags = (op) => compareSwiftTag(op, value, 0);
      return true;
    }
    if (i.mnemonic === "cmp" && i.operands.length === 2) {
      this.flags = this.compare(i, a, range);
      return true;
    }
    if (
      this.empty && (i.mnemonic === "orr" || i.mnemonic === "eor") &&
      this.empty.combine(i, dst)
    ) {
      this.values.delete(dst);
      this.tags.delete(dst);
      if (this.raw === dst) this.raw = undefined;
      return true;
    }
    this.empty?.overwrite(dst);
    // A bit test can use the incoming tag directly. A full comparison
    // needs an explicit zero extension of its low byte first.
    if (
      (i.mnemonic === "and" || i.mnemonic === "ands") &&
      i.operands.length === 3 &&
      b instanceof IRRegister && full(b.name) === this.raw &&
      c instanceof IRConstant && Number(c.value) === 255
    ) {
      this.tags.add(dst);
      this.values.delete(dst);
      if (i.mnemonic === "ands") this.flags = this.compare(i, a, range);
    } else if (i.mnemonic === "mov") {
      if (!transferSwiftRegisters(this.values, [i])) return false;
      this.tags.delete(dst);
    } else {
      if (a.name !== dst || i.operands.length !== 3 || i.setsFlags) {
        return false;
      }
      const left = this.read(b, range), right = this.read(c, range);
      const op = arithmetic.get(i.mnemonic ?? "");
      let value: ExprNode | undefined;
      if (op) {
        if (left && right) {
          const expr = new BinaryExpr(range, op, left, right, int);
          expr.wrapsInteger = true;
          value = expr;
        }
      } else if (i.mnemonic === "csel" || i.mnemonic === "csinv") {
        if (
          i.mnemonic === "csinv" &&
          !(c instanceof IRRegister && c.name === "xzr")
        ) return false;
        const no = i.mnemonic === "csinv"
          ? new ConstExpr(range, -1, int)
          : right;
        const test = this.test(i);
        if (typeof test === "boolean") value = test ? left : no;
        else if (test && left && no) {
          value = new ConditionalExpr(range, test, left, no, int);
        }
      } else return false;
      // Bound the expression tree when both operands reuse a definition.
      let nodes = 0;
      if (value && someAst(value, () => ++nodes > 128)) return false;
      if (value) this.values.set(dst, value);
      else this.values.delete(dst);
      this.tags.delete(dst);
    }
    if (this.raw === dst) this.raw = undefined;
    return true;
  }
}
