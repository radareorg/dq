import { TypeInfo } from "../src/ir/IR.ts";
// test/callsite-analyzer-test.ts
// Focused tests for reaching-def-backed callsite argument recovery.

import {
  CallSiteAnalyzer,
  type CallSiteAnalyzerContext,
  CallSiteSnapshot,
} from "../src/analysis/CallSiteAnalyzer.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import {
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  ConversionExpression,
  IRBasicBlock,
  IRConstant,
  type IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { testClient } from "./harness/client.ts";
import type {
  AnalyzedSignature,
  Radare2Interface,
} from "../src/r2/RadareInterface.ts";
import { CRecompilePass } from "../src/analysis/CRecompilePass.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";

import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");

function assert(name: string, ok: boolean): void {
  if (!ok) {
    throw new Error(`FAIL ${name}`);
  }
  console.log(`PASS ${name}`);
}

function stringConst(value: string): ConstantExpression {
  const constant = new IRConstant(0x100000, 64);
  constant.resolvedString = value;
  return new ConstantExpression(constant);
}

function numberConst(value: number): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, 64));
}

function assignReg(
  addr: number,
  reg: string,
  value: IRExpression,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(reg, 64)),
      value,
    ),
  );
}

function call(addr: number, target: string): IRInstruction {
  return new IRInstruction(addr, addr + 4, IROpcode.Call, [
    { toString: () => target },
  ]);
}

const arm64R2 = {
  getRegisterProfile: () => ({
    alias_info: [
      { role_str: "A0", reg: "x0" },
      { role_str: "A1", reg: "x1" },
      { role_str: "A2", reg: "x2" },
      { role_str: "A3", reg: "x3" },
      { role_str: "A4", reg: "x4" },
      { role_str: "A5", reg: "x5" },
      { role_str: "R0", reg: "x0" },
      { role_str: "SP", reg: "sp" },
      { role_str: "BP", reg: "fp" },
      { role_str: "PC", reg: "pc" },
    ],
    reg_info: [
      { name: "x0", size: 64, aliases: ["w0"] },
      { name: "w0", size: 32, parent: "x0" },
      { name: "x1", size: 64, aliases: ["w1"] },
      { name: "w1", size: 32, parent: "x1" },
      { name: "x2", size: 64, aliases: ["w2"] },
      { name: "w2", size: 32, parent: "x2" },
      { name: "x3", size: 64, aliases: ["w3"] },
      { name: "w3", size: 32, parent: "x3" },
      { name: "x4", size: 64, aliases: ["w4"] },
      { name: "w4", size: 32, parent: "x4" },
      { name: "x5", size: 64, aliases: ["w5"] },
      { name: "w5", size: 32, parent: "x5" },
      { name: "s0", size: 32 },
      { name: "x8", size: 64, aliases: ["w8"] },
      { name: "w8", size: 32, parent: "x8" },
      { name: "x9", size: 64, aliases: ["w9"] },
      { name: "w9", size: 32, parent: "x9" },
      { name: "sp", size: 64 },
      { name: "fp", size: 64, aliases: ["x29"] },
      { name: "pc", size: 64 },
    ],
  }),
};

function analyzer(
  insts: IRInstruction[],
  snapshots?: Map<number, CallSiteSnapshot>,
  facts: Partial<Radare2Interface> = arm64R2,
  instructionBlocks?: ReadonlyMap<number, number>,
  currentFunctionParams?: CallSiteAnalyzerContext["currentFunctionParams"],
  localVarMap = new StackSlotNameMap(),
) {
  const r2 = testClient(facts);
  const callArgRecovery = new CallArgRecovery(r2);
  const exprMapper = new ExprMapper({
    r2,
    currentInsts: insts,
    localVarMap,
    getArgRegisters: () => callArgRecovery.getArgRegisters(),
  });
  return new CallSiteAnalyzer({
    r2,
    currentInsts: insts,
    localVarMap,
    exprMapper,
    callArgRecovery,
    argSnapshots: snapshots,
    instructionBlocks,
    currentFunctionParams,
  });
}

{
  const recovery = new CallArgRecovery(testClient(arm64R2));
  const types = ["void *", "const void *", "size_t"];
  const copy = call(0x1004, "sym.imp._memcpy");
  assert(
    "void pointers retain their symbols by default",
    !recovery.wantsStringLiteral(types, 1, copy),
  );
  assert(
    "an extra argument does not inherit the previous pointer type",
    recovery.wantsStringLiteral(["void *"], 1, copy),
  );
  const other = call(0x1008, "my_memcpy");
  const block = new IRBasicBlock(copy.addr);
  block.addInstruction(copy);
  block.addInstruction(other);
  const exprMapper = new ExprMapper({
    currentInsts: block.instructions,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => recovery.getArgRegisters(),
  });
  const instructions = new InstructionMapper({
    currentInsts: block.instructions,
    callArgRecovery: recovery,
    exprMapper,
  });
  recovery.recompile = new CRecompilePass(
    recovery.archModel(),
    recovery.retainedStackEffects,
  );
  recovery.recompile.apply([block], new Set(), exprMapper, instructions);
  assert(
    "byte copies accept literal sources and retain writable destination symbols",
    recovery.wantsStringLiteral(types, 1, copy) &&
      !recovery.wantsStringLiteral(types, 0, copy) &&
      !recovery.wantsStringLiteral(types, 1, other),
  );
}

{
  const recovery = new CallArgRecovery(testClient(arm64R2));
  const reg = new RegisterExpression(new IRRegister("w0", 32));
  const decrement = new IRInstruction(
    0x1000,
    0x1004,
    IROpcode.Sub,
    [],
    new AssignExpression(
      reg,
      new BinaryOpExpression(BinaryOperator.Sub, reg, numberConst(1)),
    ),
  );
  const args = recovery.recoverRegisterArgs({
    insts: [decrement, call(0x1004, "fib")],
    callIdx: 1,
    mapExpr: () => new VarRefExpr([0, 0], "inlined"),
    mapOperand: (op) => new VarRefExpr([0, 0], op.toString()),
  });
  const arg = recovery.buildArgList(args)[0];
  assert(
    "the argument of a recursive call does not repeat an in-place decrement",
    arg instanceof VarRefExpr && arg.name === "w0",
  );
}

{
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [],
    reg_info: [
      { name: "wide", size: 64, offset: 0 },
      { name: "low", size: 8, offset: 0, parent: "wide" },
      { name: "high", size: 8, offset: 8, parent: "wide" },
    ],
  });
  const args = new CallArgRecovery(undefined, arch);
  for (const name of ["low", "high"]) {
    const patch = new IRInstruction(
      4,
      8,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister(name, 8)),
        numberConst(1),
      ),
    );
    const values = args.recoverRegisterArgs({
      insts: [assignReg(0, "wide", numberConst(17)), patch, call(8, "f")],
      callIdx: 2,
      mapExpr: () => new ConstExpr([0, 0], 99),
      mapOperand: (op) => new VarRefExpr([0, 0], op.toString()),
    }, { candidateRegisters: ["wide"] });
    assert(
      "partial " + name + " leaves the assembled argument live",
      values.get("wide")?.toString() === "wide",
    );
  }
}

{
  const recovery = new CallArgRecovery(testClient(arm64R2));
  const memory = (base: string, offset: number) =>
    new MemoryExpression(
      new IRMemoryRef(new IRRegister(base, 64), offset, undefined, 1, 64),
    );
  for (
    const [base, offset, stale] of [["x8", 4, true], ["x8", 8, false], [
      "x9",
      16,
      true,
    ]] as const
  ) {
    const store = new IRInstruction(
      4,
      8,
      IROpcode.Assign,
      [],
      new AssignExpression(memory(base, offset), numberConst(1)),
    );
    const args = recovery.recoverRegisterArgs({
      insts: [assignReg(0, "x0", memory("x8", 0)), store, call(8, "f")],
      callIdx: 2,
      mapExpr: () => new ConstExpr([0, 0], 99),
      mapOperand: (op) => new VarRefExpr([0, 0], op.toString()),
    });
    assert(
      "argument load across " + base + "+" + offset,
      args.get("x0")?.toString() === (stale ? "x0" : "99"),
    );
  }
}

{
  const producer = call(0x3000, "calculate");
  const save = new IRInstruction(
    0x3004,
    0x3008,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(new IRRegister("sp", 64), 0, undefined, 1, 64),
      ),
      new RegisterExpression(new IRRegister("x0", 64)),
    ),
  );
  const format = assignReg(0x3008, "x0", stringConst("value %d"));
  const print = call(0x300c, "printf");
  const insts = [producer, save, format, print];
  const fact = analyzer(insts).analyze().get(print.addr)!;
  assert(
    "the format address overwrites the result only after its spill",
    fact.args[1] instanceof CallExpr &&
      fact.args[1].addrRange[0] === producer.addr &&
      !!fact.consumedAddrs?.includes(producer.addr),
  );
  const split = analyzer(
    insts,
    undefined,
    arm64R2,
    new Map(insts.map((i) => [i.addr, i === producer ? 1 : 2])),
  ).analyze().get(print.addr)!;
  assert(
    "a spill does not consume a call across a join",
    !(split.args[1] instanceof CallExpr) &&
      !split.consumedAddrs?.includes(producer.addr),
  );

  const local = new IRMemoryRef(new IRRegister("fp", 64), 32, undefined, 1, 64);
  const names = new StackSlotNameMap();
  names.setMemoryRef(local, "count");
  const reload = new IRInstruction(
    0x3000,
    0x3004,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister("x0", 64)),
      new MemoryExpression(local),
    ),
  );
  const reloaded = [reload, save, format, print];
  for (const join of [false, true]) {
    const blocks = new Map(
      reloaded.map((i) => [i.addr, join && i === reload ? 1 : 2]),
    );
    const arg = analyzer(reloaded, undefined, arm64R2, blocks, undefined, names)
      .analyze().get(print.addr)!.args[1];
    assert(
      join
        ? "do not forward a reload across a join"
        : "printf captures the reloaded local before x0 is overwritten",
      (arg instanceof VarRefExpr && arg.name === "count") === !join,
    );
  }
}

