import { isInlineSyscall } from "../src/arch/Syscalls.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
// test/syscall-lifting-test.ts
// Inline syscall instructions are recovered into idiomatic named calls using
// r2's syscall database: the number comes from the SN-role register's
// reaching constant, the name and arity from asl/as, and the arguments from
// the syscall convention's registers.

import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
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
  inst.opType = "swi";
  inst.unlifted = ["()"];
  return inst;
}

// A fake x86-64/linux r2: SN=rax, syscall args rdi/rsi/rdx/r10/r8/r9, and a
// tiny syscall table (41 = socket/3 args, 60 = exit/1 arg).
import { testClient } from "./harness/client.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
const fakeR2 = testClient({
  getSyscallNumberRegister: () => "rax",
  getSyscallConvention: () => ({
    returnRegister: "rax",
    bits: 64,
    os: "linux",
    argRegisters: ["rdi", "rsi", "rdx", "r10", "r8", "r9"],
  }),
  getSyscallArgRegisters: () => ["rdi", "rsi", "rdx", "r10", "r8", "r9"],
  getSyscallInfo: (num: number) =>
    num === 41
      ? { name: "socket", argCount: 3 }
      : num === 60
      ? { name: "exit", argCount: 1 }
      : undefined,
});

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
  const stmt = mapper.mapInstruction(insts[insts.length - 1]);
  if (stmt instanceof AssignmentNode) return stmt.value as CallExpr;
  if (stmt instanceof ExprStmtNode) return stmt.expr as CallExpr;
  throw Error("syscall statement missing");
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

// A raw selector can have known low bits while its full value remains live.
{
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "word", size: 32, offset: 0 },
      { name: "low", size: 8, offset: 0 },
      { name: "high", size: 8, offset: 8 },
      { name: "param", size: 32, offset: 32 },
      { name: "field", size: 8, offset: 32 },
    ],
  });
  const recovery = new CallArgRecovery();
  recovery.archModel = () => arch;
  const range: [number, number] = [0x1000, 0x1004];
  const unknown = () =>
    mapSyscallWith([syscallInst(0x1004)], {
      callArgRecovery: recovery,
      r2: {
        ...fakeR2,
        getSyscallNumberRegister: () => "word",
        getSyscallArgRegisters: () => ["param"],
      },
    });
  const write = (target: string, value: number) =>
    new AssignmentNode(
      range,
      new VarRefExpr(range, target),
      new ConstExpr(range, value),
    );
  const propagate = (
    call: CallExpr,
    ...writes: (AssignmentNode | ExprStmtNode)[]
  ) => {
    const stmts = [...writes, new ExprStmtNode(call.addrRange, call)];
    new AstFixup().propagateRegisterTemporaries(stmts, arch);
  };
  const plain = new CallExpr(range, "consume", [
    new VarRefExpr(range, "param"),
  ]);
  propagate(plain, write("field", 7));
  assert(
    "ordinary untyped arguments cannot take a narrower constant",
    plain.args[0] instanceof VarRefExpr && plain.args[0].name === "param",
  );
  const raw = unknown();
  assert(
    "unresolved register slots carry their profile widths",
    raw.args.length === 2 && raw.args.every((arg) => arg.integer?.bits === 32),
  );
  propagate(raw, write("low", 60), write("field", 7));
  assert(
    "low bits alone cannot prove a number, arity or terminal call",
    raw.syscall?.number === undefined && !raw.doesNotReturn &&
      raw.func === "syscall" && raw.args[0] instanceof VarRefExpr &&
      raw.args[0].name === "word" && raw.args[1] instanceof VarRefExpr &&
      raw.args[1].name === "param",
  );
  const text = (call: CallExpr, recompile = false) =>
    new CCodeGenerator(false, recompile).generateExpression(call, 0);
  assert(
    "pseudocode labels a low-bit hint",
    text(raw).includes("low 8 bits") &&
      text(raw).includes("syscall(60, param)"),
  );
  assert(
    "recompilation uses the entire live selector",
    text(raw, true) === "syscall(word, param)",
  );
  const shifted = unknown();
  propagate(shifted, write("high", 60));
  assert(
    "a shifted byte is not a selector",
    text(shifted) === "syscall(word, param)",
  );
  const complete = unknown();
  propagate(complete, write("word", 0x1200), write("low", 60));
  assert(
    "a complete value takes precedence over a display hint",
    complete.syscall?.numberHint === undefined &&
      text(complete) === text(complete, true) &&
      !text(complete).includes("syscall(60,"),
  );
  const clobbered = unknown();
  propagate(
    clobbered,
    write("low", 60),
    new ExprStmtNode(range, new CallExpr(range, "other", [])),
  );
  assert(
    "a hint cannot cross a call",
    text(clobbered) === "syscall(word, param)",
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "esp" }],
    reg_info: ["esp", "eax", "ebx", "ecx", "edx", "esi"].map((name, i) => ({
      name,
      size: 32,
      offset: i * 32,
      type_str: "gpr",
    })),
  });
  const recovery = new CallArgRecovery();
  recovery.archModel = () => arch;
  const r2 = {
    getSyscallNumberRegister: () => "eax",
    getSyscallArgRegisters: () => ["ebx", "ecx"],
    getSyscallConvention: () => ({
      returnRegister: "eax",
      bits: 32,
      os: "linux",
    }),
    getSyscallInfo: () => ({
      name: "socketcall",
      argCount: 2,
      formats: "ip",
      argumentNames: ["call", "args"],
    }),
  };
  const insts = [0, 1, 2].map((index) =>
    new IRInstruction(
      0x3000 + index * 4,
      0x3004 + index * 4,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new MemoryExpression(
          new IRMemoryRef(
            new IRRegister("esp", 32),
            index * 4,
            undefined,
            1,
            32,
          ),
        ),
        new ConstantExpression(new IRConstant([2, 1, 0][index], 32)),
      ),
    )
  );
  insts.push(movConst(0x300c, "ecx", 0));
  (insts[3].expr as AssignExpression).src = new RegisterExpression(
    new IRRegister("esp", 32),
  );
  insts.push(
    movConst(0x3010, "ebx", 1),
    movConst(0x3014, "eax", 102),
    syscallInst(0x3018),
  );
  const blocks = new Map(insts.map((inst) => [inst.addr, 0x3000]));
  const map = (options = {}) =>
    mapSyscallWith(insts, {
      r2,
      callArgRecovery: recovery,
      instructionBlocks: blocks,
      ...options,
    });
  const expanded = map();
  assert(
    "socketcall vector expands to typed socket",
    expanded.func === "socket" && expanded.args.length === 3 &&
      expanded.parameterTypes?.length === 3,
  );
  assert(
    "expanded call retains kernel entry and selector",
    expanded.syscall?.number === 102 &&
      expanded.syscall.multiplexer?.name === "socketcall" &&
      expanded.syscall.multiplexer.selector === 1,
  );
  assert(
    "multiplexer slot metadata does not describe expanded arguments",
    expanded.syscall?.formats === undefined &&
      expanded.syscall?.argumentNames === undefined,
  );
  assert(
    "raw return convention survives expansion",
    expanded.returnStorage === "eax" && expanded.typeInfo?.size === 32,
  );
  blocks.set(insts[0].addr, 0x2fff);
  assert(
    "vector definitions across block boundary are rejected",
    map().func === "socketcall",
  );
  blocks.set(insts[0].addr, 0x3000);
  assert(
    "missing block evidence leaves raw socketcall",
    map({ instructionBlocks: undefined }).func === "socketcall",
  );
  assert(
    "non-Linux multiplexer is not expanded",
    map({
      r2: { ...r2, getSyscallConvention: () => ({ bits: 32, os: "darwin" }) },
    }).func === "socketcall",
  );
  assert(
    "a different syscall word width leaves the vector untouched",
    map({
      r2: { ...r2, getSyscallConvention: () => ({ bits: 64, os: "linux" }) },
    }).func === "socketcall",
  );
  const selector = (insts[4].expr as AssignExpression)
    .src as ConstantExpression;
  selector.constant.value = 21;
  assert("unknown selector leaves raw socketcall", map().func === "socketcall");
}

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

