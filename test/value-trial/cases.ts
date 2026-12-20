import { BinaryOperator } from "../../src/ir/IRTypes.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../../src/ir/IR.ts";
import { liftPair } from "./pair.ts";
import type { Query } from "./baseline.ts";
export interface Trial {
  fn: IRFunction;
  queries: Query[];
  expected: string[][];
}
const pair = ["11,1", "22,2"];
export function capture(): Trial {
  const fn = liftPair(), block = fn.basicBlocks.get(fn.addr + 28)!;
  return {
    fn,
    queries: [{
      block,
      before: block.instructions.findIndex((i) => i.isCall()),
      names: ["x0", "x1"],
    }],
    expected: [pair],
  };
}

export function fixture(kind: string, reverse = false): Trial {
  const fn = new IRFunction(kind, 1);
  let pc = 100;
  const reg = (name: string) =>
    new RegisterExpression(new IRRegister(name, 64));
  function emit(
    b: number,
    dst?: string,
    src?: string | number,
    op = IROpcode.Nop,
  ) {
    const expr = dst
      ? new AssignExpression(
        reg(dst),
        typeof src === "number"
          ? new ConstantExpression(new IRConstant(src, 64))
          : reg(src!),
      )
      : undefined;
    const inst = new IRInstruction(
      pc,
      ++pc,
      dst ? IROpcode.Assign : op,
      [],
      expr,
    );
    fn.addInstruction(inst, b);
    return inst;
  }
  const queries: Query[] = [], expected: string[][] = [];
  function read(
    b: number,
    values: string[],
    names = ["x0", "x1"],
    op = IROpcode.Call,
  ) {
    const block = fn.createBlock(b);
    queries.push({ block, before: block.instructions.length, names });
    expected.push(values);
    if (op === IROpcode.Cmp) {
      const i = emit(b, undefined, undefined, op);
      i.expr = new AssignExpression(
        reg("zf"),
        new BinaryOpExpression(
          BinaryOperator.Eq,
          reg(names[0]),
          new ConstantExpression(new IRConstant(0, 64)),
        ),
      );
      return i;
    }
    return emit(b, undefined, undefined, op);
  }
  if (kind === "swap" || kind === "self" || kind === "two-entry") {
    emit(1, "x0", 11);
    emit(1, "x1", 1);
    fn.addEdge(1, 2);
    if (kind === "two-entry") fn.addEdge(1, 3);
    fn.addEdge(2, 3);
    const body = kind === "self" ? 2 : 3;
    emit(body, "x2", "x0");
    emit(body, "x0", "x1");
    emit(body, "x1", "x2");
    fn.addEdge(body, 2);
    if (reverse) {
      for (const b of fn.basicBlocks.values()) {
        b.predecessors = new Set([...b.predecessors].reverse());
      }
    }
    const join = kind === "self" ? 3 : 2;
    if (join === 2) {
      emit(2);
      fn.addEdge(2, 4);
    } else fn.addEdge(3, 4);
    const result = ["1,11", "11,1"];
    emit(4, "x2", "x0");
    emit(4, "x3", "x1");
    read(4, result).callStorage = {
      argumentRegisters: ["x0", "x1"],
      preservedRegisters: ["x2", "x3"],
    };
    emit(4, "x0", "x2");
    emit(4, "x1", "x3");
    read(4, result);
  } else if (kind === "distant") {
    emit(1, "x0", 11);
    for (let i = 0; i < 127; i++) emit(1, "x1", i);
    for (let i = 0; i < 128; i++) read(1, ["11"], ["x0"], IROpcode.Cmp);
  } else if (kind === "long" || kind === "leaf") {
    const count = kind === "leaf" ? 1 : 64;
    for (let i = 0; i < count; i++) {
      emit(1, "x0", i);
      emit(1, "x1", 1);
      read(1, [i + ",1"], ["x0", "x1"], IROpcode.Cmp);
      read(1, [i + ",1"]);
    }
  } else {
    emit(1);
    for (const b of reverse ? [3, 2] : [2, 3]) {
      fn.addEdge(1, b);
      emit(b, "x0", 11 * (b - 1));
      emit(b, "x1", b - 1);
      fn.addEdge(b, 4);
    }
    if (kind === "bridge") {
      emit(4);
      fn.addEdge(4, 5);
    }
    if (kind === "clobber" || kind === "preserve") {
      const call = emit(4, undefined, undefined, IROpcode.Call);
      call.callStorage = {
        argumentRegisters: [],
        preservedRegisters: kind === "preserve" ? ["x0", "x1"] : [],
      };
    }
    if (kind === "opaque") emit(4).unlifted = ["unknown"];
    if (kind === "rewrite") emit(4, "x0", 7);
    const b = kind === "bridge" ? 5 : 4;
    const values = kind === "rewrite"
      ? ["7,1", "7,2"]
      : kind === "clobber" || kind === "opaque"
      ? []
      : pair;
    read(
      b,
      values.map((v) => v.split(",")[0]).filter((v, i, a) =>
        a.indexOf(v) === i
      ),
      ["x0"],
      IROpcode.Cmp,
    );
    read(b, values);
  }
  return { fn, queries, expected };
}
export const kinds = [
  "leaf",
  "long",
  "distant",
  "diamond",
  "bridge",
  "rewrite",
  "clobber",
  "preserve",
  "opaque",
  "self",
  "two-entry",
  "swap",
];