// Use renamed register banks so the same profile exercises both conventions.
{
  const general = ["x0", "x1", "x2", "x3"];
  const floating = ["fp_a", "fp_b", "fp_c", "fp_d"];
  const recover = (name: string, format: string, sharedPositions: boolean) => {
    const invoke = call(0x4100, name);
    invoke.callStorage = {
      argumentRegisters: general,
      registerVarargs: {
        floating,
        sharedPositions,
        stackOffset: sharedPositions ? 32 : 0,
      },
    };
    const regs = new Map([
      ["x0", stringConst(format)],
      ["x1", numberConst(11)],
      ["x2", numberConst(22)],
      ["x3", numberConst(33)],
    ]);
    return analyzer(
      [invoke],
      new Map([[invoke.addr, { regs, mem: new Map() }]]),
    )
      .recoverCallArgs(invoke).args.slice(1).map((arg) =>
        arg instanceof ConstExpr
          ? arg.value
          : arg instanceof VarRefExpr
          ? arg.name
          : undefined
      );
  };
  const sysv = recover("printf", "%f %d %f", false);
  assert(
    "independent floating slots interleave with previously recovered integers",
    sysv.length === 3 && sysv[0] === "fp_a" && sysv[1] === 11 &&
      sysv[2] === "fp_b",
  );
  const win = recover("printf", "%f %d %f", true);
  assert(
    "shared floating slots skip the format and each duplicated integer home",
    win.length === 3 && win[0] === "fp_b" && win[1] === 22 && win[2] === "fp_d",
  );
  const width = recover("printf", "%% %*.*f %d", false);
  assert(
    "width and precision advance only the integer bank",
    width.length === 4 && width[0] === 11 && width[1] === 22 &&
      width[2] === "fp_a" && width[3] === 33,
  );
  const scan = recover("scanf", "%*d %lf %d", false);
  assert(
    "scanf destinations occupy general slots",
    scan.length === 2 && scan[0] === 11 && scan[1] === 22,
  );
}

{
  const spill = (addr: number, offset: number, value: number) =>
    new IRInstruction(addr, addr + 4, IROpcode.Assign, [
      new IRMemoryRef(new IRRegister("sp", 64), offset, undefined, 1, 64),
      new IRConstant(value, 64),
    ]);
  for (const sharedPositions of [true, false]) {
    const invoke = call(0x4300, "printf");
    const stackOffset = sharedPositions ? 32 : 0;
    invoke.callStorage = {
      argumentRegisters: ["x0", "x1"],
      registerVarargs: {
        sharedPositions,
        stackOffset,
        intBits: 32,
        floating: ["fp_a", "fp_b"],
      },
    };
    const regs = new Map([
      ["x0", stringConst(sharedPositions ? "%d %d" : "%d %d %f")],
      ["x1", numberConst(42)],
    ]);
    const snapshots = new Map([[invoke.addr, { regs, mem: new Map() }]]);
    const stores = [
      ...(sharedPositions ? [spill(0x42f0, 0, 99)] : []),
      spill(0x42f4, stackOffset, 77),
      spill(0x42f8, stackOffset + 8, 88),
    ];
    const result = analyzer([...stores, invoke], snapshots).recoverCallArgs(
      invoke,
    );
    const value = result.args[2], last = result.args[3];
    assert(
      "consume only required overflow slots and continue in an independent bank",
      value instanceof ConstExpr && value.value === 77 &&
        result.consumedAddrs?.length === 1 &&
        result.consumedAddrs[0] === 0x42f4 &&
        (sharedPositions
          ? result.args.length === 3
          : last instanceof VarRefExpr && last.name === "fp_a"),
    );
    const narrow = new IRInstruction(0x42f4, 0x42f8, IROpcode.Assign, [
      new IRMemoryRef(new IRRegister("sp", 64), stackOffset, undefined, 1, 32),
      new IRConstant(77, 32),
    ]);
    for (const fmt of ["%d %d", "%d %p", "%d %lf"]) {
      regs.set("x0", stringConst(fmt));
      const word = analyzer([narrow, invoke], snapshots).recoverCallArgs(
        invoke,
      );
      assert(
        "only an int permits a four-byte store in the eight-byte slot",
        !!word.consumedAddrs?.includes(narrow.addr) === (fmt === "%d %d"),
      );
    }
    regs.set("x0", stringConst("%d %d"));
    const gap = analyzer(
      [...stores.filter((s) => s.addr !== 0x42f4), invoke],
      snapshots,
    )
      .recoverCallArgs(invoke);
    assert(
      "a missing overflow slot cannot borrow a later value or a home slot",
      gap.args.length === 2 && !gap.consumedAddrs?.length,
    );
  }
}

// User-defined varargs use the target ABI rather than a printf name heuristic.
{
  const invoke = call(0x4010, "user_log");
  invoke.callTarget = "user_log";
  invoke.callSummary = {
    address: 0x5000,
    name: "user_log",
    attributes: functionAttributes("V"),
    variadic: true,
    variadicOnStack: true,
    doesNotReturn: false,
  };
  const instructions = [
    assignReg(0x4000, "x0", numberConst(1)),
    assignReg(0x4004, "x1", numberConst(99)),
    new IRInstruction(
      0x4008,
      0x400c,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new MemoryExpression(
          new IRMemoryRef(new IRRegister("sp", 64), 0, undefined, 1, 64),
        ),
        numberConst(7),
      ),
    ),
    invoke,
  ];
  const metadata = {
    ...arm64R2,
    getCallableSignature: () => ({
      return: "int",
      args: [{ name: "level", type: "int" }, { name: "...", type: "" }],
    }),
  };
  const recovered = analyzer(instructions, undefined, metadata).recoverCallArgs(
    invoke,
  );
  assert(
    "Darwin user varargs use stack slots and reject stale argument registers",
    recovered.args.map((arg) => arg instanceof ConstExpr && arg.value).join(
      ",",
    ) === "1,7",
  );
  const copy = new IRRegister("x8", 64);
  const copySp = new IRInstruction(
    0x4004,
    0x4008,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(copy),
      new RegisterExpression(new IRRegister("sp", 64)),
    ),
  );
  const indexed = new IRInstruction(
    0x400c,
    0x4010,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(copy, 0, new IRRegister("x9", 64), 8, 64),
      ),
      numberConst(42),
    ),
  );
  const dynamic = analyzer(
    [instructions[0], copySp, instructions[2], indexed, invoke],
    undefined,
    metadata,
  ).recoverCallArgs(invoke);
  assert(
    "an indexed write through a stack pointer copy can overwrite a variadic spill",
    dynamic.args.length === 1 && !dynamic.consumedAddrs?.includes(indexed.addr),
  );
  const throughCopy = (offset: number, bits: number) =>
    new IRInstruction(
      0x400c,
      0x4010,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new MemoryExpression(new IRMemoryRef(copy, offset, undefined, 1, bits)),
        numberConst(42),
      ),
    );
  const adjacent = analyzer(
    [instructions[0], copySp, instructions[2], throughCopy(8, 64), invoke],
    undefined,
    metadata,
  ).recoverCallArgs(invoke);
  assert(
    "adjacent variadic words through the stack pointer and a copy survive",
    adjacent.args.map((arg) => arg instanceof ConstExpr && arg.value).join(
      ",",
    ) === "1,7,42",
  );
  const partial = throughCopy(4, 32);
  const overwritten = analyzer(
    [instructions[0], copySp, instructions[2], partial, invoke],
    undefined,
    metadata,
  ).recoverCallArgs(invoke);
  assert(
    "a partial write through a stack copy invalidates the variadic word",
    overwritten.args.length === 1 &&
      !overwritten.consumedAddrs?.includes(partial.addr),
  );
  const stale = analyzer(
    [
      instructions[0],
      copySp,
      assignReg(0x4008, "sp", numberConst(0x1000)),
      throughCopy(0, 64),
      invoke,
    ],
    undefined,
    metadata,
  ).recoverCallArgs(invoke);
  assert(
    "a pointer copied before a stack adjustment no longer names outgoing slots",
    stale.args.length === 1,
  );
  invoke.callSummary.variadicOnStack = false;
  const registers = analyzer(instructions, undefined, metadata).recoverCallArgs(
    invoke,
  );
  assert(
    "other ARM64 ABIs retain register varargs",
    registers.args.some((arg) => arg instanceof ConstExpr && arg.value === 99),
  );
  for (const [binary, callee] of [[true, false], [false, undefined]] as const) {
    const print = call(invoke.addr, "printf");
    if (callee !== undefined) {
      print.callSummary = {
        ...invoke.callSummary,
        name: "printf",
        variadicOnStack: callee,
      };
    }
    const printArgs = analyzer(
      [assignReg(0x4000, "x0", stringConst("%d")), instructions[2], print],
      undefined,
      { ...arm64R2, variadicOnStack: () => binary },
    ).recoverCallArgs(print);
    assert(
      `printf respects register varargs with binary=${binary}, callee=${callee}`,
      printArgs.args.length === 1 &&
        !printArgs.consumedAddrs?.includes(instructions[2].addr),
    );
  }
  for (const withFormat of [false, true]) {
    const print = call(invoke.addr, "sym.imp._fprintf");
    const printArgs = analyzer(
      [
        assignReg(0x4000, "x0", numberConst(42)),
        ...(withFormat ? [assignReg(0x4004, "x1", stringConst("%d"))] : []),
        instructions[2],
        print,
      ],
      undefined,
      { ...arm64R2, variadicOnStack: () => true },
    ).recoverCallArgs(print);
    const tail = printArgs.args[2];
    assert(
      "fprintf needs the stream and format before consuming any spill",
      withFormat
        ? tail instanceof ConstExpr && tail.value === 7 &&
          printArgs.consumedAddrs?.includes(instructions[2].addr) === true
        : printArgs.args.length === 1 && !printArgs.consumedAddrs?.length,
    );
  }
  const imported = call(invoke.addr, "user_log");
  imported.callTarget = "user_log";
  for (const onStack of [true, false]) {
    const fact = analyzer([...instructions.slice(0, -1), imported], undefined, {
      ...metadata,
      variadicOnStack: () => onStack,
    }).recoverCallArgs(imported);
    assert(
      "a prototype ellipsis uses the ABI even without a function summary",
      !!fact.consumedAddrs?.includes(instructions[2].addr) === onStack &&
        (!onStack ||
          fact.args[1] instanceof ConstExpr && fact.args[1].value === 7),
    );
  }
  invoke.callSummary.variadicOnStack = true;
  const bounded = analyzer(
    instructions,
    undefined,
    metadata,
    new Map([[0x4000, 1], [0x4004, 1], [0x4008, 1], [0x4010, 2]]),
  ).recoverCallArgs(invoke);
  assert(
    "vararg spills cannot cross a basic-block boundary",
    !bounded.args.some((arg) => arg instanceof ConstExpr && arg.value === 7),
  );
}