{
  const call = mapSyscallWith([
    movConst(0x1000, "rax", 41),
    syscallInst(0x1004),
  ]);
  assert(
    "raw syscall return uses the machine word",
    call.typeInfo?.size === 64,
  );
  assert(
    "raw syscall records ABI result storage",
    call.returnStorage === "rax",
  );
  assert(
    "socket parameters have kernel integer types",
    call.parameterTypes?.every((type) => type?.name === "int") === true,
  );
}

for (const text of ["syscall", "int 0x80", "svc 0", "ecall", "sc"]) {
  assert(`recognized syscall gate ${text}`, isInlineSyscall({ disasm: text }));
}
for (const text of ["int 0x81", "int3", "trap", "scvtf d0, x0"]) {
  assert(
    `unrelated trap is not a syscall ${text}`,
    !isInlineSyscall({ disasm: text }),
  );
}
{
  const call = new CallExpr(
    [0, 4],
    "mmap",
    [new ConstExpr([0, 4], 0xffffffff)],
    TypeInfo.integer(64),
  );
  call.callKind = "syscall";
  const fn = new FunctionNode(
    [0, 4],
    "raw",
    {
      name: "raw",
      kind: TypeKind.Function,
      returnType: TypeInfo.integer(64),
      parameters: [],
    },
    new BlockNode([0, 4], [new ReturnNode([0, 4], call)]),
  );
  new TypePropagator({
    getFunctionType: () => ({ ret: "void *", args: [{ type: "int" }] }),
  }).propagate(fn);
  assert(
    "raw syscall does not inherit a libc pointer return",
    call.typeInfo?.name === "int64_t",
  );
  assert(
    "unknown kernel parameters do not inherit libc signedness",
    (call.args[0] as ConstExpr).value === 0xffffffff,
  );
}

