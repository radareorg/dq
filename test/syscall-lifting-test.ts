// test/syscall-lifting-test.ts
// Inline syscall instructions are recovered into idiomatic named calls using
// r2's syscall database: the number comes from the SN-role register's
// reaching constant, the name and arity from asl/as, and the arguments from
// the syscall convention's registers.

import {
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

/** Assign `value` (a constant) to register `reg`. */
function movConst(addr: number, reg: string, value: number): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(reg, 64)),
      new ConstantExpression(new IRConstant(value, 64)),
    ),
    undefined,
    "mov",
  );
}

/** An inline syscall instruction: ESIL trap, opType `swi`. */
function syscallInst(addr: number): IRInstruction {
  const inst = new IRInstruction(
    addr,
    addr + 2,
    IROpcode.Invalid,
    [],
    new UnknownEffectExpression("syscall", ["()"], "rax,()"),
    undefined,
    "syscall",
  );
  (inst as any).opType = "swi";
  (inst as any).unlifted = ["()"];
  return inst;
}

// A fake x86-64/linux r2: SN=rax, syscall args rdi/rsi/rdx/r10/r8/r9, and a
// tiny syscall table (41 = socket/3 args, 60 = exit/1 arg).
const fakeR2 = {
  getSyscallNumberRegister: () => "rax",
  getSyscallArgRegisters: () => ["rdi", "rsi", "rdx", "r10", "r8", "r9"],
  getSyscallInfo: (num: number) =>
    num === 41
      ? { name: "socket", argCount: 3 }
      : num === 60
      ? { name: "exit", argCount: 1 }
      : undefined,
} as any;

function mapSyscallWith(
  insts: IRInstruction[],
  extra: Record<string, unknown> = {},
): CallExpr {
  const callArgRecovery = new CallArgRecovery();
  const exprMapper = new ExprMapper({
    currentInsts: insts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  const mapper = new InstructionMapper({
    r2: fakeR2,
    currentInsts: insts,
    exprMapper,
    callArgRecovery,
    ...extra,
  });
  const stmt = mapper.mapInstruction(insts[insts.length - 1]) as ExprStmtNode;
  return stmt.expr as CallExpr;
}

// A named syscall recovers its name and declared-arity arguments.
{
  const insts = [
    movConst(0x1000, "rdi", 1),
    movConst(0x1004, "rsi", 2),
    movConst(0x1008, "rdx", 3),
    movConst(0x100c, "rax", 41),
    syscallInst(0x1010),
  ];
  const call = mapSyscallWith(insts);
  assert("named syscall uses the syscall name", call.func === "socket");
  assert("named syscall has callKind syscall", call.callKind === "syscall");
  assert(
    "named syscall recovers exactly its declared arity",
    call.args.length === 3,
  );
  assert(
    "named syscall recovers argument values",
    call.args.every((a) => a instanceof ConstExpr) &&
      (call.args[0] as ConstExpr).value === 1 &&
      (call.args[1] as ConstExpr).value === 2 &&
      (call.args[2] as ConstExpr).value === 3,
  );
}

// A one-argument syscall stops at its declared arity, ignoring stale
// higher argument registers.
{
  const insts = [
    movConst(0x1000, "rdi", 0),
    movConst(0x1004, "rsi", 0x1234),
    movConst(0x1008, "rax", 60),
    syscallInst(0x100c),
  ];
  const call = mapSyscallWith(insts);
  assert("exit resolves by number", call.func === "exit");
  assert("exit keeps only one argument", call.args.length === 1);
  assert(
    "exit argument is the status value",
    call.args[0] instanceof ConstExpr &&
      (call.args[0] as ConstExpr).value === 0,
  );
}

// An unknown syscall number keeps the effect via the generic syscall(number)
// form rather than dropping it.
{
  const insts = [
    movConst(0x1000, "rax", 0x777),
    syscallInst(0x1004),
  ];
  const call = mapSyscallWith(insts);
  assert("unknown syscall falls back to syscall()", call.func === "syscall");
  assert(
    "unknown syscall passes the number first",
    call.args[0] instanceof ConstExpr &&
      (call.args[0] as ConstExpr).value === 0x777,
  );
}

// With no resolvable number the generic form still fires, threading the
// number register by name so the effect is visible.
{
  const insts = [syscallInst(0x1004)];
  const call = mapSyscallWith(insts);
  assert(
    "syscall with unknown number still emits a call",
    call.func === "syscall" &&
      call.args[0] instanceof VarRefExpr &&
      (call.args[0] as VarRefExpr).name === "rax",
  );
}

console.log("syscall-lifting: all assertions passed");

// A killed or path-dependent snapshot must not fall back to a linear scan.
{
  const insts = [movConst(0x1000, "rax", 41), syscallInst(0x1004)];
  const call = mapSyscallWith(insts, {
    argSnapshots: new Map([[0x1004, {
      regs: new Map([["rax", null]]),
      mem: new Map(),
    }]]),
  });
  assert(
    "unknown snapshot blocks stale syscall number",
    call.func === "syscall",
  );
}
{
  const arg = movConst(0x1000, "rdi", 0xffffffff);
  ((arg.expr as AssignExpression).src as ConstantExpression).constant
    .integerFormat = { base: 10, bits: 32 };
  const call = mapSyscallWith([
    arg,
    movConst(0x1004, "rax", 60),
    syscallInst(0x1008),
  ]);
  assert(
    "syscall folding preserves explicit integer presentation",
    (call.args[0] as ConstExpr).integerFormat?.base === 10,
  );
}