{
  const invoke = call(0x5010, "sym.imp.objc_msgSend");
  invoke.callSummary = {
    address: 0x6000,
    name: "objc_msgSend",
    attributes: functionAttributes("V"),
    variadic: true,
    variadicOnStack: true,
    doesNotReturn: false,
  };
  const instructions = [
    assignReg(0x5000, "x0", numberConst(1)),
    assignReg(0x5004, "x1", stringConst("setObject:forKey:")),
    assignReg(0x5008, "x2", numberConst(7)),
    assignReg(0x500c, "x3", numberConst(8)),
    invoke,
  ];
  const recovered = analyzer(instructions, undefined, {
    ...arm64R2,
    getCallableSignature: () => ({
      return: "void *",
      args: [{ name: "self", type: "void *" }, {
        name: "selector",
        type: "void *",
      }, { name: "...", type: "" }],
    }),
  }).recoverCallArgs(invoke);
  assert(
    "Objective-C dispatch ellipsis keeps selector arguments in registers",
    recovered.args.length === 4 && recovered.args[2] instanceof ConstExpr &&
      recovered.args[2].value === 7 &&
      recovered.args[3] instanceof ConstExpr && recovered.args[3].value === 8,
  );
}

const mixedParams = [
  { name: "env", storage: "x0" },
  { name: "receiver", storage: "x1" },
  { name: "wide1", storage: "x2" },
  { name: "wide2", storage: "x3" },
  { name: "count", storage: "x4" },
  { name: "ratio", storage: "s0" },
  { name: "enabled", storage: "x5" },
];
const mixedCall = call(0x1000, "sixArguments");
const mixedFact = analyzer(
  [mixedCall],
  undefined,
  {
    ...arm64R2,
    getCallableSignature: () => ({
      args: Array.from(
        { length: 6 },
        (_, i) => ({ name: "arg" + i, type: "int" }),
      ),
    }),
  },
  undefined,
  mixedParams,
).analyze().get(mixedCall.addr)!;
assert(
  "entry argument seeding resolves x5 after an interleaved s0 parameter",
  mixedFact.args[5] instanceof VarRefExpr &&
    mixedFact.args[5].name === "enabled" &&
    mixedFact.provenance.includes("entry-parameter"),
);

const mixedCompare = new IRInstruction(0x1000, 0x1004, IROpcode.Cmp, [
  new IRRegister("w5", 32),
  new IRConstant(0, 32),
]);
const mixedSelect = new IRInstruction(0x1004, 0x1008, IROpcode.Cmov, [
  new IRRegister("x0", 64),
  new IRConstant(7, 64),
  new IRConstant(3, 64),
]);
mixedSelect.condCode = "ne";
const selectedCall = call(0x1008, "selected");
const selectedFact = analyzer(
  [mixedCompare, mixedSelect, selectedCall],
  undefined,
  arm64R2,
  undefined,
  mixedParams,
).analyze().get(selectedCall.addr)!;
const [selectedArg] = selectedFact.args;
assert(
  "callsite conditions resolve mixed-ABI parameters by explicit storage",
  selectedFact.provenance.includes("conditional-move") &&
    selectedArg instanceof ConditionalExpr &&
    selectedArg.condition instanceof BinaryExpr &&
    selectedArg.condition.left instanceof VarRefExpr &&
    selectedArg.condition.left.name === "enabled" &&
    selectedArg.whenTrue instanceof ConstExpr &&
    selectedArg.whenTrue.value === 7 &&
    selectedArg.whenFalse instanceof ConstExpr &&
    selectedArg.whenFalse.value === 3,
);
{
  const selected = new IRInstruction(0x1004, 0x1008, IROpcode.Cmov, [
    new IRRegister("x0", 64),
    new IRRegister("x1", 64),
    new IRRegister("x2", 64),
  ]);
  selected.sourceCondition = new VarRefExpr([0x1000, 0x1004], "saved_test");
  const invoke = call(0x1008, "uses_selected");
  const fact = analyzer([selected, invoke], undefined, arm64R2).analyze().get(
    invoke.addr,
  )!;
  assert(
    "a saved predicate keeps the selected argument at its definition",
    fact.provenance.includes("conditional-move") &&
      fact.args[0] instanceof VarRefExpr && fact.args[0].name === "x0",
  );
}

{
  const branch = new IRInstruction(4, 8, IROpcode.CJmp);
  branch.jump = 12;
  const narrow = new IRInstruction(
    8,
    12,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister("w0", 32)),
      numberConst(7),
    ),
  );
  const invoke = call(12, "callee");
  const [arg] = analyzer([branch, narrow, invoke]).recoverCallArgs(invoke).args;
  assert(
    "the bypassed narrow write cannot choose the joined argument width",
    arg instanceof VarRefExpr && arg.name === "x0",
  );
}

const staleSnapshotCall = call(0x1004, "getenv");
const staleSnapshotInsts = [
  assignReg(0x1000, "x0", stringConst("COLUMNS")),
  staleSnapshotCall,
];
const staleSnapshotFacts = analyzer(
  staleSnapshotInsts,
  new Map([
    [staleSnapshotCall.addr, {
      regs: new Map([["x0", numberConst(1)]]),
      mem: new Map(),
    }],
  ]),
).analyze();
const staleSnapshotFact = staleSnapshotFacts.get(staleSnapshotCall.addr)!;

assert(
  "scan fallback beats stale numeric reaching-def arg",
  staleSnapshotFact.args[0] instanceof ConstExpr &&
    staleSnapshotFact.args[0].value === "COLUMNS",
);
assert(
  "stale snapshot records scan fallback provenance",
  staleSnapshotFact.provenance.includes("scan-fallback"),
);
assert(
  "stale snapshot fallback has medium confidence",
  staleSnapshotFact.confidence === "medium",
);

// The register backing a saved argument can be cleared before the call.
// A snapshot must retain the old read, even when the new value is a constant.
for (const entry of [true, false]) {
  const saved = new IRRegister("x1", 64);
  if (entry) saved.entry = true;
  else saved.readAt = 4;
  const copy = new RegisterExpression(saved);
  const clear = numberConst(0);
  const invoke = call(12, "puts");
  const insts = [assignReg(4, "x0", copy), assignReg(8, "x1", clear), invoke];
  const fact = analyzer(
    insts,
    new Map([[12, {
      regs: new Map<string, IRExpression>([["x0", copy], ["x1", clear]]),
      mem: new Map(),
    }]]),
  ).analyze().get(12)!;
  assert(
    "saved argument survives a later clear " +
      (entry ? "at entry" : "after a call"),
    fact.args[0] instanceof VarRefExpr &&
      fact.args[0].name === (entry ? "x1" : "x0"),
  );
}

// The ABI frame register may be used for a saved value in frameless code.
for (const restore of [true, false]) {
  const invoke = call(12, "puts");
  const insts = [
    assignReg(4, "x0", new RegisterExpression(new IRRegister("x29", 64))),
    assignReg(
      8,
      restore ? "x29" : "x28",
      new RegisterExpression(new IRRegister("x9", 64)),
    ),
    invoke,
  ];
  const arg = analyzer(insts).analyze().get(12)?.args[0];
  assert(
    "tail argument respects frame register restore " + restore,
    arg instanceof VarRefExpr && arg.name === (restore ? "x0" : "x29"),
  );
}

const strongSnapshotCall = call(0x2004, "getenv");
const strongSnapshotInsts = [
  assignReg(0x2000, "x0", numberConst(1)),
  strongSnapshotCall,
];
const strongSnapshotFacts = analyzer(
  strongSnapshotInsts,
  new Map([
    [strongSnapshotCall.addr, {
      regs: new Map([["x0", stringConst("COLUMNS")]]),
      mem: new Map(),
    }],
  ]),
).analyze();
const strongSnapshotFact = strongSnapshotFacts.get(strongSnapshotCall.addr)!;

assert(
  "concrete reaching-def arg beats weaker scan fallback",
  strongSnapshotFact.args[0] instanceof ConstExpr &&
    strongSnapshotFact.args[0].value === "COLUMNS",
);
assert(
  "strong snapshot records reaching-def provenance",
  strongSnapshotFact.provenance.includes("reaching-def-register"),
);
assert(
  "strong snapshot has high confidence",
  strongSnapshotFact.confidence === "high",
);

{
  const invoke = call(0x2010, "callee");
  const fact = analyzer(
    [
      assignReg(0x2008, "x0", numberConst(1)),
      assignReg(0x200c, "x1", stringConst("second")),
      invoke,
    ],
    new Map([[invoke.addr, {
      regs: new Map([["x0", stringConst("first")], ["x1", numberConst(2)]]),
      mem: new Map(),
    }]]),
  ).analyze().get(invoke.addr)!;
  assert(
    "each argument retains its own resolved literal and source",
    fact.args[0] instanceof ConstExpr && fact.args[0].value === "first" &&
      fact.args[1] instanceof ConstExpr && fact.args[1].value === "second" &&
      fact.provenance.includes("reaching-def-register") &&
      fact.provenance.includes("scan-fallback"),
  );
}