{
  const push = new IRInstruction(
    0x2000,
    0x2002,
    IROpcode.Assign,
    [new IRConstant(41, 64)],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(new IRRegister("rsp", 64), -8, undefined, 1, 64),
      ),
      new ConstantExpression(new IRConstant(41, 64)),
    ),
    undefined,
    "push",
  );
  const pop = new IRInstruction(
    0x2002,
    0x2003,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister("rax", 64)),
      new MemoryExpression(
        new IRMemoryRef(new IRRegister("rsp", 64), 0, undefined, 1, 64),
      ),
    ),
    undefined,
    "pop",
  );
  const gate = syscallInst(0x2003);
  const insts = [push, pop, gate];
  const snapshots = new Map([[gate.addr, {
    regs: new Map([["rax", (pop.expr as AssignExpression).src]]),
    mem: new Map(),
  }]]);
  for (const sameBlock of [true, false]) {
    const blocks = new Map([[push.addr, 0x2000], [
      pop.addr,
      sameBlock ? 0x2000 : 0x2002,
    ], [gate.addr, sameBlock ? 0x2000 : 0x2002]]);
    const call = mapSyscallWith(insts, {
      argSnapshots: snapshots,
      instructionBlocks: blocks,
    });
    assert(
      `push/pop literal ${sameBlock ? "recovered" : "rejected across blocks"}`,
      call.func === (sameBlock ? "socket" : "syscall"),
    );
  }
  const load = pop.expr!;
  pop.exprs = [
    load,
    new AssignExpression(
      new RegisterExpression(new IRRegister("rsp", 64)),
      new RegisterExpression(new IRRegister("rsp", 64)),
    ),
  ];
  pop.expr = pop.exprs[1];
  const block = new Map(insts.map((inst) => [inst.addr, 0x2000]));
  assert(
    "pop recovery examines every instruction effect",
    mapSyscallWith(insts, { argSnapshots: snapshots, instructionBlocks: block })
      .func === "socket",
  );
  const rejected = () =>
    mapSyscallWith(insts, { argSnapshots: snapshots, instructionBlocks: block })
      .func === "syscall";
  push.operands[0] = new IRConstant(60, 64);
  assert("an operand cannot override the stored literal", rejected());
  push.operands[0] = new IRConstant(41, 64);
  pop.operands[0] = new IRRegister("rbx", 64);
  assert("a conflicting reload destination rejects the transfer", rejected());
  pop.operands.length = 0;
  const read = (load as AssignExpression).src as MemoryExpression;
  read.memref.offset = 8;
  assert("a different reload offset rejects the transfer", rejected());
  read.memref.offset = 0;
  ((push.expr as AssignExpression).dst as MemoryExpression).memref.size = 16;
  assert(
    "mismatched stack width is not forwarded",
    mapSyscallWith(insts, { argSnapshots: snapshots, instructionBlocks: block })
      .func === "syscall",
  );
}

// The same IR expression must give the same answer with or without a snapshot.
{
  const c = (n: number | bigint) =>
    new ConstantExpression(new IRConstant(n, 32));
  const add = (a: number, b: number, floating = false) =>
    new BinaryOpExpression(
      BinaryOperator.Add,
      c(a),
      c(b),
      integerSemantics(8),
      floating ? 32 : undefined,
    );
  for (const snapshot of [true, false]) {
    const recover = (expr: IRExpression) => {
      const assign = movConst(0x1000, "rax", 0);
      (assign.expr as AssignExpression).src = expr;
      const gate = syscallInst(0x1004);
      const argSnapshots = snapshot
        ? new Map([[gate.addr, {
          regs: new Map([["rax", expr]]),
          mem: new Map(),
        }]])
        : undefined;
      return mapSyscallWith([assign, gate], { argSnapshots });
    };
    assert(
      `8-bit sum wraps before lookup (snapshot=${snapshot})`,
      recover(add(250, 47)).syscall?.number === 41,
    );
    assert(
      `floating arithmetic cannot select a call (snapshot=${snapshot})`,
      recover(add(40, 1, true)).syscall?.number === undefined,
    );
    const fp = new ConstantExpression(
      new IRConstant(41, 32, TypeInfo.float(32)),
    );
    assert(
      `a whole-valued float is still not an integer selector (snapshot=${snapshot})`,
      recover(fp).syscall?.number === undefined,
    );
    assert(
      `an inexact integer cannot identify a selector (snapshot=${snapshot})`,
      recover(c(2 ** 54)).syscall?.number === undefined,
    );
    assert(
      `exact bigint literals resolve by value (snapshot=${snapshot})`,
      recover(c(41n)).syscall?.number === 41,
    );
  }
}
