import {
  captureArmComparisons,
  captureArmOrdering,
} from "../src/semantics/ArmPredicates.ts";
import {
  AssignmentNode,
  BinaryExpr,
  ConstExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
function sample(
  mnemonic: string,
  code: string,
  intervening: string,
  right = false,
) {
  const b = new IRBasicBlock(0);
  const compare = new IRInstruction(
    0,
    4,
    IROpcode.Cmp,
    [
      new IRRegister(right ? "w8" : "w9", 32),
      right
        ? new IRRegister("w9", 32)
        : new IRConstant(mnemonic === "cmn" ? 900 : 0, 32),
    ],
    undefined,
    undefined,
    mnemonic,
  );
  b.addInstruction(compare);
  b.addInstruction(
    new IRInstruction(
      4,
      8,
      IROpcode.Assign,
      [new IRRegister("x9", 64)],
      undefined,
      undefined,
      intervening,
    ),
  );
  const use = new IRInstruction(
    8,
    12,
    IROpcode.Cmov,
    [],
    undefined,
    undefined,
    "cinc",
  );
  (use as any).condCode = code;
  b.addInstruction(use);
  captureArmComparisons(b);
  if (Boolean(compare.sourceStatement) !== Boolean(use.sourceCondition)) {
    throw Error("unpaired predicate");
  }
  return compare.sourceStatement?.toString();
}
if (!sample("cmp", "ne", "mov")?.includes("w9 != 0")) {
  throw Error("clobbered alias");
}
if (!sample("cmn", "lo", "ldr")?.includes("4294966396")) {
  throw Error("carry threshold");
}
if (sample("cmp", "ne", "adds") || sample("cmp", "ge", "mov")) {
  throw Error("unsupported predicate");
}

if (!sample("cmp", "lo", "mov", true)?.includes("w9")) {
  throw Error("clobbered right operand");
}
function ordering(mnemonic: string, code: string, gap?: string, accept = true) {
  const block = new IRBasicBlock(0);
  const a = new IRRegister("w8", 32);
  const add = mnemonic === "adds";
  const rhs = add ? new IRConstant(1, 32) : new IRRegister("w9", 32);
  const dst = code === "lt" && rhs instanceof IRRegister ? rhs : a;
  const op = new IRInstruction(
    0,
    4,
    IROpcode.Invalid,
    [dst, a, rhs],
    undefined,
    undefined,
    mnemonic,
  );
  op.setsFlags = true;
  block.addInstruction(op);
  if (gap) {
    block.addInstruction(
      new IRInstruction(4, 8, IROpcode.Assign, [], undefined, undefined, gap),
    );
  }
  const select = code === "lo" || code === "lt";
  const use = new IRInstruction(
    gap ? 8 : 4,
    gap ? 12 : 8,
    select ? IROpcode.Cmov : IROpcode.CJmp,
    [],
    undefined,
    undefined,
    select ? "cset" : "b." + code,
  );
  use.condCode = code;
  block.addInstruction(use);
  const r: [number, number] = [0, 4];
  const aRef = new VarRefExpr(r, a.name);
  const write = new AssignmentNode(
    r,
    new VarRefExpr(r, dst.name),
    new BinaryExpr(
      r,
      add ? BinaryOperator.Add : BinaryOperator.Sub,
      aRef,
      add ? new ConstExpr(r, 1) : new VarRefExpr(r, "w9"),
    ),
  );
  const predicate = captureArmOrdering(block, 0, write, () => accept);
  if (
    !!predicate !== !!use.sourceCondition ||
    !!predicate !== !!op.sourceStatement
  ) throw Error("incomplete predicate capture");
  return predicate?.initializer?.toString();
}
if (
  ordering("subs", "ls", "str") !== "((uint32_t)w8 <= (uint32_t)w9)" ||
  ordering("subs", "lo") !== "((uint32_t)w8 < (uint32_t)w9)" ||
  ordering("subs", "lt") !== "((int32_t)w8 < (int32_t)w9)" ||
  ordering("adds", "ge") !== "((int32_t)w8 >= -1)"
) throw Error("lost signedness or operand width");
if (
  ordering("subs", "ls", "cmp") || ordering("adds", "ls") ||
  ordering("subs", "ne") ||
  ordering("subs", "gt", undefined, false)
) throw Error("unsafe predicate capture");

if (
  !sample("tst", "eq", "mov")?.includes("(w9 & 0) == 0") ||
  sample("tst", "lo", "mov") || sample("tst", "eq", "adds")
) {
  throw Error("TST capture must preserve the tested bits and flag provenance");
}