{
  const invoke = call(0x2108, "puts");
  const load = new MemoryExpression(
    new IRMemoryRef(new IRRegister("x8", 64), 0, undefined, 1, 64),
  );
  const use = assignReg(
    0x2104,
    "x0",
    new RegisterExpression(new IRRegister("x9", 64)),
  );
  const fact = analyzer(
    [use, invoke],
    new Map([[invoke.addr, {
      regs: new Map([["x0", load], ["x9", load]]),
      mem: new Map(),
    }]]),
  ).analyze().get(invoke.addr)!;
  assert(
    "a copied live load stays a single memory access",
    fact.args[0]?.toString() === "x9",
  );
}
const chainedFirstCall = call(0x3004, "getenv");
const chainedSecondCall = call(0x3008, "puts");
const chain = analyzer([
  assignReg(0x3000, "x0", stringConst("TERM")),
  chainedFirstCall,
  chainedSecondCall,
]);
const chainedFacts = chain.analyze();
const chainedSecondFact = chainedFacts.get(chainedSecondCall.addr)!;
const chainedArg = chainedSecondFact.args[0] as CallExpr;
assert(
  "call-result argument keeps previous callee name",
  chainedArg instanceof CallExpr && chainedArg.func === "getenv",
);
assert(
  "call-result argument keeps previous recovered args",
  chainedArg.args[0] instanceof ConstExpr &&
    chainedArg.args[0].value === "TERM",
);
assert(
  "a consumer uses its producer's recovered call",
  chainedArg === chainedFacts.get(chainedFirstCall.addr)?.returnValue,
);
chainedFirstCall.sourceStatement = new ExprStmtNode(
  chainedArg.addrRange,
  chainedArg,
);
const rerun = chain.analyze();
const second = rerun.get(chainedSecondCall.addr)!;
assert(
  "a source statement cannot be consumed again through a stale call fact",
  !rerun.has(chainedFirstCall.addr) &&
    !(second.args[0] instanceof CallExpr) &&
    !second.consumedAddrs?.includes(chainedFirstCall.addr) &&
    chainedFacts.get(chainedFirstCall.addr)?.returnValue === chainedArg,
);

{
  const consumer = call(0x3020, "puts");
  consumer.callStorage = {
    argumentRegisters: ["x0"],
    preservedRegisters: ["x19"],
  };
  const facts = analyzer([
    assignReg(0x3018, "x0", stringConst("TERM")),
    call(0x301c, "getenv"),
    consumer,
  ]).analyze();
  assert(
    "ordinary register preservation does not block result forwarding",
    facts.get(consumer.addr)?.args[0] instanceof CallExpr,
  );
}

// Message arguments may be assigned before receiver/selector. The ordinary
// two-leading-argument scan would stop before seeing x2/x3; selector arity
// requests the rest without crossing an earlier call.
const objcCall = call(0x3030, "sym.imp.objc_msgSend");
const objcFacts = analyzer([
  assignReg(0x3010, "x3", stringConst("key")),
  assignReg(0x3014, "x2", stringConst("value")),
  assignReg(0x3018, "x0", stringConst("dictionary")),
  assignReg(0x301c, "x1", stringConst("setObject:forKey:")),
  objcCall,
]).analyze();
const objcArgs = objcFacts.get(objcCall.addr)!.args;
assert(
  "objc selector arity recovers message arguments",
  objcArgs.length === 4 &&
    objcArgs[2] instanceof ConstExpr && objcArgs[2].value === "value" &&
    objcArgs[3] instanceof ConstExpr && objcArgs[3].value === "key",
);

const objcStubCall = call(0x3060, "sym._objc_msgSend_combine:with:");
const objcStubFacts = analyzer([
  assignReg(0x3040, "x3", stringConst("right")),
  assignReg(0x3044, "x2", stringConst("left")),
  assignReg(0x3048, "x0", stringConst("target")),
  objcStubCall,
]).analyze();
const objcStubArgs = objcStubFacts.get(objcStubCall.addr)!.args;
assert(
  "selector-specialized stub skips the selector register",
  objcStubArgs.length === 3 &&
    objcStubArgs[0] instanceof ConstExpr &&
    objcStubArgs[0].value === "target" &&
    objcStubArgs[1] instanceof ConstExpr && objcStubArgs[1].value === "left" &&
    objcStubArgs[2] instanceof ConstExpr && objcStubArgs[2].value === "right",
);

const reg = (name: string) => new IRRegister(name, 64);
const assignExpr = (
  addr: number,
  dst: RegisterExpression | MemoryExpression,
  src: IRExpression,
) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(dst, src),
  );
{
  const producer = call(0x3104, "lookup");
  const consumer = call(0x3114, "emit");
  const facts = analyzer([
    assignReg(0x3100, "x0", new RegisterExpression(reg("x8"))),
    producer,
    assignReg(0x3108, "x1", new RegisterExpression(reg("x0"))),
    assignReg(0x310c, "x8", numberConst(0)),
    assignReg(0x3110, "x0", numberConst(3)),
    consumer,
  ]).analyze();
  const use = facts.get(consumer.addr)!;
  assert(
    "a saved call result cannot replay its producer with a new input",
    use.args[1] instanceof VarRefExpr && use.args[1].name === "x1" &&
      !use.consumedAddrs?.includes(producer.addr),
  );
}
{
  const producer = call(0x3104, "getenv");
  const consumer = call(0x3110, "printf");
  const copied = analyzer([
    assignReg(0x3100, "x0", stringConst("HOME")),
    producer,
    assignExpr(
      0x3108,
      new RegisterExpression(reg("x1")),
      new RegisterExpression(reg("x0")),
    ),
    assignReg(0x310c, "x0", stringConst("%s")),
    consumer,
  ]);
  const facts = copied.analyze();
  const value = facts.get(producer.addr)?.returnValue;
  assert(
    "a copied result shares the recovered expression",
    value instanceof CallExpr &&
      facts.get(consumer.addr)?.args[1] === value,
  );
  if (!value) throw Error("missing producer");
  producer.sourceStatement = new ExprStmtNode(value.addrRange, value);
  const rerun = copied.analyze().get(consumer.addr)!;
  assert(
    "a copied result cannot replay a source statement",
    !(rerun.args[1] instanceof CallExpr) &&
      !rerun.consumedAddrs?.includes(producer.addr),
  );
}

for (const cached of [false, true]) {
  const stub = call(0x4000, "fcn.1234");
  if (cached) {
    stub.callTarget = "func.1234";
    stub.callTargetAddr = 0x5678;
  }
  const addresses: number[] = [];
  const facts = analyzer([stub], undefined, {
    ...arm64R2,
    resolveStubTarget: (addr: number) => {
      addresses.push(addr);
      return "resolved";
    },
  }).analyze();
  assert(
    "cached and operand stub targets resolve once at the known address",
    addresses.length === 1 && addresses[0] === (cached ? 0x5678 : 0x1234) &&
      facts.get(stub.addr)?.target === "resolved",
  );
}

{
  const invoke = call(0x2004, "fallback");
  invoke.callTarget = "primary";
  invoke.callTargetAddr = 0x3000;
  invoke.displayOperands = [{ toString: () => "shown" }];
  const probes: [string, number | undefined][] = [];
  const site = analyzer(
    [assignReg(0x2000, "x0", numberConst(77)), invoke],
    undefined,
    {
      ...arm64R2,
      getCallableSignature(name: string, address?: number) {
        probes.push([name, address]);
        return name === "shown" && address === 0x3000
          ? { ret: "void", args: [] }
          : null;
      },
    },
  );
  const fact = site.analyze().get(invoke.addr)!;
  assert(
    "display-name fallback keeps the resolved address and accepts ret",
    fact.provenance.includes("signature") && !fact.args.length &&
      probes.length === 2 && probes[0][0] === "primary" &&
      probes[1][0] === "shown" && probes.every(([, addr]) => addr === 0x3000),
  );
}

{
  const invoke = call(0x2004, "callee");
  invoke.callTarget = "callee";
  const value = numberConst(77);
  const snapshots = new Map([[invoke.addr, {
    regs: new Map([["x0", value]]),
    mem: new Map(),
  }]]);
  let probes = 0;
  let signature: AnalyzedSignature | null = null;
  const site = analyzer([assignReg(0x2000, "x0", value), invoke], snapshots, {
    ...arm64R2,
    getCallableSignature() {
      probes++;
      return signature;
    },
  });
  for (signature of [null, { args: [] }, { args: [{ type: "int" }] }]) {
    probes = 0;
    const [arg] = site.analyze().get(invoke.addr)!.args;
    assert(
      "scan and snapshot share one lookup, including missing and incomplete prototypes",
      probes === 1 && arg instanceof ConstExpr && arg.value === 77,
    );
  }
  signature = { return: "void", args: [] };
  probes = 0;
  assert(
    "a later analysis reads the updated prototype",
    !site.analyze().get(invoke.addr)!.args.length && probes === 1,
  );
}

for (const operands of [[], [new IRConstant(12, 64)]]) {
  const invoke = new IRInstruction(0x2004, 0x2008, IROpcode.Call, operands);
  invoke.callTargetAddr = 0x3000;
  const fact = analyzer(
    [assignReg(0x2000, "x0", numberConst(77)), invoke],
    undefined,
    {
      ...arm64R2,
      getCallableSignature: (name, addr) =>
        !name && addr === 0x3000 ? { return: "void", args: [] } : null,
    },
  ).analyze().get(invoke.addr)!;
  assert(
    "address-only calls use the resolved address even with a displayed offset",
    !fact.args.length && fact.provenance.includes("signature"),
  );
}

for (const variadic of [false, true]) {
  const invoke = call(0x2010, "emit");
  invoke.callTarget = "emit";
  const args = [{ type: "int" }, { type: "int" }];
  if (variadic) args.push({ type: "..." });
  const site = analyzer(
    [
      assignReg(0x2000, "x4", numberConst(5)),
      assignReg(0x2004, "x2", new RegisterExpression(reg("x8"))),
      assignReg(0x2008, "x1", numberConst(12)),
      assignReg(0x200c, "x0", numberConst(42)),
      invoke,
    ],
    undefined,
    { ...arm64R2, getCallableSignature: () => ({ return: "void", args }) },
  );
  const fact = site.analyze().get(invoke.addr)!;
  assert(
    "recover only contiguous extra slots for a register ellipsis " + variadic,
    fact.args.length === (variadic ? 3 : 2) &&
      (!variadic ||
        fact.args[2] instanceof VarRefExpr && fact.args[2].name === "x8"),
  );
}

for (const variadic of [false, true]) {
  const invoke = call(0x2010, "emit");
  invoke.callTarget = "emit";
  const args = [{ type: "int" }, { type: "int" }, { type: "const char *" }];
  if (variadic) args.push({ type: "..." });
  const site = analyzer(
    [
      assignReg(0x2000, "x2", stringConst("message")),
      assignReg(0x2004, "x1", numberConst(12)),
      assignReg(0x2008, "x0", numberConst(42)),
      invoke,
    ],
    undefined,
    { ...arm64R2, getCallableSignature: () => ({ return: "void", args }) },
  );
  const fact = site.analyze().get(invoke.addr)!;
  assert(
    "scan all fixed parameters in reverse setup order, variadic " + variadic,
    fact.args.length === 3 && fact.args[2] instanceof ConstExpr &&
      fact.args[2].value === "message",
  );
}

