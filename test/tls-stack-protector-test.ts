import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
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
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import { simplifyTlsStackProtector } from "../src/passes/TlsStackProtector.ts";

const arch = new ArchModel();
const reg = (name: string, width = 64) =>
  new RegisterExpression(new IRRegister(name, width));
const num = (n: number) => new ConstantExpression(new IRConstant(n, 64));
const mem = (base: string, offset: number) =>
  new MemoryExpression(
    new IRMemoryRef(new IRRegister(base, 64), offset, undefined, 1, 64),
  );
function sample(taken: boolean, target = 7) {
  const fn = new IRFunction("example", 0);
  const result = reg(taken ? "rax" : "rdx");
  const load = new IRInstruction(
    0,
    1,
    IROpcode.Assign,
    [],
    new AssignExpression(reg("rax"), mem("fs", 40)),
    undefined,
    "mov",
  );
  const slot = mem("rsp", 24);
  const save = new IRInstruction(
    1,
    2,
    IROpcode.Assign,
    [],
    new AssignExpression(slot, reg("rax")),
    undefined,
    "mov",
  );
  save.variableAccess = { source: "afvxj", reads: [], writes: ["local"] };
  const overwrite = new IRInstruction(
    2,
    3,
    IROpcode.Assign,
    [],
    new AssignExpression(reg("rax"), num(17)),
    undefined,
    "mov",
  );
  const restore = new IRInstruction(
    3,
    4,
    IROpcode.Assign,
    [],
    new AssignExpression(result, mem("rsp", 24)),
    undefined,
    "mov",
  );
  restore.variableAccess = { source: "afvxj", reads: ["local"], writes: [] };
  const guard = mem("fs", 40);
  const sub = new IRInstruction(
    4,
    5,
    IROpcode.Sub,
    [],
    new AssignExpression(result, new BinaryOpExpression("-", result, guard)),
    undefined,
    "sub",
  );
  const zf = reg("zf", 1);
  const cond = new ConditionalEffectExpression(
    taken ? new UnaryOpExpression("!", zf) : zf,
    [new AssignExpression(reg("pc"), num(target))],
  );
  const branch = new IRInstruction(
    5,
    6,
    IROpcode.CJmp,
    [],
    cond,
    undefined,
    taken ? "jne" : "je",
  );
  branch.jump = target;
  branch.fail = 6;
  const bad = taken ? target : 6;
  const ok = taken ? 6 : target;
  const fail = new IRInstruction(bad, bad + 1, IROpcode.Call);
  fail.jump = 512;
  fail.callTarget = "__stack_chk_fail";
  const ret = new IRInstruction(ok, ok + 1, IROpcode.Ret);
  for (const i of [load, save, overwrite, restore, sub, branch]) {
    fn.addInstruction(i, 0);
  }
  fn.addInstruction(fail, bad);
  fn.addInstruction(ret, ok);
  fn.addEdge(0, bad);
  fn.addEdge(0, ok);
  return { fn, fail, ret, guard, slot, overwrite, restore, sub, branch, cond };
}
for (const taken of [true, false]) {
  const { fn, ret, overwrite } = sample(taken);
  simplifyTlsStackProtector(fn, arch);
  const [first, zero, last] = fn.entryBlock.instructions;
  if (
    fn.basicBlocks.size !== 1 || !fn.exitBlocks.has(fn.entryBlock) ||
    fn.entryBlock.successors.size ||
    first !== overwrite || last !== ret ||
    !(zero.expr instanceof AssignExpression &&
      zero.expr.dst instanceof RegisterExpression &&
      zero.expr.dst.register.name === (taken ? "rax" : "rdx") &&
      zero.expr.src instanceof ConstantExpression &&
      zero.expr.src.constant.value === 0)
  ) throw new Error("incorrect successful edge");
}

{
  const { fn, ret } = sample(true, 20);
  const other = new IRInstruction(9, 10, IROpcode.Ret);
  fn.addInstruction(other, 9);
  simplifyTlsStackProtector(fn, arch);
  if (
    fn.entryBlock.instructions.at(-1) !== ret || fn.basicBlocks.has(20) ||
    fn.basicBlocks.get(9)?.instructions[0] !== other ||
    fn.entryBlock.endAddr !== ret.endAddr
  ) {
    throw Error("a distant failure block must not absorb intervening code");
  }
}
{
  const { fn, branch } = sample(false, 20);
  simplifyTlsStackProtector(fn, arch);
  if (!fn.entryBlock.instructions.includes(branch)) {
    throw Error("cannot extend the entry block across unrelated code");
  }
}

const negative: Record<string, (x: ReturnType<typeof sample>) => void> = {
  displacement: (x) => x.slot.memref.offset = 16,
  tls: (x) => x.guard.memref.offset = 8,
  polarity: (x) => x.cond.condition = reg("zf", 1),
  otherCall: (x) => x.fail.callTarget = "log",
  extraEffect: (x) =>
    x.sub.exprs = [new AssignExpression(reg("rcx"), num(1)), x.sub.expr!],
  extraRead: (x) =>
    x.overwrite.variableAccess = {
      source: "afvxj",
      reads: ["local"],
      writes: [],
    },
  input: (x) => x.overwrite.expr = new AssignExpression(reg("rax"), reg("rax")),
  frame: (x) =>
    x.fn.entryBlock.instructions.splice(
      3,
      0,
      new IRInstruction(
        3,
        3,
        IROpcode.Assign,
        [],
        new AssignExpression(reg("rsp"), num(10)),
      ),
    ),
  shared: (x) => x.fn.addEdge(8, x.fail.addr),
};
for (const [kind, change] of Object.entries(negative)) {
  const x = sample(true);
  change(x);
  simplifyTlsStackProtector(x.fn, arch);
  if (!x.fn.entryBlock.instructions.includes(x.branch)) {
    throw new Error("unsafe fold: " + kind);
  }
}

for (const mode of ["clear", "other", "unknown"]) {
  const { fn, branch } = sample(true, 20);
  const clear = new IRInstruction(
    6,
    7,
    IROpcode.Assign,
    [],
    new AssignExpression(reg("rax"), num(mode === "other" ? 2 : 0)),
    undefined,
    "xor",
  );
  if (mode === "unknown") {
    clear.exprs = [new AssignExpression(mem("rsp", 48), num(0)), clear.expr!];
  }
  const success = fn.basicBlocks.get(6)!;
  success.instructions[0] = clear;
  const end = new IRInstruction(7, 8, IROpcode.Ret);
  success.addInstruction(end);
  simplifyTlsStackProtector(fn, arch);
  if (
    mode === "clear"
      ? fn.entryBlock.instructions.at(-2) !== clear ||
        fn.entryBlock.instructions.at(-1) !== end
      : !fn.entryBlock.instructions.includes(branch)
  ) throw Error(mode);
}
