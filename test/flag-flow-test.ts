import { ConditionRecovery } from "../src/analysis/ConditionRecovery.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { reachingFlags } from "../src/analysis/FlagFlow.ts";
import { SavedComparisons } from "../src/analysis/SavedComparisons.ts";
import { VarRefExpr } from "../src/ast/HighLevelAST.ts";
import {
  IRBasicBlock,
  IRInstruction,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";

function check(name: string, value: unknown) {
  if (!value) throw Error(name);
  console.log("PASS", name);
}
const arch = ArchModel.fromRegisterProfile({ alias_info: [], reg_info: [] });
const reg = (name: string) => new IRRegister(name, 32);
const cmp = new IRInstruction(
  0,
  2,
  IROpcode.Cmp,
  [reg("eax"), reg("edx")],
  undefined,
  undefined,
  "cmp",
);
cmp.opex = { flags_write: ["cf", "zf"] };
const block = (at: number, ...ops: IRInstruction[]) => {
  const b = new IRBasicBlock(at);
  ops.forEach((op) => b.addInstruction(op));
  return b;
};
const inc = new IRInstruction(8, 10, IROpcode.Add);
inc.opex = { flags_write: ["zf"] };
inc.setsFlags = true;
const use = new IRInstruction(
  20,
  22,
  IROpcode.CJmp,
  [],
  undefined,
  undefined,
  "jb",
);
use.opex = { flags_read: ["cf"] };
const start = block(0, cmp),
  left = block(8, inc),
  right = block(12),
  join = block(20, use);
start.addSuccessor(left);
start.addSuccessor(right);
left.addSuccessor(join);
right.addSuccessor(join);
const graph = [join, right, left, start];
const source = () => reachingFlags(graph, 0, arch, new Set()).get(use);
check("both paths keep carry through a partial flag write", source() === cmp);
const plan = new SavedComparisons(
  arch,
  (op) => new VarRefExpr([0, 2], (op as IRRegister).name),
);
plan.collectGraph(graph, 0, new Set());
check(
  "predicate is captured at the producer",
  plan.at(cmp)?.length === 1 && use.sourceCondition,
);
plan.restore();
check("rendering releases the capture", !use.sourceCondition);
use.opex.flags_read = ["cf", "zf"];
check("a mixed condition has no common producer", !source());
use.opex.flags_read = ["cf"];
inc.opex.flags_undefined = ["cf"];
check("undefined carry kills the old value", !source());
delete inc.opex.flags_undefined;
const call = new IRInstruction(12, 14, IROpcode.Call);
right.addInstruction(call);
check("a call on either path breaks the proof", !source());
right.instructions.pop();
join.addSuccessor(left);
check("a flag-preserving back edge reaches a fixed point", source() === cmp);
use.opex.flags_write = ["cf"];
check("a loop-carried flag differs on the next iteration", !source());
join.successors.clear();
left.predecessors.delete(join);
check("the use observes its input before its own write", source() === cmp);
check(
  "consumed definitions do not leak",
  !reachingFlags(graph, 0, arch, new Set([0])).has(use),
);

for (const mnemonic of ["jb", "setb", "cmovb", "csel"]) {
  const branch = mnemonic === "jb";
  const operands = branch ? [] : [reg("ecx"), reg("edi"), reg("esi")];
  const consumer = new IRInstruction(
    12,
    14,
    branch ? IROpcode.CJmp : IROpcode.Cmov,
    operands.slice(0, mnemonic === "setb" ? 1 : mnemonic === "cmovb" ? 2 : 3),
    undefined,
    undefined,
    mnemonic,
  );
  consumer.condCode = mnemonic === "csel" ? "lo" : "b";
  consumer.opex = { flags_read: ["cf"] };
  const ops = [cmp, inc, consumer];
  const map = (op: unknown) => new VarRefExpr([0, 2], (op as IRRegister).name);
  const recovery = new ConditionRecovery(ops, map, arch);
  const test = () =>
    branch
      ? recovery.branchFactAt(2)?.condition
      : recovery.conditionForConsumer(2);
  check(
    mnemonic + " uses the carry comparison",
    test()?.op === "<" && test()?.integer?.signed === false,
  );
  consumer.opex.flags_read = ["cf", "zf"];
  check(
    mnemonic + " rejects flags from two producers",
    !recovery.nearestCompareBefore(2),
  );
  consumer.opex.flags_read = ["cf"];
  inc.opex.flags_undefined = ["cf"];
  check(
    mnemonic + " rejects undefined flags",
    !recovery.nearestCompareBefore(2),
  );
  delete inc.opex.flags_undefined;
  inc.registerWrites = ["eax"];
  const saved = new SavedComparisons(arch, map);
  saved.collect(block(0, ...ops), new Set());
  check(
    mnemonic + " samples the comparison before its input changes",
    saved.at(cmp)?.length === 1 && consumer.sourceCondition,
  );
  saved.restore();
  delete inc.registerWrites;
}