const indirectObjCR2 = {
  ...arm64R2,
  getNameAt: (addr: number) => addr === 0x4008 ? "reloc.objc_msgSend" : null,
  getObjCSelectorAt: (addr: number) =>
    addr === 0x8098 ? "combine:with:" : undefined,
};
const indirectObjCCall = call(0x30a8, "x8");
const indirectObjCFacts = analyzer(
  [
    assignReg(0x3064, "x8", numberConst(0x4000)),
    assignExpr(
      0x3068,
      new RegisterExpression(reg("x8")),
      new MemoryExpression(new IRMemoryRef(reg("x8"), 8)),
    ),
    assignExpr(
      0x306c,
      new MemoryExpression(new IRMemoryRef(reg("sp"))),
      new RegisterExpression(reg("x8")),
    ),
    assignExpr(
      0x3070,
      new RegisterExpression(reg("x8")),
      new MemoryExpression(new IRMemoryRef(reg("sp"))),
    ),
    assignReg(0x3074, "x0", stringConst("target")),
    assignReg(0x3078, "x9", numberConst(0x8000)),
    assignExpr(
      0x307c,
      new RegisterExpression(reg("x1")),
      new MemoryExpression(new IRMemoryRef(reg("x9"), 0x98)),
    ),
    assignReg(0x3080, "x2", stringConst("left")),
    assignReg(0x3084, "x3", stringConst("right")),
    indirectObjCCall,
  ],
  undefined,
  indirectObjCR2,
).analyze();
const indirectObjCFact = indirectObjCFacts.get(indirectObjCCall.addr)!;
assert(
  "indirect runtime GOT call resolves to objc_msgSend",
  indirectObjCFact.target === "reloc.objc_msgSend",
);
assert(
  "selector reference participates in classic message recovery",
  indirectObjCFact.args[1] instanceof ConstExpr &&
    indirectObjCFact.args[1].value === "combine:with:",
);

// CoreFoundation imports frequently arrive without prototypes. Recover their
// fixed ABI arity, including both effects of an arm64 pair load, and keep the
// encoding as a semantic constant rather than an opaque integer.
const pairX2 = new AssignExpression(
  new RegisterExpression(reg("x2")),
  numberConst(128),
);
const pairX1 = new AssignExpression(
  new RegisterExpression(reg("x1")),
  numberConst(0x5000),
);
const pairLoad = new IRInstruction(
  0x30c4,
  0x30c8,
  IROpcode.Assign,
  [],
  pairX1,
  undefined,
  "ldp",
);
pairLoad.exprs = [pairX2, pairX1];
const cfGetCStringCall = call(0x30cc, "sym.imp.CFStringGetCString");
const cfGetCStringFact = analyzer([
  assignReg(0x30c0, "x0", stringConst("source")),
  pairLoad,
  assignReg(0x30c8, "x3", numberConst(0x08000100)),
  cfGetCStringCall,
]).analyze().get(cfGetCStringCall.addr)!;
assert(
  "CoreFoundation fixed arity recovers multi-effect register loads",
  cfGetCStringFact.args.length === 4 &&
    cfGetCStringFact.args[0] instanceof ConstExpr &&
    cfGetCStringFact.args[0].value === "source" &&
    cfGetCStringFact.args[1] instanceof ConstExpr &&
    cfGetCStringFact.args[1].value === 0x5000 &&
    cfGetCStringFact.args[2] instanceof ConstExpr &&
    cfGetCStringFact.args[2].value === 128,
);
assert(
  "CoreFoundation encoding arguments use their symbolic name",
  cfGetCStringFact.args[3] instanceof VarRefExpr &&
    cfGetCStringFact.args[3].name === "kCFStringEncodingUTF8",
);

const cfSubstringCall = call(
  0x30d0,
  "sym.imp.CFStringCreateWithSubstring",
);
const cfSubstringFact = analyzer([
  assignReg(0x30c0, "x3", numberConst(8)),
  assignReg(0x30c4, "x2", numberConst(4)),
  assignReg(0x30c8, "x1", stringConst("source")),
  assignReg(0x30cc, "x0", numberConst(0)),
  cfSubstringCall,
]).analyze().get(cfSubstringCall.addr)!;
const cfRange = cfSubstringFact.args[2] as CallExpr;
assert(
  "CoreFoundation aggregate ABI slots reconstruct CFRange arguments",
  cfSubstringFact.args.length === 3 &&
    cfSubstringFact.args[0] instanceof VarRefExpr &&
    cfSubstringFact.args[0].name === "kCFAllocatorDefault" &&
    cfRange instanceof CallExpr && cfRange.func === "CFRangeMake" &&
    cfRange.args[0] instanceof ConstExpr && cfRange.args[0].value === 4 &&
    cfRange.args[1] instanceof ConstExpr && cfRange.args[1].value === 8,
);

const cfLengthCall = call(0x30dc, "sym.imp.CFStringGetLength");
const cfLengthFact = analyzer([
  assignReg(0x30d4, "x1", numberConst(99)),
  assignReg(0x30d8, "x0", stringConst("source")),
  cfLengthCall,
]).analyze().get(cfLengthCall.addr)!;
assert(
  "CoreFoundation one-argument signatures discard stale registers",
  cfLengthFact.args.length === 1 &&
    cfLengthFact.args[0] instanceof ConstExpr &&
    cfLengthFact.args[0].value === "source",
);

const nestedLengthCall = call(0x30e4, "sym.imp.CFStringGetLength");
const maximumSizeCall = call(
  0x30ec,
  "sym.imp.CFStringGetMaximumSizeForEncoding",
);
const nestedFacts = analyzer([
  assignReg(0x30e0, "x0", stringConst("source")),
  nestedLengthCall,
  assignReg(0x30e8, "x1", numberConst(0x08000100)),
  maximumSizeCall,
]).analyze();
const maximumSizeFact = nestedFacts.get(maximumSizeCall.addr)!;
assert(
  "CoreFoundation return values flow into the following call",
  maximumSizeFact.args[0] instanceof CallExpr &&
    maximumSizeFact.args[0].func === "sym.imp.CFStringGetLength" &&
    maximumSizeFact.args[0].args[0] instanceof ConstExpr &&
    maximumSizeFact.args[0].args[0].value === "source",
);
assert(
  "nested CoreFoundation calls record the consumed statement",
  maximumSizeFact.consumedAddrs?.includes(nestedLengthCall.addr) === true,
);

const cfAppendFormatCall = call(0x3114, "sym.imp.CFStringAppendFormat");
const copiedStackPointer = assignExpr(
  0x3104,
  new RegisterExpression(reg("x9")),
  new RegisterExpression(reg("sp")),
);
const formatVarargSpill = assignExpr(
  0x3108,
  new MemoryExpression(new IRMemoryRef(reg("x9"))),
  stringConst("value"),
);
const cfAppendFormatInsts = [
  assignReg(0x3100, "x0", stringConst("mutable")),
  copiedStackPointer,
  formatVarargSpill,
  assignReg(0x310c, "x2", stringConst(" %@")),
  assignReg(0x3110, "x1", numberConst(0)),
  cfAppendFormatCall,
];
const formatSnapshot = new Map([
  [cfAppendFormatCall.addr, {
    regs: new Map([
      ["x0", stringConst("mutable")],
      ["x1", numberConst(0)],
      ["x2", stringConst(" %@")],
      ["x3", stringConst("register")],
    ]),
    mem: new Map(),
  }],
]);
// A known callee overrides the default convention in either direction.
for (
  const [binary, callee] of [
    [true, undefined],
    [false, undefined],
    [undefined, undefined],
    [true, false],
    [false, true],
  ] as const
) {
  cfAppendFormatCall.callSummary = callee === undefined ? undefined : {
    address: 0x5000,
    name: "CFStringAppendFormat",
    attributes: functionAttributes("V"),
    variadic: true,
    variadicOnStack: callee,
    doesNotReturn: false,
  };
  const metadata = { ...arm64R2, variadicOnStack: () => binary };
  const stack = (callee ?? binary) === true;
  const fact = analyzer(cfAppendFormatInsts, formatSnapshot, metadata)
    .analyze().get(cfAppendFormatCall.addr)!;
  assert(
    `CoreFoundation stack varargs with binary=${binary}, callee=${callee}`,
    fact.args.length === 4 && fact.args[3] instanceof ConstExpr &&
      fact.args[3].value === (stack ? "value" : "register") &&
      (fact.consumedAddrs ?? []).filter((a) => a === formatVarargSpill.addr)
          .length === Number(stack),
  );
  const noSpill = analyzer([cfAppendFormatCall], formatSnapshot, metadata)
    .analyze().get(cfAppendFormatCall.addr)!;
  assert(
    "a missing spill cannot justify a stale register on a stack ABI",
    noSpill.args.length === (stack ? 3 : 4),
  );
}
cfAppendFormatCall.callSummary = undefined;

const unrelatedProducer = call(0x3120, "getenv");
const pairOverwriteX0 = new AssignExpression(
  new RegisterExpression(reg("x0")),
  numberConst(7),
);
const pairOverwriteX1 = new AssignExpression(
  new RegisterExpression(reg("x1")),
  numberConst(8),
);
const pairOverwrite = new IRInstruction(
  0x3124,
  0x3128,
  IROpcode.Assign,
  [],
  pairOverwriteX1,
);
pairOverwrite.exprs = [pairOverwriteX0, pairOverwriteX1];
const unrelatedConsumer = call(0x3128, "puts");
const overwriteFacts = analyzer([
  unrelatedProducer,
  pairOverwrite,
  unrelatedConsumer,
]).analyze();
const unrelatedConsumerFact = overwriteFacts.get(unrelatedConsumer.addr)!;
assert(
  "multi-effect return-register writes block stale call-result flow",
  unrelatedConsumerFact.args[0] instanceof ConstExpr &&
    unrelatedConsumerFact.args[0].value === 7,
);
assert(
  "blocked stale call results are not marked consumed",
  unrelatedConsumerFact.consumedAddrs?.includes(unrelatedProducer.addr) !==
    true,
);

