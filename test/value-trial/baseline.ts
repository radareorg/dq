import {
  ReachingDefsPass,
  type Snapshot,
} from "../../src/passes/ReachingDefsPass.ts";
import {
  ConstantExpression,
  type IRBasicBlock,
  type IRFunction,
} from "../../src/ir/IR.ts";
import { arch } from "./pair.ts";

export type Query = { block: IRBasicBlock; before: number; names: string[] };
export type Answers = string[];
export type Reader = (query: Query) => Answers;
export type Build = (fn: IRFunction) => Reader;

export function tuple(s: Snapshot | undefined, names: string[]) {
  const values = names.map((n) => s?.regs.get(n));
  return values.every((v) => v instanceof ConstantExpression)
    ? values.map((v) => v.constant.value).join(",")
    : undefined;
}
export function baseline(fn: IRFunction, captureExits = true) {
  const exits = new Map<number, Snapshot>();
  const snapshots = new ReachingDefsPass(arch).analyze(
    fn,
    captureExits ? exits : undefined,
  );
  const read: Reader = ({ block, before, names }) => {
    const value = tuple(snapshots.get(block.instructions[before].addr), names);
    return value === undefined ? [] : [value];
  };
  return { read, exits, snapshots };
}
