import {
  BinaryExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  type ExprNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import type { IRPackedOperation, PackedInput } from "../src/ir/Packed.ts";
import { PackedLanes, unsupported, word } from "../src/passes/PackedLanes.ts";

// A synthetic target with no native instruction or register names. Apply
// scalar assignments sequentially so stale reads in a shuffle are visible.
class TestLanes extends PackedLanes {
  values = new Map<string, number>();
  protected ref(name: string) {
    return new VarRefExpr([0, 1], name, word);
  }
  protected set(dst: VarRefExpr, value: ExprNode) {
    this.values.set(dst.name, this.read(value) >>> 0);
  }
  protected scalar(name: string) {
    return this.ref(name);
  }
  protected result(name: string, value: ExprNode) {
    this.set(this.ref(name), value);
  }
  protected load(): ExprNode[] {
    throw unsupported;
  }
  run(op: IRPackedOperation) {
    this.lowerPacked(op);
  }
  seed(name: string, values: number[]) {
    this.put(name, values.map((v) => this.num(v)));
  }
  check(name: string, expected: number[]) {
    const got = expected.map((_, j) =>
      this.values.get(this.lane(name, j).name)
    );
    if (got.join() !== expected.join()) {
      throw Error("unexpected packed result " + got);
    }
  }
  private read(x: ExprNode): number {
    if (x instanceof ConstExpr) return Number(x.value);
    if (x instanceof VarRefExpr && this.values.has(x.name)) {
      return this.values.get(x.name)!;
    }
    if (x instanceof CastExpr) {
      return x.toType.name === "int32_t"
        ? this.read(x.expr) | 0
        : this.read(x.expr) >>> 0;
    }
    if (x instanceof ConditionalExpr) {
      return this.read(this.read(x.condition) ? x.whenTrue : x.whenFalse);
    }
    if (x instanceof BinaryExpr) {
      const a = this.read(x.left), b = this.read(x.right);
      switch (x.op) {
        case ">":
          return Number(a > b);
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "asr":
          return a >> b;
        case ">>":
          return a >>> b;
        case "<<":
          return a << b;
      }
    }
    throw Error("unexpected expression " + x);
  }
}
const state = new TestLanes(),
  src: PackedInput = { kind: "register", name: "source" },
  rhs: PackedInput = { kind: "register", name: "rhs" };
state.seed("source", [0x80000000, 42, 1, 7]);
state.run({
  dst: "source",
  kind: "permute",
  sources: [src],
  elementBits: 32,
  indices: [3, 2, 1, 0],
});
state.check("source", [7, 1, 42, 0x80000000]);
state.seed("rhs", [1, 2, 42, 0]);
for (const operation of ["greaterSigned", "greaterUnsigned"] as const) {
  state.run({
    kind: "binary",
    dst: "mask",
    operation,
    left: src,
    right: rhs,
    words: 4,
  });
  state.check("mask", [
    0xffffffff,
    0,
    0,
    operation === "greaterSigned" ? 0 : 0xffffffff,
  ]);
}
state.run({
  kind: "binary",
  dst: "short",
  operation: "subtract",
  left: src,
  right: rhs,
  words: 2,
});
state.check("short", [6, 0xffffffff, 0, 0]);
state.seed("rhs", [32, 1, 255, 224]);
state.run({
  kind: "shiftBySignedBytes",
  dst: "shift",
  value: src,
  counts: rhs,
  arithmetic: true,
});
state.check("shift", [0, 2, 21, 0xffffffff]);
state.run({ kind: "reduceAdd", dst: "source", source: src });
state.check("source", [0x80000032, 0, 0, 0]);
try {
  state.run({
    kind: "permute",
    dst: "rhs",
    sources: [src],
    elementBits: 32,
    indices: [0, 1, 2, 4],
  });
  throw Error("accepted out-of-range lane");
} catch (e) {
  if (e !== unsupported) throw e;
}