{
  const guarded = assignReg(0x3124, "x0", numberConst(42));
  guarded.expr = new ConditionalEffectExpression(numberConst(1), [
    guarded.expr!,
  ]);
  const fact = analyzer([unrelatedProducer, guarded, unrelatedConsumer])
    .analyze().get(unrelatedConsumer.addr)!;
  assert(
    "guarded writes prevent unconditional nesting of the previous result",
    !(fact.args[0] instanceof CallExpr) &&
      !fact.consumedAddrs?.includes(unrelatedProducer.addr),
  );
}

const crossBlockSource = assignReg(0x3130, "x0", stringConst("source"));
const crossBlockLength = call(0x3134, "sym.imp.CFStringGetLength");
const crossBlockEncoding = assignReg(
  0x3140,
  "x1",
  numberConst(0x08000100),
);
const crossBlockMaximum = call(
  0x3144,
  "sym.imp.CFStringGetMaximumSizeForEncoding",
);
const crossBlockFacts = analyzer(
  [
    crossBlockSource,
    crossBlockLength,
    crossBlockEncoding,
    crossBlockMaximum,
  ],
  new Map([
    [crossBlockMaximum.addr, {
      regs: new Map([
        ["x0", numberConst(99)],
        ["x1", numberConst(0x08000100)],
      ]),
      mem: new Map(),
    }],
  ]),
  arm64R2,
  new Map([
    [crossBlockSource.addr, 0x3130],
    [crossBlockLength.addr, 0x3130],
    [crossBlockEncoding.addr, 0x3140],
    [crossBlockMaximum.addr, 0x3140],
  ]),
).analyze();
const crossBlockMaximumFact = crossBlockFacts.get(crossBlockMaximum.addr)!;
assert(
  "call-result recovery does not cross basic-block boundaries",
  crossBlockMaximumFact.args[0] instanceof ConstExpr &&
    crossBlockMaximumFact.args[0].value === 99,
);
assert(
  "cross-block calls are not marked consumed",
  crossBlockMaximumFact.consumedAddrs?.includes(crossBlockLength.addr) !== true,
);

const i386R2 = {
  getRegisterProfile: () => ({
    alias_info: [
      { role_str: "A0", reg: "eax" },
      { role_str: "A1", reg: "ebx" },
      { role_str: "R0", reg: "eax" },
      { role_str: "SP", reg: "esp" },
      { role_str: "BP", reg: "ebp" },
      { role_str: "PC", reg: "eip" },
    ],
    reg_info: [
      { name: "eax", size: 32 },
      { name: "ebx", size: 32 },
      { name: "esp", size: 32 },
      { name: "ebp", size: 32 },
      { name: "eip", size: 32 },
    ],
  }),
  getNameAt: (addr: number) => addr === 0x8048668 ? "str.percent_d" : null,
  getStringAt: (addr: number) => addr === 0x8048668 ? { string: "%d" } : null,
};

const eax = new IRRegister("eax", 32);
const esp = new IRRegister("esp", 32);
const ebp = new IRRegister("ebp", 32);
const lea = (addr: number, offset: number): IRInstruction =>
  new IRInstruction(
    addr,
    addr + 3,
    IROpcode.Assign,
    [eax, new IRMemoryRef(ebp, offset, undefined, 1, 4)],
    new AssignExpression(
      new RegisterExpression(eax),
      new MemoryExpression(new IRMemoryRef(ebp, offset, undefined, 1, 4)),
    ),
    undefined,
    "lea",
  );
const stackStore = (
  addr: number,
  offset: number,
  value: IRExpression,
): IRInstruction =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [new IRMemoryRef(esp, offset, undefined, 1, 4, undefined, "bytes")],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(esp, offset, undefined, 1, 4, undefined, "bytes"),
      ),
      value,
    ),
  );

// The scan and the reaching-def fallback must agree before the renderer
// removes setup stores. Exercise the original case and a renamed profile.
for (const [base, index] of [["esp", "ecx"], ["top", "cursor"]]) {
  const profile = {
    alias_info: [{ role_str: "SP", reg: base }, {
      role_str: "R0",
      reg: "result",
    }],
    reg_info: [base, index, "result"].map((name, i) => ({
      name,
      size: 32,
      offset: i * 32,
      type_str: "gpr",
    })),
  };
  const arch = ArchModel.fromRegisterProfile(profile);
  let probes = 0;
  const r2 = {
    getRegisterProfile: () => profile,
    getCallableSignature() {
      probes++;
      return null;
    },
  };
  const sp = new IRRegister(base, 32);
  const fixed = new IRMemoryRef(sp, 0, undefined, 1, 32);
  const indexed = new IRMemoryRef(sp, 0, new IRRegister(index, 32), 4, 32);
  function store(addr: number, ref: IRMemoryRef, n: number) {
    const value = new IRConstant(n, 32);
    const inst = new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [ref, value],
      new AssignExpression(
        new MemoryExpression(ref),
        new ConstantExpression(value),
      ),
    );
    inst.opType = "store";
    return inst;
  }
  function example(stores: IRInstruction[], hasArg: boolean, hasIndex = true) {
    const invoke = call(0x1010, "foo");
    const insts = [
      ...stores,
      invoke,
      new IRInstruction(0x1014, 0x1018, IROpcode.Ret),
    ];
    const fn = new IRFunction("example", insts[0].addr);
    for (const inst of insts) fn.addInstruction(inst, fn.addr);
    const snapshots = new ReachingDefsPass(arch).analyze(fn);
    const slot = snapshots.get(invoke.addr)!.mem.get(base + ":0");
    assert(
      "only a proven fixed store reaches " + base + ":0",
      hasArg
        ? slot instanceof ConstantExpression && slot.constant.value === 7
        : !slot,
    );
    for (const facts of [undefined, snapshots]) {
      probes = 0;
      const fact = analyzer(insts, facts, r2).analyze().get(invoke.addr)!;
      assert("stack recovery shares the failed signature lookup", probes === 1);
      assert(
        "only the fixed argument setup is consumed",
        fact.args.length === Number(hasArg) &&
          (fact.consumedAddrs ?? []).join() === (hasArg ? String(0x1008) : ""),
      );
    }
    const code = new CCodeGenerator().generateFunction(
      new Structurer(testClient(r2)).structure(fn, snapshots),
    );
    assert(
      "recover the call through " + base,
      code.includes(hasArg ? "foo(7);" : "foo();"),
    );
    if (hasIndex) {
      assert(
        "retain the indexed write through " + base,
        code.includes(base) && code.includes(index + " * 4") &&
          code.includes("= 42;"),
      );
    }
  }
  example([store(0x1008, fixed, 7)], true, false);
  const unsized = store(0x1008, new IRMemoryRef(sp), 7);
  unsized.expr = undefined;
  unsized.opType = undefined;
  example([unsized], true, false);
  unsized.opType = "store";
  const unknown = [unsized, call(0x1010, "foo")];
  assert(
    "reading an operand-only copy never assigns a width to a decoded store",
    !analyzer(unknown, undefined, r2).recoverCallArgs(unknown[1]).args.length,
  );
  example([store(0x1000, indexed, 42)], false);
  example([store(0x1000, indexed, 42), store(0x1008, fixed, 7)], true);
  example([store(0x1008, fixed, 7), store(0x100c, indexed, 42)], false);
  const raw = store(0x100c, indexed, 42);
  raw.expr = undefined;
  example([store(0x1008, fixed, 7), raw], false);
  raw.opType = undefined;
  example([store(0x1008, fixed, 7), raw], false);
  raw.opType = "store";
  raw.operands.reverse();
  example([store(0x1008, fixed, 7), raw], false);
  const guarded = store(0x100c, indexed, 42);
  guarded.operands = [];
  guarded.expr = new ConditionalEffectExpression(
    new RegisterExpression(new IRRegister(index, 32)),
    [guarded.expr!],
  );
  example([store(0x1008, fixed, 7), guarded], false);

  for (const offset of [2, 0]) {
    const half = new IRMemoryRef(sp, offset, undefined, 1, 16);
    const write = store(0x100c, half, 42);
    const invoke = call(0x1010, "foo");
    const insts = [
      store(0x1008, fixed, 7),
      write,
      invoke,
      new IRInstruction(0x1014, 0x1018, IROpcode.Ret),
    ];
    const fn = new IRFunction("partial", insts[0].addr);
    for (const inst of insts) fn.addInstruction(inst, fn.addr);
    const snapshots = new ReachingDefsPass(arch).analyze(fn);
    for (const facts of [undefined, snapshots]) {
      probes = 0;
      const fact = analyzer(insts, facts, r2).analyze().get(invoke.addr)!;
      assert("stack recovery shares the failed signature lookup", probes === 1);
      assert(
        "a partial overwrite cannot supply or consume a full argument",
        !fact.args.length && !fact.consumedAddrs?.length,
      );
    }
    const code = new CCodeGenerator().generateFunction(
      new Structurer(testClient(r2)).structure(fn, snapshots),
    );
    assert(
      "keep both writes to the partial argument through " + base,
      code.includes("foo();") && code.includes("= 42;") &&
        code.includes("= 7;"),
    );
  }
}

{
  const setup = stackStore(0x6000, 0, numberConst(42));
  const input = assignReg(0x6004, "ebx", numberConst(7));
  const invoke = call(0x6008, "custom");
  invoke.callStorage = { argumentRegisters: ["ebx"] };
  const snapshot = new Map([[invoke.addr, {
    regs: new Map([["ebx", numberConst(7)]]),
    mem: new Map([["esp:0", numberConst(42)]]),
  }]]);
  for (const facts of [undefined, snapshot]) {
    const recovered = analyzer([setup, input, invoke], facts, i386R2)
      .recoverCallArgs(invoke);
    assert(
      "a callee register override wins over the caller's stack argument policy",
      recovered.args.length === 1 && recovered.args[0] instanceof ConstExpr &&
        recovered.args[0].value === 7 &&
        !recovered.consumedAddrs?.includes(setup.addr),
    );
  }
}

