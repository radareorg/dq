import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { LoopRecoveryPass } from "../src/passes/LoopRecoveryPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const fn = new IRFunction("shared_loop", 0x100);
const shared = fn.createBlock(0x80);
const latch = fn.createBlock(0x90);
const entry = fn.createBlock(0x100);
assert(
  "nominal entry supersedes an earlier-created shared block",
  fn.entryBlock === entry,
);
shared.addInstruction(new IRInstruction(0x80, 0x84, IROpcode.Ret));
const branch = new IRInstruction(0x90, 0x94, IROpcode.CJmp, [
  new IRConstant(0x100, 32),
]);
branch.jump = 0x100;
branch.fail = 0x80;
latch.addInstruction(branch);
entry.addInstruction(
  new IRInstruction(0x100, 0x104, IROpcode.Jmp, [new IRConstant(0x90, 32)]),
);
entry.addSuccessor(latch);
latch.addSuccessor(entry);
latch.addSuccessor(shared);
const loops = new LoopRecoveryPass().analyze(fn);
assert(
  "dominance starts at function entry rather than shared return",
  loops.length === 1 && loops[0].header === 0x100 &&
    loops[0].blocks.has(0x90) && !loops[0].blocks.has(0x80),
);

const cyclic = new IRFunction("entry_backedge", 0x100);
const root = cyclic.createBlock(0x100);
root.addInstruction(
  new IRInstruction(
    0x100,
    0x104,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister("x0", 64)),
      new ConstantExpression(new IRConstant(3, 64)),
    ),
  ),
);
root.addSuccessor(root);
const snapshots = new ReachingDefsPass().analyze(cyclic);
assert(
  "entry backedge cannot overwrite the initial invocation's unknown input",
  snapshots.get(0x100)?.regs.get("x0") === null,
);
