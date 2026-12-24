import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { simplifyDirectBranches } from "../src/passes/DirectBranchCleanup.ts";

const arch = new ArchModel();
function check(ok: boolean, message: string) {
  if (!ok) throw new Error(message);
}
function write(name: string, value: number) {
  return new AssignExpression(
    new RegisterExpression(new IRRegister(name, 64)),
    new ConstantExpression(new IRConstant(value, 64)),
  );
}

function diamond() {
  const fn = new IRFunction("example", 0);
  const guard = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    [write("pc", 8)],
  );
  const branch = new IRInstruction(0, 4, IROpcode.CJmp, [], guard);
  branch.jump = 8;
  branch.fail = 4;
  fn.addInstruction(branch, 0);
  for (const addr of [4, 8]) {
    const jump = new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Jmp,
      [],
      write("pc", 12),
    );
    jump.jump = 12;
    fn.addInstruction(jump, addr);
    fn.addEdge(0, addr);
    fn.addEdge(addr, 12);
  }
  const ret = new IRInstruction(12, 16, IROpcode.Ret);
  fn.addInstruction(ret, 12);
  const right = fn.basicBlocks.get(8)!;
  return { fn, branch, guard, right, jump: right.instructions[0], ret };
}

{
  const { fn, ret } = diamond();
  const entry = fn.entryBlock;
  simplifyDirectBranches(fn, arch);
  simplifyDirectBranches(fn, arch);
  check(fn.basicBlocks.size === 1 && fn.entryBlock === entry, "keep one entry");
  check(fn.exitBlocks.size === 1 && fn.exitBlocks.has(entry), "move exit");
  check(
    !entry.successors.size && !entry.predecessors.size,
    "remove obsolete edges",
  );
  check(
    entry.instructions.length === 1 && entry.instructions[0] === ret &&
      entry.endAddr === 16,
    "keep original instruction and extent",
  );
  check(
    entry.bypassedJumps?.map((i) => i.addr).join() === "0,4,8",
    "retain jump provenance",
  );
}

{
  const fn = new IRFunction("fallthrough", 0);
  const jump = new IRInstruction(0, 4, IROpcode.Jmp, [], write("pc", 4));
  jump.jump = 4;
  fn.addInstruction(jump, 0);
  const copy = new IRInstruction(4, 8, IROpcode.Assign, [], write("r1", 1));
  fn.addInstruction(copy, 4);
  fn.addInstruction(new IRInstruction(8, 12, IROpcode.Ret), 8);
  fn.addEdge(0, 4);
  fn.addEdge(4, 8);
  simplifyDirectBranches(fn, arch);
  const exit = fn.basicBlocks.get(8)!;
  check(
    fn.entryBlock.instructions[0] === copy && !fn.basicBlocks.has(4),
    "merge private destination",
  );
  check(
    fn.entryBlock.successors.has(exit) && exit.predecessors.size === 1 &&
      exit.predecessors.has(fn.entryBlock),
    "rewire both ends of a fallthrough",
  );
}

const excluded: Record<string, (d: ReturnType<typeof diamond>) => void> = {
  delayed: ({ branch }) => branch.delaySlots = 1,
  indirect: ({ jump }) => jump.opType = "ujmp",
  opaque: ({ jump }) => jump.unlifted = ["?"],
  effects: ({ jump }) => jump.exprs = [jump.expr!, write("r1", 2)],
  load: ({ guard }) =>
    guard.condition = new MemoryExpression(new IRMemoryRef()),
  mismatch: ({ jump }) => jump.expr = write("pc", 16),
  switch: ({ right }) =>
    right.switchOp = { addr: 8, minVal: 0, maxVal: 0, cases: [] },
  handler: ({ fn }) =>
    fn.exceptionHandlers.push({
      index: 0,
      from: 0,
      to: 12,
      handler: 12,
      filter: 0,
    }),
  loop: ({ fn }) => fn.addEdge(12, 0),
  asymmetric: ({ fn, right }) => right.predecessors.add(fn.basicBlocks.get(4)!),
  referenced: ({ ret }) => ret.refs = [{ type: "DATA", addr: 8 }],
  assignment: ({ right, jump }) => {
    jump.addr = 10;
    right.instructions.unshift(
      new IRInstruction(8, 10, IROpcode.Assign, [], write("r1", 1)),
    );
  },
};
for (const [name, change] of Object.entries(excluded)) {
  const example = diamond();
  change(example);
  const { fn, branch } = example;
  simplifyDirectBranches(fn, arch);
  check(
    fn.basicBlocks.size === 4 && fn.entryBlock.instructions[0] === branch,
    "keep " + name,
  );
}