const cdeclInsts = [
  lea(0x4000, -4),
  stackStore(0x4003, 8, new RegisterExpression(eax)),
  stackStore(
    0x4007,
    4,
    new ConstantExpression(new IRConstant(0x8048668, 32)),
  ),
  lea(0x400b, -13),
  stackStore(0x400e, 0, new RegisterExpression(eax)),
  call(0x4012, "sscanf"),
];
const cdeclLocals = new StackSlotNameMap();
cdeclLocals.setMemoryRef(new IRMemoryRef(ebp, -4, undefined, 1, 4), "value");
cdeclLocals.setMemoryRef(new IRMemoryRef(ebp, -13, undefined, 1, 1), "digit");
const cdeclClient = testClient(i386R2);
const cdeclRecovery = new CallArgRecovery(cdeclClient);
const cdeclMapper = new ExprMapper({
  r2: cdeclClient,
  currentInsts: cdeclInsts,
  localVarMap: cdeclLocals,
  getArgRegisters: () => cdeclRecovery.getArgRegisters(),
  arch: cdeclRecovery.archModel(),
});
const cdecl = cdeclRecovery.recoverStackStoreArgs({
  insts: cdeclInsts,
  callIdx: cdeclInsts.length - 1,
  mapExpr: (expr) => cdeclMapper.mapExpr(expr),
  mapOperand: (operand) => cdeclMapper.mapOperand(operand),
});
assert(
  "cdecl stack recovery keeps three contiguous args",
  cdecl.args.length === 3,
);
assert(
  "cdecl LEA arguments become address-of locals",
  cdecl.args[0] instanceof UnaryExpr &&
    cdecl.args[0].op === UnaryOperator.AddressOf &&
    cdecl.args[0].operand instanceof VarRefExpr &&
    cdecl.args[0].operand.name === "digit" &&
    cdecl.args[2] instanceof UnaryExpr &&
    cdecl.args[2].operand instanceof VarRefExpr &&
    cdecl.args[2].operand.name === "value",
);
assert(
  "cdecl short format string resolves by address",
  cdecl.args[1] instanceof ConstExpr && cdecl.args[1].value === "%d",
);
assert(
  "cdecl recovery records consumed outgoing stores",
  cdecl.consumedAddrs.length === 3,
);

// Native C++ virtual dispatch is a two-load chain: load the object's vptr,
// load the method at a known byte slot, then call that register. RTTI class
// facts give the slot its source method name.
const vptrLoad = assignExpr(
  0x5000,
  new RegisterExpression(reg("x8")),
  new MemoryExpression(new IRMemoryRef(reg("x0"), 0)),
);
const virtualSlotLoad = assignExpr(
  0x5004,
  new RegisterExpression(reg("x8")),
  new MemoryExpression(new IRMemoryRef(reg("x8"), 16)),
);
const virtualCall = call(0x5008, "x8");
const cPlusPlusR2 = {
  ...arm64R2,
  getClassFacts: () => [
    {
      name: "Shape",
      fields: [],
      bases: [],
      vtables: [{ addr: 0x8000, offset: 0 }],
      methods: [],
    },
    {
      name: "Rectangle",
      fields: [],
      bases: [{ name: "Shape", offset: 0 }, { name: "Tagged", offset: 16 }],
      vtables: [{ addr: 0x8100, offset: 0 }],
      methods: [
        {
          addr: 0x9000,
          signature: "Rectangle::area(int) const",
          name: "area",
          qualifiedName: "Rectangle::area",
          owner: "Rectangle",
          parameterTypes: ["int"],
          flags: ["virtual", "const"],
          isConstructor: false,
          isDestructor: false,
          isConst: true,
          isStatic: false,
          isVirtual: true,
          vtableOffset: 16,
          vtableAddr: 0x8100,
          vtableBaseOffset: 0,
        },
        {
          addr: 0x9010,
          signature: "Rectangle::tag(int) const",
          name: "tag",
          qualifiedName: "Rectangle::tag",
          owner: "Rectangle",
          parameterTypes: ["int"],
          flags: ["virtual", "const"],
          isConstructor: false,
          isDestructor: false,
          isConst: true,
          isStatic: false,
          isVirtual: true,
          vtableOffset: 16,
          vtableAddr: 0x8120,
          vtableBaseOffset: 16,
        },
      ],
    },
  ],
};
const virtualFact = analyzer(
  [vptrLoad, virtualSlotLoad, virtualCall],
  undefined,
  cPlusPlusR2,
  undefined,
  [
    { name: "shape", type: new TypeInfo("Shape const&", 0), storage: "x0" },
    { name: "scale", type: new TypeInfo("int", 0), storage: "x1" },
  ],
).analyze().get(virtualCall.addr)!;
assert(
  "C++ primary vptrs reject same-slot methods from secondary vtables",
  virtualFact.returnValue?.cPlusPlusVirtualCall?.method === "area" &&
    virtualFact.returnValue.cPlusPlusVirtualCall?.owner === "Shape" &&
    virtualFact.returnValue.cPlusPlusVirtualCall?.vtableOffset === 16,
);
assert(
  "virtual dispatch consumes the method pointer load",
  virtualFact.consumedAddrs?.includes(virtualSlotLoad.addr) === true,
);
assert(
  "virtual calls retain the recovered source receiver",
  virtualFact.returnValue?.receiver instanceof VarRefExpr &&
    virtualFact.returnValue.receiver.name === "shape",
);

const secondary = analyzer(
  [vptrLoad, virtualSlotLoad, call(0x5008, "x8")],
  undefined,
  cPlusPlusR2,
  undefined,
  [
    { name: "tagged", type: new TypeInfo("Tagged const&", 0), storage: "x0" },
    { name: "id", type: new TypeInfo("int", 0), storage: "x1" },
  ],
).analyze().get(0x5008);
assert(
  "a secondary interface uses its own subobject's table at the same slot",
  secondary?.returnValue?.cPlusPlusVirtualCall?.method === "tag",
);

{
  const producer = call(0x7004, "produce");
  const consumer = call(0x700c, "consume");
  const facts = analyzer([
    assignReg(0x7000, "x0", new RegisterExpression(reg("x8"))),
    producer,
    assignReg(0x7008, "x8", numberConst(42)),
    consumer,
  ]).analyze();
  const use = facts.get(consumer.addr)!;
  assert(
    "bind a call result before overwriting its input register",
    facts.get(producer.addr)?.materializeResult === "x0" &&
      use.args[0] instanceof VarRefExpr && use.args[0].name === "x0" &&
      !use.consumedAddrs?.includes(producer.addr),
  );
}

// The allocation result is spilled and stored through before the next call
// reads x0: nesting the allocation into that call would strand those readers
// with a stale x0 and drop the producing statement.
{
  const x0 = () => new RegisterExpression(new IRRegister("x0", 64));
  const sharedAlloc = call(0x4004, "fn_alloc");
  const sharedConsumer = call(0x4010, "fn_consume");
  const insts = [
    assignReg(0x4000, "x0", numberConst(10)),
    sharedAlloc,
    new IRInstruction(
      0x4008,
      0x400c,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new MemoryExpression(
          new IRMemoryRef(new IRRegister("fp", 64), -0x10, undefined, 1, 64),
        ),
        x0(),
      ),
    ),
    new IRInstruction(
      0x400c,
      0x4010,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new MemoryExpression(
          new IRMemoryRef(new IRRegister("x0", 64), 0xf, undefined, 1, 32),
        ),
        numberConst(0),
      ),
    ),
    sharedConsumer,
  ];
  const facts = analyzer(insts).analyze();
  const consumer = facts.get(sharedConsumer.addr)!;
  assert(
    "shared call result is not nested into a later call",
    consumer.args[0] instanceof VarRefExpr && consumer.args[0].name === "x0",
  );
  assert(
    "shared call result producer is not consumed",
    consumer.consumedAddrs?.includes(sharedAlloc.addr) !== true,
  );
}

{
  const pointer = () =>
    new MemoryExpression(new IRMemoryRef(reg("sp"), 0, undefined, 1, 64));
  const read = (name: string) => new RegisterExpression(reg(name));
  const write = (offset: number, bits: number, index?: IRRegister) =>
    assignExpr(
      0x610c,
      new MemoryExpression(new IRMemoryRef(reg("sp"), offset, index, 1, bits)),
      numberConst(0),
    );
  const targetAfter = (middle: IRInstruction) => {
    const invoke = call(0x6114, "x8");
    const insts = [
      assignReg(0x6100, "x8", numberConst(0x4000)),
      assignExpr(
        0x6104,
        read("x8"),
        new MemoryExpression(new IRMemoryRef(reg("x8"), 8)),
      ),
      assignExpr(0x6108, pointer(), read("x8")),
      middle,
      assignExpr(0x6110, read("x8"), pointer()),
      invoke,
    ];
    return analyzer(insts, undefined, indirectObjCR2).analyze().get(invoke.addr)
      ?.target;
  };
  assert(
    "adjacent store preserves spilled dispatch",
    targetAfter(write(8, 32)) === "reloc.objc_msgSend",
  );
  for (
    const change of [
      write(4, 32),
      write(0, 8),
      write(8, 32, reg("x2")),
      call(0x610c, "other"),
      assignReg(0x610c, "sp", numberConst(16)),
    ]
  ) {
    assert(
      "ambiguous spill cannot prove a call target",
      targetAfter(change) !== "reloc.objc_msgSend",
    );
  }
}

for (const guarded of ["producer", "consumer", "both"]) {
  const producer = call(0x30e4, "sym.imp.CFStringGetLength");
  const consumer = call(0x30ec, "sym.imp.CFStringGetMaximumSizeForEncoding");
  if (guarded !== "consumer") {
    producer.conditionalCall = new UnknownValueExpression(
      "call condition",
      producer.addr,
    );
  }
  if (guarded !== "producer") {
    consumer.conditionalCall = new RegisterExpression(reg("p0"));
  }
  const facts = analyzer([
    assignReg(0x30e0, "x0", stringConst("source")),
    producer,
    assignReg(0x30e8, "x1", numberConst(0x08000100)),
    consumer,
  ]).analyze();
  const fact = facts.get(consumer.addr)!;
  assert(
    "guarded " + guarded + " keeps the call at its own instruction",
    !(fact.args[0] instanceof CallExpr) &&
      !fact.consumedAddrs?.includes(producer.addr),
  );
}

