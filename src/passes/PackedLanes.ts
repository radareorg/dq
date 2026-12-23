import { variableReadNames } from "../ast/AstTraversal.ts";
import {
  type AddrRange,
  BinaryExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator as Op, UnaryOperator } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import type { IRPackedOperation, PackedInput } from "../ir/Packed.ts";

export const word = TypeInfo.integer(32, false),
  wide = TypeInfo.integer(64, false);
export const lanes = [0, 1, 2, 3];
export const unsupported = Symbol("unsupported packed integer operation");
export function requireLift(test: unknown): asserts test {
  if (!test) throw unsupported;
}

// Targets supply scalar register storage and verified immutable loads.
// No instruction names or calling convention decisions belong here.
export abstract class PackedLanes {
  protected r: AddrRange = [0, 0];
  protected abstract ref(name: string, type?: TypeInfo): VarRefExpr;
  protected abstract set(dst: VarRefExpr, value: ExprNode): void;
  protected abstract scalar(name: string): ExprNode;
  protected abstract result(name: string, value: ExprNode): void;
  protected abstract load(base: string | undefined, offset: number): ExprNode[];
  private constants = new Map<string, number>();

  protected num(n: number) {
    return new ConstExpr(this.r, n, word);
  }
  protected binary(op: Op, l: ExprNode, r: ExprNode, type = word) {
    return new BinaryExpr(this.r, op, l, r, type);
  }
  protected cast(type: TypeInfo, x: ExprNode) {
    return new CastExpr(this.r, type, x);
  }
  protected invert(x: ExprNode) {
    return new UnaryExpr(this.r, UnaryOperator.BitwiseNot, x, word);
  }
  protected shiftExpr(op: Op, x: ExprNode, n: ExprNode, type = word) {
    const result = this.binary(op, x, n, type);
    result.integer = integerSemantics(type.size, op === Op.Sar, type.size);
    return result;
  }
  protected pair(lo: ExprNode, hi: ExprNode) {
    return this.binary(
      Op.Or,
      this.cast(wide, lo),
      this.shiftExpr(Op.Shl, this.cast(wide, hi), this.num(32), wide),
      wide,
    );
  }
  protected lane(bank: string, j: number) {
    requireLift(/^\w+$/.test(bank) && Number.isInteger(j) && j >= 0 && j < 4);
    return this.ref("lane_" + bank + "_" + j);
  }
  private input(source: PackedInput): ExprNode[] {
    switch (source.kind) {
      case "register":
        return lanes.map((j) => this.lane(source.name, j));
      case "zero":
        return lanes.map(() => this.num(0));
      case "load": {
        const values = this.load(source.base, source.offset);
        requireLift(values.length === 4);
        return values;
      }
    }
  }

  // Snapshot reads of earlier destinations before any lane changes. An
  // omitted lane is preserved, without requiring an initialized old value.
  protected put(dst: string, values: (ExprNode | undefined)[]) {
    requireLift(values.length === 4);
    const saved = values.map((v, i) => {
      if (!v) return;
      const reads = variableReadNames(v);
      if (
        !lanes.slice(0, i).some((j) =>
          values[j] && reads.has(this.lane(dst, j).name)
        )
      ) return v;
      const tmp = this.ref("shuffle" + i);
      this.set(tmp, v);
      return tmp;
    });
    saved.forEach((v, i) => {
      if (!v) return;
      const out = this.lane(dst, i);
      if (v instanceof ConstExpr) this.constants.set(out.name, Number(v.value));
      else this.constants.delete(out.name);
      this.set(out, v);
    });
  }
  private permute(op: Extract<IRPackedOperation, { kind: "permute" }>) {
    const src = op.sources.flatMap((s) => this.input(s));
    const order = op.indices, parts = 32 / op.elementBits;
    requireLift(
      order.length === 4 * parts &&
        order.every((j) =>
          Number.isInteger(j) && j >= 0 && j < src.length * parts
        ),
    );
    if (parts === 1) return order.map((j) => src[j]);
    const half = (at: number) => {
      const x = src[at >> 1];
      return at & 1
        ? this.shiftExpr(Op.Shr, x, this.num(16))
        : this.binary(Op.And, x, this.num(0xffff));
    };
    return lanes.map((j) => {
      const lo = order[j * 2], hi = order[j * 2 + 1];
      if (!(lo & 1) && hi === lo + 1) return src[lo >> 1];
      return this.binary(
        Op.Or,
        half(lo),
        this.shiftExpr(Op.Shl, half(hi), this.num(16)),
      );
    });
  }
  protected lowerPacked(op: IRPackedOperation) {
    const dst = op.dst;
    switch (op.kind) {
      case "copy":
        return this.put(dst, this.input(op.source));
      case "reduceAdd": {
        const sum = this.input(op.source).reduce((a, b) =>
          this.binary(Op.Add, a, b)
        );
        return this.put(dst, [sum, this.num(0), this.num(0), this.num(0)]);
      }
      case "broadcast":
        return this.put(
          dst,
          lanes.map(() =>
            typeof op.value === "number"
              ? this.num(op.value)
              : this.scalar(op.value)
          ),
        );
      case "insert": {
        requireLift(
          Number.isInteger(op.word) && op.word >= 0 &&
            op.word + op.bits / 32 <= 4,
        );
        const values: (ExprNode | undefined)[] = lanes.map(() =>
          op.preserve ? undefined : this.num(0)
        );
        const input = this.scalar(op.source);
        values[op.word] = this.cast(word, input);
        if (op.bits === 64) {
          values[op.word + 1] = this.shiftExpr(
            Op.Shr,
            input,
            this.num(32),
            wide,
          );
        }
        return this.put(dst, values);
      }
      case "extract": {
        const [lo, hi] = this.input(op.source);
        return this.result(dst, op.bits === 32 ? lo : this.pair(lo, hi));
      }
      case "permute":
        return this.put(dst, this.permute(op));
      case "shiftBySignedBytes": {
        const counts = this.input(op.counts);
        return this.put(
          dst,
          this.input(op.value).map((x, j) => {
            const v = counts[j];
            const raw = v instanceof ConstExpr
              ? Number(v.value)
              : v instanceof VarRefExpr
              ? this.constants.get(v.name)
              : undefined;
            requireLift(raw !== undefined);
            const n = (raw << 24) >> 24;
            if (n >= 32 || n <= -32 && !op.arithmetic) return this.num(0);
            return this.shiftExpr(
              n >= 0 ? Op.Shl : op.arithmetic ? Op.Sar : Op.Shr,
              x,
              this.num(Math.min(31, Math.abs(n))),
            );
          }),
        );
      }
      case "shiftRightSigned": {
        const [lo, hi] = this.input(op.countLow64);
        const count = this.ref("shift_count");
        const large = this.binary(Op.Gt, this.pair(lo, hi), this.num(31));
        this.set(
          count,
          new ConditionalExpr(this.r, large, this.num(31), lo, word),
        );
        return this.put(
          dst,
          this.input(op.value).map((x) => this.shiftExpr(Op.Sar, x, count)),
        );
      }
      case "select": {
        const mask = this.input(op.mask),
          yes = this.input(op.whenSet),
          no = this.input(op.whenClear);
        return this.put(
          dst,
          lanes.map((j) =>
            this.binary(
              Op.Or,
              this.binary(Op.And, no[j], this.invert(mask[j])),
              this.binary(Op.And, yes[j], mask[j]),
            )
          ),
        );
      }
      case "binary": {
        const a = this.input(op.left), b = this.input(op.right);
        const signed = TypeInfo.integer(32, true);
        return this.put(
          dst,
          lanes.map((j) => {
            if (j >= op.words) return this.num(0);
            const x = a[j], y = b[j];
            switch (op.operation) {
              case "add":
                return this.binary(Op.Add, x, y);
              case "subtract":
                return this.binary(Op.Sub, x, y);
              case "xor":
                return this.binary(Op.Xor, x, y);
              case "and":
                return this.binary(Op.And, x, y);
              case "or":
                return this.binary(Op.Or, x, y);
              case "andNot":
                return this.binary(Op.And, x, this.invert(y));
              case "equal":
              case "greaterUnsigned":
              case "greaterSigned": {
                const test = op.operation === "greaterSigned"
                  ? this.binary(
                    Op.Gt,
                    this.cast(signed, x),
                    this.cast(signed, y),
                  )
                  : this.binary(op.operation === "equal" ? Op.Eq : Op.Gt, x, y);
                return new ConditionalExpr(
                  this.r,
                  test,
                  this.num(0xffffffff),
                  this.num(0),
                  word,
                );
              }
              default:
                throw unsupported;
            }
          }),
        );
      }
      default:
        throw unsupported;
    }
  }
}