{
  const input = new IRRegister("x1", 64);
  const converted = new ConversionExpression(
    "extend",
    new RegisterExpression(input),
  );
  const setup = assignExpr(4, new RegisterExpression(reg("x0")), converted);
  const update = assignReg(8, "w1", numberConst(3));
  update.expr = new ConditionalEffectExpression(
    new RegisterExpression(reg("x2")),
    [update.expr!],
  );
  const invoke = call(12, "getenv");
  const insts = [setup, update, invoke];
  for (const snapshot of [false, true]) {
    input.readAt = snapshot ? 4 : undefined;
    const facts = analyzer(
      insts,
      snapshot
        ? new Map([[12, {
          regs: new Map([["x0", converted]]),
          mem: new Map(),
        }]])
        : undefined,
    ).analyze();
    const arg = facts.get(12)?.args[0];
    assert(
      "guarded alias writes prevent replay of a converted argument " +
        (snapshot ? "snapshot" : "scan"),
      arg instanceof VarRefExpr && arg.name === "x0",
    );
  }
}

{
  const update = assignReg(8, "x0", numberConst(3));
  update.expr = new ConditionalEffectExpression(
    new RegisterExpression(reg("x2")),
    [update.expr!],
  );
  const arg = analyzer([
    assignReg(4, "x0", numberConst(7)),
    update,
    call(12, "getenv"),
  ]).analyze().get(12)?.args[0];
  assert(
    "guarded argument writes hide older unconditional definitions",
    arg instanceof VarRefExpr && arg.name === "x0",
  );
}
{
  const source = call(0x3800, "take");
  const sink = call(0x380c, "send");
  const facts = analyzer([
    source,
    assignReg(0x3804, "x2", new RegisterExpression(reg("x0"))),
    assignReg(0x3808, "x1", numberConst(1)),
    sink,
  ]).analyze();
  const site = facts.get(sink.addr)!;
  assert(
    "a copied and implicit return argument read one materialized result",
    facts.get(source.addr)?.materializeResult === "x0" &&
      site.args.map(String).join(",") === "x0,1,x0" &&
      !site.consumedAddrs?.includes(source.addr),
  );
}

for (const mode of ["tested", "other", "reloaded"]) {
  const load = new MemoryExpression(
    new IRMemoryRef(new IRRegister("x8", 64), 0, undefined, 1, 64),
  );
  const comparison = new IRInstruction(4, 8, IROpcode.Cmp, [
    new IRRegister(mode === "other" ? "x1" : "x0", 64),
    new IRConstant(0, 64),
  ]);
  const branch = new IRInstruction(8, 12, IROpcode.CJmp);
  branch.jump = 32;
  branch.fail = 12;
  const invoke = call(16, "puts");
  const insts = [assignReg(0, "x0", load), comparison, branch];
  if (mode === "reloaded") insts.push(assignReg(12, "x0", load));
  insts.push(invoke);
  for (const snapshot of [true, false]) {
    const fact = analyzer(
      insts,
      snapshot
        ? new Map([[16, { regs: new Map([["x0", load]]), mem: new Map() }]])
        : undefined,
    ).analyze().get(16)!;
    const arg = fact.args[0];
    assert(
      "guarded load " + mode + " snapshot " + snapshot,
      !!arg && (arg.toString() === "x0") === (mode === "tested"),
    );
  }
}

for (const mode of ["integer", "float", "stack", "literal", "blocked"]) {
  const print = call(0x3020, "__printf_chk");
  print.callTarget = "__printf_chk";
  print.callSummary = {
    address: 0x4040,
    name: "__printf_chk",
    attributes: functionAttributes("V"),
    variadic: true,
    variadicOnStack: mode === "stack",
    doesNotReturn: false,
  };
  const args = analyzer([
    assignReg(0x3000, "x2", numberConst(37)),
    ...(mode === "blocked" ? [call(0x3004, "other")] : []),
    assignReg(0x3008, "x1", numberConst(0)),
    assignReg(
      0x300c,
      "x1",
      stringConst(mode === "float" ? "%f" : mode === "literal" ? "%%" : "%d"),
    ),
    assignReg(0x3010, "x0", numberConst(2)),
    print,
  ]).recoverCallArgs(print).args;
  assert(
    "split ARM64 format setup " + mode,
    mode === "integer"
      ? args.length === 3 && args[2] instanceof ConstExpr &&
        args[2].value === 37
      : args.length === 2,
  );
}

for (
  const mode of [
    "joined",
    "missing",
    "partial",
    "call",
    "unknown",
    "integer",
    "self",
  ]
) {
  const block = new IRBasicBlock(0x3030);
  const consume = call(block.addr, "consume");
  consume.callTarget = "consume";
  block.addInstruction(consume);
  const blocks = new Map([[block.addr, block]]);
  for (const [index, name] of ["x3", "x4"].entries()) {
    const pred = new IRBasicBlock(0x3000 + index * 16);
    pred.addSuccessor(block);
    blocks.set(pred.addr, pred);
    const value = new RegisterExpression(new IRRegister(name, 64));
    if (!index || mode !== "missing") {
      const copy = assignReg(pred.addr, "x0", value);
      if (index && mode === "partial") {
        copy.expr = new AssignExpression(
          new RegisterExpression(new IRRegister("w0", 32)),
          value,
        );
      }
      if (index && mode === "unknown") copy.markUnimplemented();
      pred.addInstruction(copy);
    }
    if (index && mode === "call") {
      pred.addInstruction(call(pred.addr + 4, "clobber"));
    }
    pred.addInstruction(
      new IRInstruction(pred.addr + 8, pred.addr + 12, IROpcode.Jmp),
    );
  }
  if (mode === "self") block.addSuccessor(block);
  const client = testClient({
    ...arm64R2,
    getCallableSignature: () => ({
      return: "void",
      args: [{ name: "p", type: mode === "integer" ? "int" : "void *" }],
    }),
  });
  const recovery = new CallArgRecovery(client);
  const localVarMap = new StackSlotNameMap();
  const currentInsts = [call(0x2ffc, "before"), consume];
  const mapped = new CallSiteAnalyzer({
    currentInsts,
    localVarMap,
    sourceLanguage: "c",
    basicBlocks: blocks,
    instructionBlocks: new Map([[consume.addr, block.addr]]),
    callArgRecovery: recovery,
    exprMapper: new ExprMapper({
      r2: client,
      currentInsts,
      localVarMap,
      getArgRegisters: () => recovery.getArgRegisters(),
    }),
  });
  const result = mapped.recoverCallArgs(consume).args;
  assert(
    "joined pointer argument " + mode,
    mode === "joined"
      ? result.length === 1 && result[0] instanceof VarRefExpr &&
        result[0].name === "x0"
      : result.length === 0,
  );
}

for (const mapped of [true, false]) {
  const consume = call(0x4104, "consume");
  const currentInsts = [
    assignReg(0x4100, "x0", new RegisterExpression(new IRRegister("sp", 64))),
    consume,
  ];
  const client = testClient({
    ...arm64R2,
    getCallableSignature: () => ({
      return: "void",
      args: [{ name: "slot", type: "int64_t" }],
    }),
  });
  const recovery = new CallArgRecovery(client);
  const localVarMap = new StackSlotNameMap();
  const slot = {
    kind: "stack",
    baseRole: "stack",
    base: "sp",
    offset: 0,
  } as const;
  if (mapped) localVarMap.setSlot(slot, "out");
  const site = new CallSiteAnalyzer({
    currentInsts,
    localVarMap,
    sourceLanguage: "c",
    instructionBlocks: new Map(currentInsts.map((i) => [i.addr, 0x4100])),
    callArgRecovery: recovery,
    exprMapper: new ExprMapper({
      r2: client,
      currentInsts,
      localVarMap,
      localVarFacts: [{
        name: "out",
        kind: "local",
        confidence: "high",
        type: TypeInfo.integer(64),
        source: "afvj",
        storage: slot,
      }],
      getArgRegisters: () => recovery.getArgRegisters(),
    }),
  });
  const result = site.recoverCallArgs(consume).args[0];
  assert(
    "a direct SP copy needs a mapped local at offset zero: " + mapped,
    mapped
      ? result instanceof UnaryExpr && result.op === "&" &&
        result.operand instanceof VarRefExpr && result.operand.name === "out"
      : result instanceof VarRefExpr && result.name === "sp",
  );
}

for (
  const mode of [
    "saved",
    "wrong register",
    "narrow",
    "join",
    "other callee",
    "different slot",
  ]
) {
  const r2 = testClient(arm64R2);
  const ir = new IRFunction("again", 0x1000);
  const spill = new IRMemoryRef(
    new IRRegister("sp", 64),
    16,
    undefined,
    1,
    mode === "narrow" ? 16 : 64,
  );
  const save = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(spill),
      new RegisterExpression(
        new IRRegister(mode === "wrong register" ? "x3" : "x1", 64),
      ),
    ),
  );
  const recurse = call(0x1008, "again");
  recurse.callTargetAddr = recurse.jump = mode === "other callee"
    ? 0x2000
    : ir.addr;
  const currentInsts = [assignReg(0x1000, "x0", numberConst(3)), save, recurse];
  const localVarMap = new StackSlotNameMap();
  localVarMap.setMemoryRef(spill, "saved");
  const callArgRecovery = new CallArgRecovery(r2);
  const recovered = new CallSiteAnalyzer({
    r2,
    ir,
    currentInsts,
    sourceLanguage: "c",
    localVarMap,
    callArgRecovery,
    currentFunctionParams: ["x0", mode === "different slot" ? "x2" : "x1"].map((
      storage,
      i,
    ) => ({ name: "input" + i, storage, type: TypeInfo.integer(64) })),
    instructionBlocks: new Map(
      currentInsts.map(
        (i) => [i.addr, mode === "join" && i === recurse ? i.addr : ir.addr],
      ),
    ),
    exprMapper: new ExprMapper({
      r2,
      currentInsts,
      localVarMap,
      getArgRegisters: () => callArgRecovery.getArgRegisters(),
    }),
  }).analyze().get(recurse.addr)!;
  assert(
    "recursive argument saved across a call: " + mode,
    mode === "saved"
      ? recovered.args.length === 2 && recovered.args[1].toString() === "saved"
      : recovered.args.length === 1,
  );
}
