// test/loop-recovery-test.ts
// Focused tests for conservative loop recovery and synthesis.

import { LoopRecoveryPass } from "../src/passes/LoopRecoveryPass.ts";
import { LoopSynthesizer } from "../src/structurer/LoopSynthesizer.ts";
import {
  recoverLoopLatch,
  simplifyRegionLoops,
} from "../src/structurer/LoopRegions.ts";
import {
  buildFunctionFacts,
  type LoopFact,
} from "../src/analysis/FunctionFacts.ts";
import { CilStackRecovery } from "../src/analysis/CilStackRecovery.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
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
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";

const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function reg(name: string): IRRegister {
  return new IRRegister(name, 32);
}

function regExpr(name: string): RegisterExpression {
  return new RegisterExpression(reg(name));
}

function numExpr(value: number): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, 32));
}

function assign(
  addr: number,
  dst: RegisterExpression | MemoryExpression,
  src: IRExpression,
): IRInstruction {
  return new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(dst, src),
  );
}

function cjmp(
  addr: number,
  condCode: string,
  jump: number,
  fail: number,
): IRInstruction {
  const inst = new IRInstruction(addr, addr + 4, IROpcode.CJmp, [
    new IRConstant(jump, 64),
  ]);
  inst.condCode = condCode;
  inst.jump = jump;
  inst.fail = fail;
  return inst;
}

function jmp(addr: number, target: number): IRInstruction {
  return new IRInstruction(addr, addr + 4, IROpcode.Jmp, [
    new IRConstant(target, 64),
  ]);
}

function addBlock(fn: IRFunction, bb: IRBasicBlock): void {
  fn.basicBlocks.set(bb.addr, bb);
  if (!fn.entryBlock) fn.entryBlock = bb;
}

{
  const fn = new IRFunction("atZero", 0);
  const entry = fn.createBlock(0);
  const exit = fn.createBlock(4);
  const other = fn.createBlock(8);
  entry.addSuccessor(exit);
  const branch = cjmp(entry.addr, "ne", exit.addr, other.addr);
  branch.operands = [new IRConstant(0, 32)];
  entry.addInstruction(branch);
  const recover = () => new LoopRecoveryPass().analyze(fn);
  assert("the compared zero cannot override a decoded jump", !recover().length);
  branch.operands = [reg("predicate")];
  branch.jump = entry.addr;
  branch.fail = exit.addr;
  assert(
    "an explicit jump to zero supplies a missing back edge",
    recover()[0]?.conditionInverted === false,
  );
  branch.jump = exit.addr;
  branch.fail = entry.addr;
  assert(
    "a missing fallthrough back edge inverts the latch test",
    recover()[0]?.conditionInverted === true,
  );
  branch.jump = undefined;
  branch.fail = exit.addr;
  branch.operands = [new IRConstant(0n, 64)];
  assert(
    "a single immediate still supplies the target",
    recover().length === 1,
  );
  entry.addSuccessor(entry);
  assert(
    "a decoded target and a CFG successor describe one edge",
    recover().length === 1,
  );
}

const fn = new IRFunction("loop", 0x100);
const pre = new IRBasicBlock(0x100);
const header = new IRBasicBlock(0x110);
const body = new IRBasicBlock(0x120);
const tail = new IRBasicBlock(0x130);
const exit = new IRBasicBlock(0x140);

const initInst = assign(0x100, regExpr("i"), numExpr(0));
const cmpInst = new IRInstruction(0x110, 0x114, IROpcode.Cmp, [
  reg("i"),
  new IRConstant(10, 32),
]);
const branchInst = cjmp(0x114, "lt", 0x120, 0x140);
const iterInst = assign(
  0x130,
  regExpr("i"),
  new BinaryOpExpression("+", regExpr("i"), numExpr(1)),
);
const latchCopyInst = assign(0x134, regExpr("x9"), regExpr("x10"));

pre.addInstruction(initInst);
header.addInstruction(cmpInst);
header.addInstruction(branchInst);
body.addInstruction(new IRInstruction(0x120, 0x124, IROpcode.Call, []));
tail.addInstruction(iterInst);
tail.addInstruction(latchCopyInst);
tail.addInstruction(jmp(0x138, 0x110));
pre.addSuccessor(header);
header.addSuccessor(body);
header.addSuccessor(exit);
body.addSuccessor(tail);
tail.addSuccessor(header);

for (const bb of [pre, header, body, tail, exit]) addBlock(fn, bb);

const recovered = new LoopRecoveryPass().analyze(fn);
assert("recovers one natural loop", recovered.length === 1);
assert("loop has high confidence facts", recovered[0].confidence === "high");
assert("loop init fact is recovered", recovered[0].initInst === initInst);
assert(
  "loop condition branch is recovered",
  recovered[0].condInst === branchInst,
);
assert("loop iterator fact is recovered", recovered[0].iterInst === iterInst);
const functionFacts = buildFunctionFacts(fn, recovered);
const counted = functionFacts.loops[0];
for (const flag of ["headerFeedsCondition", "absorbedShortcutBackedge"]) {
  const [loop] = buildFunctionFacts(fn, [{
    ...recovered[0],
    headerTested: true,
    [flag]: true,
  }]).loops;
  assert(
    "keep the counter in place for " + flag,
    !!loop && !loop.initInst && !loop.iterInst && loop.condInst === branchInst,
  );
}
const initNode = new AssignmentNode(
  [0x100, 0x104],
  new VarRefExpr([0, 0], "i"),
  new ConstExpr([0, 0], 0),
);

function loopContext(currentInsts: IRInstruction[]) {
  return {
    currentInsts,
    localVarMap: new StackSlotNameMap(),
    mapExprFn: mapper.mapExpr.bind(mapper),
    mapOperandFn: mapper.mapOperand.bind(mapper),
    mapInstructionFn: () => undefined,
  };
}

// Exercise variations through the same public synthesis path as the structurer.
function synthesizeVariant(
  fact: LoopFact,
  body: AstNode[] = [],
  branch?: IfNode,
) {
  const { addr, endAddr } = fact.condInst;
  const statements: AstNode[] = [
    initNode,
    branch ?? new GotoNode([addr, endAddr], fact.condInst.jump ?? fact.header),
    ...body,
  ];
  new LoopSynthesizer().synthesizeLoops(statements, [fact], {
    ...loopContext(branch ? [fact.condInst] : [cmpInst, fact.condInst]),
    mapInstructionFn: (inst) => inst === fact.condInst ? branch : undefined,
  });
  const result = statements.find((s) => s instanceof LoopNode);
  if (!result) throw Error("failed to synthesize counted loop");
  return result;
}

{
  const parser = new DisassemblyParser();
  const step = (expr: BinaryOpExpression) => assign(0x130, regExpr("i"), expr);
  const mapped = (iterInst: IRInstruction) => {
    const { iter } = synthesizeVariant({ ...counted, iterInst });
    if (!(iter instanceof AssignmentNode && iter.value instanceof BinaryExpr)) {
      throw Error("missing iterator expression");
    }
    return iter.value;
  };
  for (const n of [0, 7, 9007199254740993n]) {
    const update = step(
      new BinaryOpExpression(
        "+",
        new ConstantExpression(new IRConstant(n, 64)),
        regExpr("i"),
      ),
    );
    tail.instructions[0] = update;
    const [loop] = new LoopRecoveryPass().analyze(fn);
    const value = mapped(update);
    assert(
      "commuted step stays exact for " + n,
      value.op === BinaryOperator.Add && value.right instanceof ConstExpr &&
        value.right.value === n &&
        loop.iterInst === (n === 0 ? undefined : update),
    );
  }
  const reversed = step(new BinaryOpExpression("-", numExpr(1), regExpr("i")));
  reversed.mnemonic = "dec";
  tail.instructions[0] = reversed;
  assert(
    "a mnemonic cannot turn reversed subtraction into a self-decrement",
    !new LoopRecoveryPass().analyze(fn)[0].iterInst &&
      mapped(reversed).left instanceof ConstExpr,
  );
  const dec = parser.parseOp({ addr: 0x130, size: 4, disasm: "dec i" });
  tail.instructions[0] = dec;
  assert(
    "a unary decrement with no lift keeps the decoded direction",
    new LoopRecoveryPass().analyze(fn)[0].iterInst === dec &&
      mapped(dec).op === BinaryOperator.Sub,
  );
  const parseStep = (disasm: string) => {
    tail.instructions[0] = parser.parseOp({ addr: 0x130, size: 4, disasm });
    return new LoopRecoveryPass().analyze(fn)[0].counter;
  };
  const counter = parseStep("inc dword ptr [rbp - 8]");
  assert(
    "the fallback keeps a unary memory update's width and displacement",
    counter instanceof IRMemoryRef && counter.offset === -8 &&
      counter.size === 4 && counter.sizeUnit === "bytes",
  );
  assert(
    "unparsed memory cannot become a register counter",
    !parseStep("inc dword [rbp + rcx*4 - 8]"),
  );
  tail.instructions[0] = iterInst;
}
{
  const slot = (offset: number, size = 32, index?: IRRegister) =>
    new MemoryExpression(new IRMemoryRef(reg("frame"), offset, index, 1, size));
  const step = assign(
    0x130,
    slot(-8),
    new BinaryOpExpression("+", slot(-8), numExpr(1)),
  );
  tail.instructions[0] = step;
  for (
    const [description, dst] of [
      ["opposite displacement", slot(8)],
      ["indexed address", slot(-8, 32, reg("index"))],
      ["byte store", slot(-8, 8)],
    ] as const
  ) {
    pre.instructions[0] = assign(0x100, dst, numExpr(0));
    const [loop] = new LoopRecoveryPass().analyze(fn);
    assert(
      description + " cannot initialize the counter",
      !loop.initInst && loop.iterInst === step,
    );
  }
  const exact = assign(0x100, slot(-8), numExpr(0));
  pre.instructions[0] = exact;
  assert(
    "the same signed slot initializes the counter",
    new LoopRecoveryPass().analyze(fn)[0].initInst === exact,
  );
  const clobber = assign(0x104, slot(-7, 8), numExpr(1));
  const pair = assign(0x104, regExpr("tmp"), numExpr(3));
  pair.exprs = [clobber.expr!, pair.expr!];
  for (
    const [description, write] of [
      ["overlapping byte", clobber],
      ["possible alias", assign(0x104, slot(-8, 32, reg("index")), numExpr(1))],
      ["overlap in first effect", pair],
      ["base change", assign(0x104, regExpr("frame"), regExpr("other"))],
      ["unknown call", new IRInstruction(0x104, 0x108, IROpcode.Call)],
      [
        "operand-only store",
        new IRInstruction(0x104, 0x108, IROpcode.Assign, [
          slot(-7, 8).memref,
          new IRConstant(1, 8),
        ]),
      ],
    ] as const
  ) {
    pre.instructions.push(write);
    const [loop] = new LoopRecoveryPass().analyze(fn);
    pre.instructions.pop();
    assert(description + " invalidates an older initializer", !loop.initInst);
  }
  pre.instructions.push(assign(0x104, slot(-4), numExpr(1)));
  assert(
    "an adjacent store preserves the initializer",
    new LoopRecoveryPass().analyze(fn)[0].initInst === exact,
  );
  pre.instructions.pop();
  const unrelated = new IRBasicBlock(0x108);
  unrelated.addInstruction(assign(0x108, slot(-8), numExpr(2)));
  addBlock(fn, unrelated);
  assert(
    "a closer address outside the entry path cannot supply the initializer",
    new LoopRecoveryPass().analyze(fn)[0].initInst === exact,
  );
  pre.addSuccessor(unrelated);
  unrelated.addSuccessor(header);
  assert(
    "conflicting initializers on two entry paths stay in place",
    !new LoopRecoveryPass().analyze(fn)[0].initInst,
  );
  header.predecessors.delete(unrelated);
  pre.successors.delete(unrelated);
  fn.basicBlocks.delete(unrelated.addr);
  const fourBytes = slot(-8, 4);
  fourBytes.memref.sizeUnit = "bytes";
  const lea = new IRInstruction(0x128, 0x12c, IROpcode.Assign, [
    reg("address"),
    fourBytes.memref,
  ]);
  lea.mnemonic = "lea";
  const indirect = () =>
    new MemoryExpression(new IRMemoryRef(reg("address"), 0, undefined, 1, 32));
  tail.instructions[0] = assign(
    0x130,
    indirect(),
    new BinaryOpExpression("+", indirect(), numExpr(1)),
  );
  tail.instructions.unshift(lea);
  pre.instructions[0] = assign(0x100, fourBytes, numExpr(0));
  const [addressed] = new LoopRecoveryPass().analyze(fn);
  assert(
    "the resolved address retains the update width and signed displacement",
    addressed.initInst === pre.instructions[0] &&
      addressed.counter instanceof IRMemoryRef &&
      addressed.counter.offset === -8 && addressed.counter.size === 32,
  );
  tail.instructions.shift();
  function through(...prefix: IRInstruction[]) {
    tail.instructions.unshift(...prefix);
    const [fact] = new LoopRecoveryPass().analyze(fn);
    tail.instructions.splice(0, prefix.length);
    return fact.initInst;
  }
  const overwrite = assign(0x12c, regExpr("address"), numExpr(0));
  const compute = assign(
    0x124,
    regExpr("pointer"),
    new BinaryOpExpression("-", regExpr("frame"), numExpr(8)),
  );
  const copy = assign(0x128, regExpr("address"), regExpr("pointer"));
  const guarded = new IRInstruction(
    0x12c,
    0x130,
    IROpcode.Assign,
    [],
    new ConditionalEffectExpression(regExpr("flag"), [overwrite.expr!]),
  );
  const twoWrites = assign(0x12c, regExpr("scratch"), numExpr(0));
  twoWrites.exprs = [overwrite.expr!, twoWrites.expr!];
  const call = new IRInstruction(0x12c, 0x130, IROpcode.Call);
  for (
    const [reason, write] of [
      ["overwrite", overwrite],
      ["guarded overwrite", guarded],
      ["first of two writes", twoWrites],
      ["call without preservation", call],
      ["changed frame", assign(0x12c, regExpr("frame"), regExpr("other"))],
      ["pointer load", assign(0x12c, regExpr("address"), slot(-8))],
      [
        "partial overwrite",
        assign(
          0x12c,
          new RegisterExpression(new IRRegister("address", 8)),
          numExpr(0),
        ),
      ],
    ] as const
  ) {
    assert(reason + " invalidates an old address", !through(lea, write));
  }
  call.callStorage = {
    argumentRegisters: [],
    preservedRegisters: ["address", "frame"],
  };
  assert(
    "a call preserving both registers keeps the address",
    through(lea, call) === pre.instructions[0],
  );
  assert(
    "a copied pointer keeps the original address",
    through(compute, copy) === pre.instructions[0],
  );
  const bareCopy = new IRInstruction(0x128, 0x12c, IROpcode.Assign, [
    reg("address"),
    reg("pointer"),
  ]);
  assert(
    "a bare IR copy keeps the original address",
    through(compute, bareCopy) === pre.instructions[0],
  );
  const wrongWidth = assign(
    0x128,
    regExpr("address"),
    new RegisterExpression(new IRRegister("pointer", 16)),
  );
  assert(
    "a narrowed copy cannot supply the address",
    !through(compute, wrongWidth),
  );
  assert(
    "changing the original pointer after the copy is harmless",
    through(compute, copy, assign(0x12c, regExpr("pointer"), numExpr(0))) ===
      pre.instructions[0],
  );
  const shifted = assign(
    0x128,
    regExpr("address"),
    new BinaryOpExpression("+", numExpr(4), regExpr("pointer")),
  );
  const start = assign(
    0x124,
    regExpr("pointer"),
    new BinaryOpExpression("-", regExpr("frame"), numExpr(12)),
  );
  assert(
    "nested fixed additions compose signed offsets",
    through(start, shifted) === pre.instructions[0],
  );
  pre.instructions[0] = initInst;
  tail.instructions[0] = iterInst;
}
{
  function localLoop(ops: string[], index = 0) {
    const fn = new IRFunction("localLoop", 0x500);
    const pre = fn.createBlock(0x500);
    const loop = fn.createBlock(0x510);
    const exit = fn.createBlock(0x560);
    function emit(block: IRBasicBlock, disasm: string) {
      // The interpreter stack pointer itself looks like a native counter.
      const inst = assign(
        block.endAddr,
        regExpr("sp"),
        new BinaryOpExpression("+", regExpr("sp"), numExpr(4)),
      );
      inst.disasm = disasm;
      block.addInstruction(inst);
      return inst;
    }
    emit(pre, "ldc.i4.0");
    const init = emit(pre, "stloc " + index);
    for (const op of ops) emit(loop, op);
    const step = emit(loop, "stloc.s " + index);
    emit(loop, "ldloc.s " + index);
    const branch = cjmp(loop.endAddr, "ne", loop.addr, exit.addr);
    branch.disasm = "brtrue.s 0x510";
    loop.addInstruction(branch);
    pre.addSuccessor(loop);
    loop.addSuccessor(loop);
    loop.addSuccessor(exit);
    new CilStackRecovery().apply(fn);
    const [fact] = new LoopRecoveryPass().analyze(fn);
    return { fact, init, step };
  }
  const increment = ["ldloc.0", "ldc.i4.1", "add"];
  for (const ops of [increment, [...increment, "nop", "nop", "nop", "nop"]]) {
    const { fact, init, step } = localLoop(ops);
    assert(
      "CIL local zero survives " + ops.join(" "),
      fact.counter === 0 && fact.initInst === init && fact.iterInst === step,
    );
  }
  assert(
    "a converted decrement keeps the numeric local index",
    localLoop(["ldloc.s 12", "ldc.i4.1", "sub", "conv.i4"], 12).fact.counter ===
      12,
  );
  for (
    const ops of [
      [...increment, "pop", "ldc.i4.7"],
      ["ldc.i4.1", "ldloc.0", "sub"],
      ["ldloc.1", "ldc.i4.1", "add"],
      ["ldloca.s 0", "ldc.i4.1", "add"],
    ]
  ) {
    const { fact } = localLoop(ops);
    assert(
      ops.join(" ") + " does not update local zero",
      fact.counter === undefined && !fact.iterInst && !fact.initInst,
    );
  }
}
{
  const call = new IRInstruction(0x104, 0x108, IROpcode.Call);
  pre.instructions.push(call);
  assert(
    "a call can overwrite the register initializer",
    !new LoopRecoveryPass().analyze(fn)[0].initInst,
  );
  call.callStorage = { argumentRegisters: [], preservedRegisters: ["i"] };
  assert(
    "a preserved counter survives the call",
    new LoopRecoveryPass().analyze(fn)[0].initInst === initInst,
  );
  pre.instructions.pop();
  const guard = cjmp(0x104, "ne", header.addr, exit.addr);
  const effects = new ConditionalEffectExpression(regExpr("i"), [
    new AssignExpression(regExpr("pc"), numExpr(header.addr)),
  ]);
  guard.expr = effects;
  pre.instructions.push(guard);
  assert(
    "a guard that reads the counter preserves its initializer",
    new LoopRecoveryPass().analyze(fn)[0].initInst === initInst,
  );
  effects.whenFalse.push(new AssignExpression(regExpr("i"), numExpr(1)));
  assert(
    "a guarded counter write cannot supply or preserve the initializer",
    !new LoopRecoveryPass().analyze(fn)[0].initInst,
  );
  pre.instructions.pop();
}
{
  const reload = (base: string) =>
    assign(
      0x10c,
      regExpr("i"),
      new MemoryExpression(new IRMemoryRef(reg(base), 8, undefined, 1, 32)),
    );
  header.instructions.unshift(reload("sp"));
  const [scratch] = new LoopRecoveryPass().analyze(fn);
  assert(
    "a reloaded scratch register cannot carry the iterator",
    !!scratch.headerReloadsIterator && !scratch.initInst && !scratch.iterInst,
  );
  header.instructions[0] = reload("i");
  assert(
    "a reload through the iterator still uses the previous value",
    new LoopRecoveryPass().analyze(fn)[0].iterInst === iterInst,
  );
  header.instructions.shift();
}

{
  const range: [number, number] = [0x100, 0x140];
  const ref = (name: string) => new VarRefExpr(range, name);
  const step = new ExprStmtNode(range, new CallExpr(range, "advance", []));
  const guard = new IfNode(
    range,
    ref("done"),
    new BlockNode(range, [new BreakNode(range)]),
    new BlockNode(range, [
      new IfNode(
        range,
        ref("valid"),
        new BlockNode(range, [step, new ContinueNode(range)]),
        new BlockNode(range, [new ReturnNode(range)]),
      ),
    ]),
  );
  const loop = new LoopNode(
    range,
    LoopType.While,
    undefined,
    new ConstExpr(range, 1),
    undefined,
    new BlockNode(range, [step, guard]),
  );
  simplifyRegionLoops([loop]);
  assert(
    "a guard preceded by work stays in the loop body",
    loop.condition instanceof ConstExpr,
  );
  loop.body.statements.shift();
  simplifyRegionLoops([loop]);
  const early = loop.body.statements[0] as IfNode;
  assert(
    "only a leading break becomes a while guard",
    loop.condition?.toString().includes("!done") === true &&
      early.condition.toString().includes("!valid") && !early.elseBlock &&
      early.thenBlock.statements[0] instanceof ReturnNode &&
      loop.body.statements[1] === step && loop.body.statements.length === 2,
  );
  const outerExit = new BreakNode(range);
  outerExit.loopLabel = "outer";
  const nonlocal = new IfNode(
    range,
    ref("stop"),
    new BlockNode(range, [outerExit]),
  );
  loop.condition = new ConstExpr(range, 1);
  loop.body.statements = [nonlocal, step];
  simplifyRegionLoops([loop]);
  assert(
    "a labelled exit cannot become the inner loop condition",
    loop.condition instanceof ConstExpr && loop.body.statements[0] === nonlocal,
  );
}

// A counted loop may have an early break before its conditional backedge.
// The backedge remains the loop condition; the first side exit is body flow.
{
  const counted = new IRFunction("counted_with_break", 0x180);
  const preheader = new IRBasicBlock(0x180);
  const bodyBlock = new IRBasicBlock(0x190);
  const latchBlock = new IRBasicBlock(0x1a0);
  const exitBlock = new IRBasicBlock(0x1b0);
  const initial = assign(0x180, regExpr("i"), numExpr(0));
  const entryGuard = cjmp(0x184, "ge", exitBlock.addr, bodyBlock.addr);
  const earlyBreak = cjmp(0x194, "ge", exitBlock.addr, latchBlock.addr);
  const increment = assign(
    0x1a0,
    regExpr("i"),
    new BinaryOpExpression("+", regExpr("i"), numExpr(1)),
  );
  const backedge = cjmp(0x1a4, "lt", bodyBlock.addr, exitBlock.addr);
  preheader.addInstruction(initial);
  preheader.addInstruction(entryGuard);
  bodyBlock.addInstruction(earlyBreak);
  latchBlock.addInstruction(increment);
  latchBlock.addInstruction(backedge);
  preheader.addSuccessor(bodyBlock);
  preheader.addSuccessor(exitBlock);
  bodyBlock.addSuccessor(latchBlock);
  bodyBlock.addSuccessor(exitBlock);
  latchBlock.addSuccessor(bodyBlock);
  latchBlock.addSuccessor(exitBlock);
  for (const block of [preheader, bodyBlock, latchBlock, exitBlock]) {
    addBlock(counted, block);
  }
  const loops = new LoopRecoveryPass().analyze(counted);
  assert(
    "counted loop uses its conditional backedge instead of an early break",
    loops.length === 1 && loops[0].condInst === backedge &&
      loops[0].iterInst === increment && loops[0].latchTested === true &&
      loops[0].entryGuarded === true &&
      loops[0].extraCondInsts === undefined,
  );

  preheader.instructions.pop();
  preheader.endAddr = initial.endAddr;
  preheader.successors.delete(exitBlock);
  exitBlock.predecessors.delete(preheader);
  const extraTests = () =>
    new LoopRecoveryPass().analyze(counted)[0].extraCondInsts;
  const extra = extraTests();
  assert(
    "without a guard, a pure test of the same exit joins the latch condition",
    extra?.length === 1 && extra[0].inst === earlyBreak && extra[0].inverted,
  );
  bodyBlock.instructions.unshift(
    new IRInstruction(0x190, 0x194, IROpcode.Call),
  );
  assert("an exit after a call stays a break", extraTests() === undefined);

  const pointer = reg("ptr");
  const ref = new IRMemoryRef(pointer);
  const store = new AssignExpression(new MemoryExpression(ref), regExpr("v"));
  const copy = new AssignExpression(regExpr("dst"), regExpr("v"));
  const device = new IRMemoryRef();
  device.hardwareRegister = {
    name: "status",
    address: 16,
    bits: 32,
    fields: [],
  };
  const read = new AssignExpression(
    regExpr("dst"),
    new MemoryExpression(device),
  );
  for (
    const [label, effects, combine] of [
      ["register copy", [copy], true],
      [
        "guarded copy",
        [new ConditionalEffectExpression(regExpr("ok"), [copy])],
        true,
      ],
      ["store with writeback", [store, copy], false],
      ["guarded store", [
        new ConditionalEffectExpression(regExpr("ok"), [], [store]),
      ], false],
      ["unlifted effect", [new UnknownEffectExpression("unknown")], false],
      ["device read", [read], false],
    ] as const
  ) {
    const before = new IRInstruction(
      0x190,
      0x194,
      IROpcode.Assign,
      [],
      effects.at(-1),
    );
    before.exprs = [...effects];
    bodyBlock.instructions[0] = before;
    assert(
      `combine exit after ${label} only when safe`,
      !!extraTests() === combine,
    );
  }
  bodyBlock.instructions[0] = new IRInstruction(0x190, 0x194, IROpcode.Assign, [
    ref,
    reg("v"),
  ]);
  assert("operand-only store keeps the break", extraTests() === undefined);
}

// A store on either incoming path keeps the side exit in the body.
// The latch's effects happen after this test, even when laid out first.
for (const reversed of [false, true]) {
  const layout = reversed ? [64, 48, 32, 16] : [16, 32, 48, 64];
  const fn = new IRFunction("side_exit", layout[0]);
  const [head, arm, check, latch] = layout.map((addr) => fn.createBlock(addr));
  const done = fn.createBlock(80);
  head.addSuccessor(arm);
  head.addSuccessor(check);
  arm.addSuccessor(check);
  check.addSuccessor(done);
  check.addSuccessor(latch);
  latch.addSuccessor(head);
  latch.addSuccessor(done);
  head.addInstruction(cjmp(head.addr, "ne", arm.addr, check.addr));
  const side = cjmp(check.addr, "eq", done.addr, latch.addr);
  check.addInstruction(side);
  const store = (addr: number) =>
    assign(addr, new MemoryExpression(new IRMemoryRef(reg("p"))), regExpr("v"));
  latch.addInstruction(cjmp(latch.addr + 4, "lt", head.addr, done.addr));
  const combined = () =>
    new LoopRecoveryPass().analyze(fn)[0].extraCondInsts?.[0]?.inst === side;
  arm.addInstruction(store(arm.addr));
  assert(`a store on one path keeps the break at ${check.addr}`, !combined());
  arm.instructions.pop();
  arm.endAddr = arm.addr;
  latch.instructions.unshift(store(latch.addr));
  assert(
    `later latch store allows a pure side test at ${check.addr}`,
    combined(),
  );
  arm.addSuccessor(latch);
  arm.addInstruction(cjmp(arm.addr, "ne", latch.addr, check.addr));
  assert(
    `a path bypassing the test at ${check.addr} keeps the break`,
    !combined(),
  );
}

// A pre-test loop checks the bound, the pointer and only then the pointee.
// Neither the primary condition nor its short-circuit operands follow layout.
for (const layout of [[16, 32, 48], [16, 48, 32], [48, 32, 16]]) {
  const fn = new IRFunction("scan", layout[0]);
  const [head, guard, load, latch, exit] = [...layout, 64, 80].map((addr) =>
    fn.createBlock(addr)
  );
  const p = new VarRefExpr([0, 0], "p");
  for (
    const [block, value, next] of [
      [head, new VarRefExpr([0, 0], "n"), guard],
      [guard, p, load],
      [load, new MemExpr([0, 0], p), latch],
    ] as const
  ) {
    const branch = cjmp(block.addr, "eq", exit.addr, next.addr);
    branch.sourceCondition = new BinaryExpr(
      [block.addr, branch.endAddr],
      BinaryOperator.Eq,
      value,
      new ConstExpr([0, 0], 0),
    );
    block.addInstruction(branch);
    block.addSuccessor(exit);
    block.addSuccessor(next);
  }
  latch.addInstruction(new IRInstruction(64, 68, IROpcode.Call));
  latch.addInstruction(jmp(68, head.addr));
  latch.addSuccessor(head);
  const currentInsts = [head, guard, load, latch].flatMap((b) => b.instructions)
    .sort((a, b) => a.addr - b.addr);
  const recover = () => new LoopRecoveryPass().analyze(fn);
  const render = () => {
    const stmts: AstNode[] = currentInsts.map((inst) =>
      inst.isCall()
        ? new ExprStmtNode([64, 68], new CallExpr([64, 68], "step", []))
        : new GotoNode([inst.addr, inst.endAddr], inst.jump ?? head.addr)
    );
    new LoopSynthesizer().synthesizeLoops(
      stmts,
      buildFunctionFacts(fn, recover()).loops,
      loopContext(currentInsts),
    );
    return stmts;
  };
  const node = render()[0];
  assert(
    `guard precedes dereference in layout ${layout}`,
    node instanceof LoopNode && node.loopType === LoopType.While &&
      node.condition?.toString() === "(((n != 0) && (p != 0)) && (*p != 0))" &&
      node.body.statements.length === 1,
  );
  const middle = guard.instructions[0];
  middle.sourceCondition = undefined;
  const original = render();
  assert(
    `an unknown guard keeps all branches in layout ${layout}`,
    original.length === currentInsts.length &&
      original.filter((s) => s instanceof GotoNode).length === 4,
  );
  const other = fn.createBlock(96);
  middle.jump = other.addr;
  guard.successors.delete(exit);
  exit.predecessors.delete(guard);
  guard.addSuccessor(other);
  assert(
    `a different exit prevents moving the dereference in layout ${layout}`,
    recover()[0].extraCondInsts === undefined,
  );
}

const incompleteLoop = {
  ...recovered[0],
  initInst: undefined,
  confidence: "low" as const,
};
const incompleteFacts = buildFunctionFacts(fn, [incompleteLoop]);
assert(
  "low confidence loop is diagnosed before synthesis",
  incompleteFacts.diagnostics.some((diag) =>
    diag.phase === "loop-facts" &&
    diag.addr === recovered[0].header &&
    diag.message.includes("confidence low")
  ),
);
const incompleteStmts: AstNode[] = [
  new ExprStmtNode(
    [0x120, 0x124],
    new CallExpr([0x120, 0x124], "printf", [new ConstExpr([0, 0], "Count %d")]),
  ),
];
new LoopSynthesizer().synthesizeLoops(
  incompleteStmts,
  incompleteFacts.loops,
  loopContext([cmpInst, branchInst]),
);
assert(
  "synthesizer does not invent loop with missing facts",
  incompleteStmts.every((stmt) => stmt.kind !== AstKind.Loop),
);

const printfNode = new ExprStmtNode(
  [0x120, 0x124],
  new CallExpr([0x120, 0x124], "printf", [
    new ConstExpr([0, 0], "Count %d"),
    new ConstExpr([0, 0], 123),
  ]),
);
const iterNode = new AssignmentNode(
  [0x130, 0x134],
  new VarRefExpr([0, 0], "i"),
  new BinaryExpr(
    [0, 0],
    BinaryOperator.Add,
    new VarRefExpr([0, 0], "i"),
    new ConstExpr([0, 0], 1),
  ),
);
const latchCopyNode = new AssignmentNode(
  [0x134, 0x138],
  new VarRefExpr([0, 0], "x9"),
  new VarRefExpr([0, 0], "x10"),
);
const stmts: AstNode[] = [initNode, printfNode, iterNode, latchCopyNode];
assert(
  "function facts keep one complete loop fact",
  functionFacts.loops.length === 1,
);
assert(
  "loop fact preserves loop recovery provenance",
  functionFacts.loops[0].provenance.includes("loop-recovery"),
);
new LoopSynthesizer().synthesizeLoops(stmts, functionFacts.loops, {
  ...loopContext([cmpInst, branchInst]),
  mapInstructionFn: (inst) => {
    if (inst === initInst) return initNode;
    if (inst === iterInst) return iterNode;
    if (inst === latchCopyInst) return latchCopyNode;
    return undefined;
  },
});

assert("complete facts synthesize one loop", stmts.length === 1);
assert("synthesized statement is a loop", stmts[0].kind === AstKind.Loop);
const loop = stmts[0] as LoopNode;
const call = (loop.body.statements[0] as ExprStmtNode).expr as CallExpr;
assert(
  "loop synthesis does not rewrite printf arguments",
  (call.args[1] as ConstExpr).value === 123,
);
assert(
  "header-tested loop stays a pre-test loop",
  loop.loopType === LoopType.For,
);
assert(
  "all simple latch assignments remain in the for iteration sequence",
  loop.iter instanceof BlockNode &&
    loop.iter.statements[0].addrRange[0] === iterNode.addrRange[0] &&
    loop.iter.statements[1] === latchCopyNode &&
    !loop.body.statements.includes(latchCopyNode),
);

{
  // The taken edge reaches the latch, but the fallthrough leaves the
  // natural loop. Its return is physically between two loop blocks.
  const side = cjmp(0x124, "ne", 0x130, 0x128);
  const range: [number, number] = [0x124, 0x128];
  const jump = new IfNode(
    range,
    new VarRefExpr(range, "ok"),
    new BlockNode(range, [new GotoNode(range, 0x130)]),
  );
  const fail = new ReturnNode(
    [0x128, 0x12c],
    new ConstExpr([0x128, 0x12c], -1),
  );
  const list: AstNode[] = [
    initNode,
    printfNode,
    jump,
    fail,
    iterNode,
    new ReturnNode([0x140, 0x144], new ConstExpr([0x140, 0x144], 0)),
  ];
  const fact = functionFacts.loops[0];
  const blockRanges = fact.blockRanges.map((b) =>
    b.addr === 0x120 ? { ...b, endAddr: 0x128 } : b
  );
  new LoopSynthesizer().synthesizeLoops(list, [{ ...fact, blockRanges }], {
    ...loopContext([cmpInst, branchInst, side, iterInst]),
    mapInstructionFn: (inst) =>
      inst === initInst ? initNode : inst === iterInst ? iterNode : undefined,
  });
  const extracted = list.find((n) => n instanceof LoopNode) as LoopNode;
  const guard = extracted?.body.statements.find((n) =>
    n instanceof IfNode
  ) as IfNode;
  const leave = guard?.thenBlock.statements[0];
  assert(
    "interleaved error fallthrough stays reachable after loop extraction",
    guard?.condition.toString().includes("!ok") && leave instanceof GotoNode &&
      leave.target === 0x128 && list.includes(fail),
  );
}

{
  const usefulCall = new AssignmentNode(
    [0x500, 0x504],
    new VarRefExpr([0, 0], "x1"),
    new CallExpr([0x500, 0x504], "work", []),
  );
  const reload = new AssignmentNode(
    [0x508, 0x50c],
    new VarRefExpr([0, 0], "x2"),
    new VarRefExpr([0, 0], "x3"),
  );
  const loop = synthesizeVariant({
    ...counted,
    tail: 0x500,
    iterInst: assign(
      0x504,
      regExpr("i"),
      new BinaryOpExpression("+", regExpr("i"), numExpr(1)),
    ),
    blockRanges: [...counted.blockRanges, { addr: 0x500, endAddr: 0x510 }],
  }, [usefulCall, reload]);
  assert(
    "latch work before the induction update remains in the loop body",
    loop.body.statements.length === 1 &&
      loop.body.statements[0] === usefulCall &&
      loop.iter instanceof BlockNode && loop.iter.statements.length === 2 &&
      loop.iter.statements[1] === reload,
  );
}

{
  const crossRegisterIter = assign(
    0x130,
    regExpr("r8"),
    new BinaryOpExpression("-", regExpr("r4"), numExpr(1)),
  );
  crossRegisterIter.mnemonic = "dec";
  const { iter } = synthesizeVariant({
    ...counted,
    iterInst: crossRegisterIter,
    source: { ...counted.source, counter: reg("r8") },
  });
  assert(
    "cross-register decrement keeps its lifted source expression",
    iter instanceof AssignmentNode && iter.value instanceof BinaryExpr &&
      iter.value.left instanceof VarRefExpr &&
      iter.value.left.name === "r4",
  );
}

// ---------------------------------------------------------------------------
// Post-test loops: a self-loop whose only conditional exit is at the latch
// and that has no entry guard runs its body at least once. It must render
// as do/while unless the pre-test provably holds on entry.
// ---------------------------------------------------------------------------

function buildLatchTestedLoop(
  bound: IRRegister | IRConstant,
  guarded: boolean,
): {
  fn: IRFunction;
  insts: IRInstruction[];
  initInst: IRInstruction;
  iterInst: IRInstruction;
} {
  const fn2 = new IRFunction("post", 0x200);
  const pre2 = new IRBasicBlock(0x200);
  const loop2 = new IRBasicBlock(0x210);
  const exit2 = new IRBasicBlock(0x230);

  const init2 = assign(0x200, regExpr("i"), numExpr(0));
  pre2.addInstruction(init2);
  if (guarded) pre2.addInstruction(cjmp(0x204, "lt", 0x230, 0x210));

  const call2 = new IRInstruction(0x210, 0x214, IROpcode.Call, []);
  const iter2 = assign(
    0x214,
    regExpr("i"),
    new BinaryOpExpression("+", regExpr("i"), numExpr(1)),
  );
  const cmp2 = new IRInstruction(0x218, 0x21c, IROpcode.Cmp, [
    reg("i"),
    bound,
  ]);
  const branch2 = cjmp(0x21c, "ne", 0x210, 0x230);
  for (const inst of [call2, iter2, cmp2, branch2]) {
    loop2.addInstruction(inst);
  }

  pre2.addSuccessor(loop2);
  loop2.addSuccessor(loop2);
  loop2.addSuccessor(exit2);
  if (guarded) pre2.addSuccessor(exit2);
  for (const bb of [pre2, loop2, exit2]) addBlock(fn2, bb);

  return {
    fn: fn2,
    insts: [init2, call2, iter2, cmp2, branch2],
    initInst: init2,
    iterInst: iter2,
  };
}

function synthesizeLatchTestedLoop(
  bound: IRRegister | IRConstant,
  guarded = false,
): { stmts: AstNode[]; postTested: boolean } {
  const built = buildLatchTestedLoop(bound, guarded);
  const loops = new LoopRecoveryPass().analyze(built.fn);
  const facts = buildFunctionFacts(built.fn, loops);
  const init = new AssignmentNode(
    [0x200, 0x204],
    new VarRefExpr([0, 0], "i"),
    new ConstExpr([0, 0], 0),
  );
  const body = new ExprStmtNode(
    [0x210, 0x214],
    new CallExpr([0x210, 0x214], "printf", [
      new ConstExpr([0, 0], "tick %d"),
    ]),
  );
  const iter = new AssignmentNode(
    [0x214, 0x218],
    new VarRefExpr([0, 0], "i"),
    new BinaryExpr(
      [0, 0],
      BinaryOperator.Add,
      new VarRefExpr([0, 0], "i"),
      new ConstExpr([0, 0], 1),
    ),
  );
  const list: AstNode[] = [init, body, iter];
  new LoopSynthesizer().synthesizeLoops(list, facts.loops, {
    ...loopContext(built.insts),
    mapInstructionFn: (inst) => {
      if (inst === built.initInst) return init;
      if (inst === built.iterInst) return iter;
      return undefined;
    },
  });
  return { stmts: list, postTested: loops[0]?.postTested === true };
}

const runtimeBound = synthesizeLatchTestedLoop(reg("n"));
assert(
  "latch-tested unguarded loop is recovered as post-tested",
  runtimeBound.postTested,
);
assert(
  "runtime-bound post-test loop keeps its initializer in front",
  runtimeBound.stmts.length === 2 &&
    runtimeBound.stmts[0].kind === AstKind.Assignment &&
    runtimeBound.stmts[1].kind === AstKind.Loop,
);
const doWhileLoop = runtimeBound.stmts[1] as LoopNode;
assert(
  "runtime-bound post-test loop renders as do/while",
  doWhileLoop.loopType === LoopType.DoWhile,
);
assert(
  "do/while body ends with the induction update",
  doWhileLoop.body.statements[doWhileLoop.body.statements.length - 1]
    ?.kind === AstKind.Assignment,
);

const constBound = synthesizeLatchTestedLoop(new IRConstant(5, 32));
assert(
  "provable pre-test keeps the readable for-loop rendering",
  constBound.stmts.length === 1 &&
    (constBound.stmts[0] as LoopNode).loopType === LoopType.For,
);

// The same entry decision can lie on either side of the loop in memory.
// The high arm can also rejoin the low arm instead of skipping the loop.
for (const addr of [0, 64]) {
  for (const inverted of [false, true]) {
    const fn = new IRFunction("guard", addr);
    const guard = fn.createBlock(addr);
    const setup = fn.createBlock(8);
    const header = fn.createBlock(16);
    const latch = fn.createBlock(32);
    const exit = fn.createBlock(48);
    const arm = fn.createBlock(56);
    const [taken, fall] = inverted ? [setup, arm] : [arm, setup];
    guard.addInstruction(cjmp(addr, "ne", taken.addr, fall.addr));
    guard.addSuccessor(taken);
    guard.addSuccessor(fall);
    setup.addSuccessor(header);
    header.addSuccessor(latch);
    latch.addInstruction(cjmp(latch.addr, "ne", header.addr, exit.addr));
    latch.addSuccessor(header);
    latch.addSuccessor(exit);
    arm.addSuccessor(exit);
    const loop = () => new LoopRecoveryPass().analyze(fn)[0];
    const gated = loop();
    assert(
      `guard at ${addr} via ${taken.addr} can skip the loop`,
      gated.entryGuarded === true && gated.postTested === false,
    );
    arm.successors.delete(exit);
    exit.predecessors.delete(arm);
    arm.addSuccessor(setup);
    const bare = loop();
    assert(
      `both arms at ${addr} via ${taken.addr} enter the loop`,
      bare.entryGuarded === false && bare.postTested === true,
    );
  }
}

{
  const fn = new IRFunction("nested", 64);
  const guard = fn.createBlock(64);
  const inner = fn.createBlock(16);
  const outerLatch = fn.createBlock(32);
  const exit = fn.createBlock(48);
  guard.addInstruction(cjmp(64, "ne", 16, 32));
  guard.addSuccessor(inner);
  guard.addSuccessor(outerLatch);
  inner.addInstruction(cjmp(16, "ne", 16, 32));
  inner.addSuccessor(inner);
  inner.addSuccessor(outerLatch);
  outerLatch.addInstruction(cjmp(32, "ne", 64, 48));
  outerLatch.addSuccessor(guard);
  outerLatch.addSuccessor(exit);
  const loops = new LoopRecoveryPass().analyze(fn);
  assert(
    "reaching the inner header on a later outer iteration still skips this one",
    loops.find((loop) => loop.header === inner.addr)?.entryGuarded === true &&
      loops.find((loop) => loop.header === guard.addr)?.entryGuarded === false,
  );
}

const guarded = buildLatchTestedLoop(reg("n"), true);
const guardedLoops = new LoopRecoveryPass().analyze(guarded.fn);
assert(
  "entry guard suppresses the post-test rendering",
  guardedLoops.length === 1 && guardedLoops[0].postTested === false &&
    guardedLoops[0].entryGuarded === true,
);
const guardedSynth = synthesizeLatchTestedLoop(reg("n"), true);
assert(
  "entry-guarded loop keeps its initializer before the loop",
  guardedSynth.stmts.length === 2 &&
    guardedSynth.stmts[0].kind === AstKind.Assignment &&
    guardedSynth.stmts[1].kind === AstKind.Loop &&
    (guardedSynth.stmts[1] as LoopNode).init === undefined,
);
assert(
  "entry-guarded latch loop keeps its post-test shape",
  (guardedSynth.stmts[1] as LoopNode).loopType === LoopType.DoWhile,
);

// Multiple backedges to one header can describe nested natural-loop sets.
// The smaller set is only a conditional shortcut/continue inside the full
// loop and must not become a separate do/while.
{
  const fnM = new IRFunction("multiLatch", 0x600);
  const entryM = new IRBasicBlock(0x600);
  const headerM = new IRBasicBlock(0x610);
  const shortcutM = new IRBasicBlock(0x620);
  const latchM = new IRBasicBlock(0x630);
  const exitM = new IRBasicBlock(0x640);

  entryM.addInstruction(jmp(0x600, 0x610));
  const headerWork = assign(0x610, regExpr("item"), regExpr("next"));
  const headerExit = cjmp(0x614, "eq", 0x640, 0x620);
  headerM.addInstruction(headerWork);
  headerM.addInstruction(headerExit);
  const shortcut = cjmp(0x620, "eq", 0x610, 0x630);
  shortcutM.addInstruction(shortcut);
  latchM.addInstruction(jmp(0x630, 0x610));

  entryM.addSuccessor(headerM);
  headerM.addSuccessor(exitM);
  headerM.addSuccessor(shortcutM);
  shortcutM.addSuccessor(headerM);
  shortcutM.addSuccessor(latchM);
  latchM.addSuccessor(headerM);
  for (const block of [entryM, headerM, shortcutM, latchM, exitM]) {
    addBlock(fnM, block);
  }

  const multiLatch = new LoopRecoveryPass().analyze(fnM);
  assert(
    "strict-subset backedge loop is folded into the maximal loop",
    multiLatch.length === 1 && multiLatch[0].tail === latchM.addr,
  );
  assert(
    "maximal multi-latch loop keeps every body block",
    multiLatch[0].blocks.has(headerM.addr) &&
      multiLatch[0].blocks.has(shortcutM.addr) &&
      multiLatch[0].blocks.has(latchM.addr),
  );
  assert(
    "multi-latch loop uses its real exit test",
    multiLatch[0].condInst === headerExit,
  );
  assert(
    "maximal loop records the absorbed shortcut backedge",
    multiLatch[0].absorbedShortcutBackedge === true,
  );

  const facts = buildFunctionFacts(fnM, multiLatch);
  assert(
    "multi-latch cycle remains eligible for conservative structuring",
    facts.loops.length === 1,
  );
  const headerWorkNode = new AssignmentNode(
    [0x610, 0x614],
    new VarRefExpr([0x610, 0x614], "item"),
    new VarRefExpr([0x610, 0x614], "next"),
  );
  const exitNode = new IfNode(
    [0x614, 0x618],
    new VarRefExpr([0x614, 0x618], "finished"),
    new BlockNode([0x614, 0x618], [
      new GotoNode([0x614, 0x618], exitM.addr),
    ]),
  );
  const shortcutNode = new IfNode(
    [0x620, 0x624],
    new VarRefExpr([0x620, 0x624], "skip"),
    new BlockNode([0x620, 0x624], [
      new GotoNode([0x620, 0x624], headerM.addr),
    ]),
  );
  const body: AstNode[] = [
    headerWorkNode,
    exitNode,
    shortcutNode,
    new GotoNode([0x630, 0x634], headerM.addr),
  ];
  new LoopSynthesizer().synthesizeLoops(body, facts.loops, {
    ...loopContext([headerWork, headerExit, shortcut]),
    mapInstructionFn: (inst) => inst === headerExit ? exitNode : undefined,
  });
  const cycle = body[0] as LoopNode;
  assert(
    "multi-latch cycle structures as an unconditional while",
    body.length === 1 && cycle.kind === AstKind.Loop &&
      cycle.loopType === LoopType.While &&
      (cycle.condition as ConstExpr).value === 1,
  );
  assert(
    "multi-latch cycle retains structured break and continue edges",
    cycle.toString().includes("break") && cycle.toString().includes("continue"),
  );
}

// A VM-specific lifter may map a conditional jump directly to an IfNode when
// there is no separate compare/flags instruction. Loop synthesis must consume
// the predicate rather than placing the whole statement in `while (...)`.
{
  const branch = new IRInstruction(0x280, 0x284, IROpcode.CJmp, []);
  branch.mnemonic = "jmp_false";
  branch.jump = 0x270;
  const predicate = new UnaryExpr(
    [0x280, 0x284],
    UnaryOperator.LogicalNot,
    new VarRefExpr([0x280, 0x284], "value"),
  );
  const mapped = new IfNode(
    [0x280, 0x284],
    predicate,
    new BlockNode([0x280, 0x284], [
      new GotoNode([0x280, 0x284], 0x270),
    ]),
  );
  const condition = (conditionInverted: boolean) =>
    synthesizeVariant(
      { ...counted, condInst: branch, conditionInverted },
      [],
      mapped,
    ).condition;
  assert(
    "directly lifted branch contributes an expression loop condition",
    condition(false) === predicate,
  );
  const inverted = condition(true);
  assert(
    "directly lifted negated branch condition is inverted cleanly",
    inverted instanceof VarRefExpr && inverted.name === "value",
  );
}

// ---------------------------------------------------------------------------
// Bare guarded do/while: a multi-exit pointer walk with an entry guard and no
// induction variable. The exit test is the backedge in the latch (not the
// first side-exit break), so it is latch-tested and recovers as do/while even
// though postTested is false (a guard is present) and there is no counter.
// ---------------------------------------------------------------------------
{
  const fnB = new IRFunction("bare", 0x300);
  const preB = new IRBasicBlock(0x300);
  const bodyB = new IRBasicBlock(0x310); // header
  const midB = new IRBasicBlock(0x320);
  const latchB = new IRBasicBlock(0x330);
  const exitB = new IRBasicBlock(0x340);

  preB.addInstruction(assign(0x300, regExpr("p"), regExpr("arg")));
  preB.addInstruction(cjmp(0x304, "ne", 0x310, 0x340)); // guard: enter iff p != 0

  bodyB.addInstruction(new IRInstruction(0x310, 0x314, IROpcode.Call, []));
  const sideExit = cjmp(0x314, "eq", 0x340, 0x320); // break out of the loop
  bodyB.addInstruction(sideExit);
  midB.addInstruction(assign(0x320, regExpr("p"), regExpr("q"))); // reload, not a counter
  const cmpP = new IRInstruction(0x330, 0x334, IROpcode.Cmp, [
    reg("p"),
    new IRConstant(0, 32),
  ]);
  latchB.addInstruction(cmpP);
  const backedge = cjmp(0x334, "ne", 0x310, 0x340); // continue while p != 0
  latchB.addInstruction(backedge);

  preB.addSuccessor(bodyB);
  preB.addSuccessor(exitB);
  bodyB.addSuccessor(exitB);
  bodyB.addSuccessor(midB);
  midB.addSuccessor(latchB);
  latchB.addSuccessor(bodyB);
  latchB.addSuccessor(exitB);
  for (const bb of [preB, bodyB, midB, latchB, exitB]) addBlock(fnB, bb);

  const bareLoops = new LoopRecoveryPass().analyze(fnB);
  assert("bare guarded loop is detected", bareLoops.length === 1);
  assert(
    "bare loop is latch-tested via the backedge condition",
    bareLoops[0].latchTested === true && bareLoops[0].condInst === backedge,
  );
  assert(
    "bare loop condition is the backedge, not the side-exit break",
    bareLoops[0].condInst !== sideExit,
  );
  assert(
    "bare guarded loop is still not marked postTested",
    bareLoops[0].postTested === false,
  );

  const bareFacts = buildFunctionFacts(fnB, bareLoops);
  assert(
    "a latch-tested bare loop survives fact building despite missing init/iter",
    bareFacts.loops.length === 1,
  );

  const bodyCall = new ExprStmtNode(
    [0x310, 0x314],
    new CallExpr([0x310, 0x314], "handle", []),
  );
  const reload = new AssignmentNode(
    [0x320, 0x324],
    new VarRefExpr([0, 0], "p"),
    new VarRefExpr([0, 0], "q"),
  );
  // Before loop synthesis the backedge is a goto at the latch address; it
  // anchors the loop region and is consumed by the do/while condition.
  const backedgeGoto = new GotoNode([0x334, 0x338], 0x310);
  const list: AstNode[] = [bodyCall, reload, backedgeGoto];
  new LoopSynthesizer().synthesizeLoops(
    list,
    bareFacts.loops,
    loopContext([cmpP, backedge]),
  );
  const bareLoopNode = list.find((s) => s.kind === AstKind.Loop) as
    | LoopNode
    | undefined;
  assert(
    "bare guarded loop synthesizes as do/while",
    !!bareLoopNode && bareLoopNode.loopType === LoopType.DoWhile,
  );
}

// ---------------------------------------------------------------------------
// Bare pre-test while: a header-tested pointer walk with a condition-only
// header and an unconditional backedge. The test precedes the body, so it
// recovers as a while (not do/while), and only when the header carries no
// value-defining work (which would belong to the condition).
// ---------------------------------------------------------------------------
{
  const fnW = new IRFunction("while", 0x400);
  const preW = new IRBasicBlock(0x400);
  const headerW = new IRBasicBlock(0x410);
  const bodyW = new IRBasicBlock(0x420);
  const latchW = new IRBasicBlock(0x430);
  const exitW = new IRBasicBlock(0x440);

  preW.addInstruction(assign(0x400, regExpr("p"), regExpr("arg")));
  const cmpW = new IRInstruction(0x410, 0x414, IROpcode.Cmp, [
    reg("p"),
    new IRConstant(0, 32),
  ]);
  headerW.addInstruction(cmpW);
  const headBranch = cjmp(0x414, "eq", 0x440, 0x420); // exit when p == 0
  headerW.addInstruction(headBranch);
  bodyW.addInstruction(new IRInstruction(0x420, 0x424, IROpcode.Call, []));
  latchW.addInstruction(jmp(0x430, 0x410)); // unconditional backedge

  preW.addSuccessor(headerW);
  headerW.addSuccessor(exitW);
  headerW.addSuccessor(bodyW);
  bodyW.addSuccessor(latchW);
  latchW.addSuccessor(headerW);
  for (const bb of [preW, headerW, bodyW, latchW, exitW]) addBlock(fnW, bb);

  const whileLoops = new LoopRecoveryPass().analyze(fnW);
  assert("pre-test loop is detected", whileLoops.length === 1);
  assert(
    "condition-only header is marked header-tested, not latch-tested",
    whileLoops[0].headerTested === true &&
      whileLoops[0].latchTested !== true,
  );

  const whileFacts = buildFunctionFacts(fnW, whileLoops);
  // The header's conditional branch anchors the loop region and is consumed by
  // the while condition.
  const headerBranchStmt = new GotoNode([0x414, 0x418], 0x440);
  const whileBody = new ExprStmtNode(
    [0x420, 0x424],
    new CallExpr([0x420, 0x424], "step", []),
  );
  const wlist: AstNode[] = [
    headerBranchStmt,
    whileBody,
    new GotoNode([0x430, 0x434], 0x410),
  ];
  new LoopSynthesizer().synthesizeLoops(
    wlist,
    whileFacts.loops,
    loopContext([cmpW, headBranch]),
  );
  const whileNode = wlist.find((s) => s.kind === AstKind.Loop) as
    | LoopNode
    | undefined;
  assert(
    "bare header-tested loop synthesizes as while",
    !!whileNode && whileNode.loopType === LoopType.While,
  );

  // A header with value-defining work is NOT recovered as a bare while: the
  // computation would be mis-placed after the condition.
  const fnW2 = new IRFunction("whileImpure", 0x500);
  const pre2 = new IRBasicBlock(0x500);
  const header2 = new IRBasicBlock(0x510);
  const body2 = new IRBasicBlock(0x520);
  const latch2 = new IRBasicBlock(0x530);
  const exit2 = new IRBasicBlock(0x540);
  pre2.addInstruction(assign(0x500, regExpr("p"), regExpr("arg")));
  header2.addInstruction(assign(0x510, regExpr("p"), regExpr("q"))); // work in header
  header2.addInstruction(cjmp(0x514, "eq", 0x540, 0x520));
  body2.addInstruction(new IRInstruction(0x520, 0x524, IROpcode.Call, []));
  latch2.addInstruction(jmp(0x530, 0x510));
  pre2.addSuccessor(header2);
  header2.addSuccessor(exit2);
  header2.addSuccessor(body2);
  body2.addSuccessor(latch2);
  latch2.addSuccessor(header2);
  for (const bb of [pre2, header2, body2, latch2, exit2]) addBlock(fnW2, bb);
  const impure = new LoopRecoveryPass().analyze(fnW2);
  assert(
    "a header with value-defining work is not header-tested",
    impure.length === 1 && impure[0].headerTested !== true,
  );

  // CIL spells an enumerator while-condition as consumed stack producers in
  // the header (`ldloca; call MoveNext; brtrue`). Once CilStackRecovery has
  // attached the complete condition to the branch, these producers are part
  // of the condition and must not make the header look impure.
  const fnCil = new IRFunction("cilWhile", 0x600);
  const preCil = new IRBasicBlock(0x600);
  const headerCil = new IRBasicBlock(0x610);
  const bodyCil = new IRBasicBlock(0x620);
  const latchCil = new IRBasicBlock(0x630);
  const exitCil = new IRBasicBlock(0x640);
  const loadEnumerator = new IRInstruction(
    0x610,
    0x612,
    IROpcode.Invalid,
    [],
  );
  loadEnumerator.sourceStatement = null;
  const moveNext = new IRInstruction(0x612, 0x617, IROpcode.Call, []);
  moveNext.sourceStatement = null;
  const cilBranch = cjmp(0x617, "ne", 0x620, 0x640);
  const moveNextCall = new CallExpr(
    [0x612, 0x617],
    "Enumerator.MoveNext(this;):bool",
    [new VarRefExpr([0x610, 0x612], "l1")],
  );
  cilBranch.sourceCondition = new BinaryExpr(
    [0x617, 0x61b],
    BinaryOperator.Ne,
    moveNextCall,
    new ConstExpr([0x617, 0x61b], 0),
  );
  headerCil.addInstruction(loadEnumerator);
  headerCil.addInstruction(moveNext);
  headerCil.addInstruction(cilBranch);
  bodyCil.addInstruction(new IRInstruction(0x620, 0x624, IROpcode.Call, []));
  latchCil.addInstruction(jmp(0x630, 0x610));
  preCil.addSuccessor(headerCil);
  headerCil.addSuccessor(bodyCil);
  headerCil.addSuccessor(exitCil);
  bodyCil.addSuccessor(latchCil);
  latchCil.addSuccessor(headerCil);
  for (const bb of [preCil, headerCil, bodyCil, latchCil, exitCil]) {
    addBlock(fnCil, bb);
  }
  const cilLoops = new LoopRecoveryPass().analyze(fnCil);
  assert(
    "consumed CIL condition producers preserve a header-tested loop",
    cilLoops.length === 1 && cilLoops[0].headerTested === true,
  );
  assert(
    "CIL enumerator loops remain eligible for bare while synthesis",
    buildFunctionFacts(fnCil, cilLoops).loops.length === 1,
  );
}

// The entry jumps over the continuation to the header. A failed call falls
// through to an early return; successful calls enter the earlier continuation.
{
  const fn = new IRFunction("rotatedEarlyReturn", 0x900);
  const entry = new IRBasicBlock(0x900);
  const continuation = new IRBasicBlock(0x910);
  const header = new IRBasicBlock(0x920);
  const body = new IRBasicBlock(0x930);
  const failure = new IRBasicBlock(0x940);
  const success = new IRBasicBlock(0x950);
  entry.addInstruction(jmp(0x900, 0x920));
  continuation.addInstruction(new IRInstruction(0x910, 0x914, IROpcode.Call));
  continuation.addInstruction(jmp(0x914, 0x920));
  const compare = new IRInstruction(0x920, 0x924, IROpcode.Cmp, [
    reg("p"),
    new IRConstant(0, 32),
  ]);
  const exit = cjmp(0x924, "eq", 0x950, 0x930);
  header.addInstruction(compare);
  header.addInstruction(exit);
  body.addInstruction(new IRInstruction(0x930, 0x934, IROpcode.Call));
  const retry = cjmp(0x934, "eq", 0x910, 0x940);
  body.addInstruction(retry);
  failure.addInstruction(new IRInstruction(0x940, 0x944, IROpcode.Ret));
  success.addInstruction(new IRInstruction(0x950, 0x954, IROpcode.Ret));
  entry.addSuccessor(header);
  continuation.addSuccessor(header);
  header.addSuccessor(success);
  header.addSuccessor(body);
  body.addSuccessor(continuation);
  body.addSuccessor(failure);
  for (const block of [entry, continuation, header, body, failure, success]) {
    addBlock(fn, block);
  }
  const facts = buildFunctionFacts(fn, new LoopRecoveryPass().analyze(fn));
  const call = (addr: number, name: string) =>
    new ExprStmtNode(
      [addr, addr + 4],
      new CallExpr([addr, addr + 4], name, []),
    );
  const resume = call(0x910, "resume"), checked = call(0x930, "checked");
  const fail = new ReturnNode(
    [0x940, 0x944],
    new ConstExpr([0x940, 0x944], -99),
  );
  const list: AstNode[] = [
    new GotoNode([0x900, 0x904], 0x920),
    resume,
    new GotoNode([0x914, 0x918], 0x920),
    new GotoNode([0x924, 0x928], 0x950),
    checked,
    new IfNode(
      [0x934, 0x938],
      new VarRefExpr([0x934, 0x938], "ok"),
      new BlockNode([0x934, 0x938], [new GotoNode([0x934, 0x938], 0x910)]),
    ),
    fail,
    new ReturnNode([0x950, 0x954], new ConstExpr([0x950, 0x954], 0)),
  ];
  const insts = [...fn.basicBlocks.values()].flatMap((block) =>
    block.instructions
  );
  new LoopSynthesizer().synthesizeLoops(list, facts.loops, loopContext(insts));
  const loop = list.find((stmt) => stmt instanceof LoopNode) as LoopNode;
  assert(
    "rotated loop runs the call before the continuation",
    loop?.body.statements[0] === checked &&
      loop.body.statements.includes(resume),
  );
  const error = loop?.body.statements[1] as IfNode;
  assert(
    "rotated loop preserves its fallthrough error return",
    error instanceof IfNode && error.thenBlock.statements.includes(fail),
  );
}

for (
  const mode of [
    "closed",
    "unique",
    "chain",
    "guarded tail",
    "second entry",
    "shared",
    "external",
    "break",
    "early break",
    "guarded",
    "indirect",
  ]
) {
  const r: [number, number] = [4, 8];
  const arm = new BlockNode(r, [
    mode === "break" ? new BreakNode(r) : new GotoNode(r, 12),
  ]);
  const dispatch = new SwitchNode(r, new VarRefExpr(r, "choice"), [
    new SwitchCase(r, "default", arm),
  ]);
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new ConstExpr(r, 1),
    undefined,
    new BlockNode(r, [dispatch]),
  );
  if (mode === "early break") {
    loop.body.statements.unshift(
      new IfNode(
        r,
        new VarRefExpr(r, "done"),
        new BlockNode(r, [new BreakNode(r)]),
      ),
    );
  }
  if (mode === "guarded") {
    dispatch.cases[0].whereCondition = new VarRefExpr(r, "ready");
  }
  const jumpTable = new CallExpr(r, "indirect", []);
  jumpTable.branchTargets = [12];
  if (mode === "second entry") {
    dispatch.cases.push(
      new SwitchCase(r, 1, new BlockNode(r, [new GotoNode(r, 20)])),
    );
  }
  if (mode === "shared") {
    dispatch.cases.push(
      new SwitchCase(r, 1, new BlockNode(r, [new GotoNode(r, 12)])),
    );
  }
  const size = loop.body.statements.length;
  const list: AstNode[] = [
    ...(mode === "indirect" ? [new ExprStmtNode(r, jumpTable)] : []),
    ...(mode === "external" ? [new GotoNode([0, 4], 12)] : []),
    new LabelNode(r, "label_4"),
    loop,
    new LabelNode([12, 12], "label_c"),
    ...(mode === "guarded tail" || mode === "second entry"
      ? [
        new IfNode(
          r,
          new VarRefExpr(r, "skip"),
          new BlockNode(r, [new GotoNode(r, 20)]),
        ),
        new ExprStmtNode(r, new CallExpr(r, "step", [])),
        new LabelNode([20, 20], "label_14"),
        new GotoNode(r, 4),
        new LabelNode([24, 24], "label_18"),
      ]
      : []),
    ...(mode === "chain"
      ? [new GotoNode(r, 16), new LabelNode([16, 16], "label_10")]
      : []),
    ...(mode === "unique" || mode === "shared"
      ? [new GotoNode(r, 4), new LabelNode([16, 16], "label_10")]
      : []),
    new ExprStmtNode(r, new CallExpr(r, "work", [])),
    new GotoNode(r, 4),
  ];
  new LoopSynthesizer().recoverDispatchTails(list);
  assert(
    "move shared tails only inside a closed dispatch: " + mode,
    mode === "guarded tail"
      ? arm.statements[0] instanceof IfNode &&
        arm.statements.at(-1) instanceof ContinueNode
      : mode === "second entry"
      ? arm.statements[0] instanceof GotoNode && loop.body.statements.length > 3
      : mode === "unique"
      ? arm.statements[0] instanceof ContinueNode
      : mode === "shared"
      ? arm.statements[0] instanceof GotoNode &&
        loop.body.statements.length === 5
      : mode === "closed" || mode === "chain"
      ? loop.body.statements.length === size &&
        arm.statements[0] instanceof ExprStmtNode &&
        arm.statements[1] instanceof ContinueNode
      : loop.body.statements.length === size,
  );
}

for (const mode of ["chain", "fallthrough", "guard", "cycle", "mismatch"]) {
  const r: [number, number] = [4, 8];
  const arm = (label: number | string, ...body: AstNode[]) =>
    new SwitchCase(r, label, new BlockNode(r, body));
  const first = arm(
    1,
    new LabelNode([32, 32], "label_20"),
    new GotoNode(r, 24),
  );
  const second = arm(
    2,
    new LabelNode([24, 24], "label_18"),
    new GotoNode(r, 16),
  );
  const third = arm(
    3,
    new LabelNode([16, 16], "label_10"),
    mode === "cycle" ? new GotoNode(r, 32) : new ContinueNode(r),
  );
  const other = arm(4, ...mode === "fallthrough" ? [] : [new ContinueNode(r)]);
  if (mode === "guard") second.whereCondition = new VarRefExpr(r, "guard");
  if (mode === "mismatch") {
    (second.body.statements[1] as GotoNode).label = "other";
  }
  const arms = [
    other,
    third,
    second,
    first,
    arm("default", new GotoNode(r, 12)),
  ];
  const dispatch = new SwitchNode(r, new VarRefExpr(r, "key"), arms);
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new ConstExpr(r, 1),
    undefined,
    new BlockNode(r, [dispatch]),
  );
  const list = [
    new LabelNode(r, "label_4"),
    loop,
    new LabelNode([12, 12], "label_c"),
    new GotoNode(r, 4),
  ];
  new LoopSynthesizer().recoverDispatchTails(list);
  const jumps = arms.flatMap((c) => c.body.statements).filter((n) =>
    n instanceof GotoNode
  );
  assert(
    "preserve dispatch paths " + mode,
    mode === "guard"
      ? jumps.length === 2
      : mode === "cycle"
      ? jumps.length === 1 && jumps[0].target === 16 &&
        arms.slice(-3).map((c) => c.label).join() === "3,1,2"
      : mode === "chain"
      ? jumps.length === 0 &&
        arms.map((c) => c.label).join() === "4,1,2,3,default"
      : jumps.length === 1 &&
        arms.map((c) => c.label).join() === "4,3,1,2,default",
  );
}

for (const shared of [false, true]) {
  const r: [number, number] = [4, 8];
  const guard = (name: string) =>
    new IfNode(
      r,
      new CallExpr(r, name, []),
      new BlockNode(r, [new GotoNode(r, 20)]),
    );
  const arm = new BlockNode(r, [guard("first"), new GotoNode(r, 12)]);
  const dispatch = new SwitchNode(r, new VarRefExpr(r, "choice"), [
    new SwitchCase(r, "default", arm),
  ]);
  if (shared) {
    dispatch.cases.unshift(
      new SwitchCase(r, 1, new BlockNode(r, [new GotoNode(r, 12)])),
    );
  }
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new ConstExpr(r, 1),
    undefined,
    new BlockNode(r, [dispatch]),
  );
  const list = [
    new LabelNode(r, "label_4"),
    loop,
    new LabelNode([12, 12], "label_c"),
    guard("second"),
    new GotoNode(r, 4),
    new LabelNode([20, 20], "label_14"),
    new ExprStmtNode(r, new CallExpr(r, "work", [])),
    new GotoNode(r, 4),
  ];
  new LoopSynthesizer().recoverDispatchTails(list);
  const first = arm.statements[0] as IfNode;
  assert(
    "only join guards when the second has no other entry " + shared,
    shared
      ? first.condition.toString() === "first()" &&
        arm.statements[1] instanceof GotoNode
      : first.condition.toString() === "(first() || second())" &&
        first.thenBlock.statements[0] instanceof ExprStmtNode &&
        first.thenBlock.statements[1] instanceof ContinueNode,
  );
}

// A scratch register holding the bound in the preheader and the counter
// in the latch does not itself carry the induction value around the loop.
for (const offset of [8, 12]) {
  const fn = new IRFunction("spilled", 0);
  const pre = fn.createBlock(0),
    head = fn.createBlock(4),
    tail = fn.createBlock(8),
    exit = fn.createBlock(24);
  const slot = (n: number) =>
    new MemoryExpression(new IRMemoryRef(reg("sp"), n, undefined, 1, 32));
  pre.addInstruction(assign(0, regExpr("t"), numExpr(17)));
  pre.addSuccessor(head);
  head.addInstruction(cjmp(4, "eq", 24, 8));
  head.addSuccessor(tail);
  head.addSuccessor(exit);
  tail.addInstruction(assign(8, regExpr("t"), slot(8)));
  tail.addInstruction(
    assign(
      12,
      regExpr("t"),
      new BinaryOpExpression("+", regExpr("t"), numExpr(1)),
    ),
  );
  tail.addInstruction(assign(16, slot(offset), regExpr("t")));
  tail.addInstruction(jmp(20, 4));
  tail.addSuccessor(head);
  const [loop] = new LoopRecoveryPass().analyze(fn);
  assert(
    "match only the reloaded counter slot " + offset,
    offset === 8
      ? loop.spilledCounter?.offset === 8 && !loop.iterInst && !loop.initInst
      : !loop.spilledCounter,
  );
}

for (const mode of ["latch", "continue", "outer", "alternative"]) {
  const r: [number, number] = [0, 4];
  const step = new ExprStmtNode(r, new CallExpr(r, "read", []));
  const exit = new BreakNode(r);
  if (mode === "outer") exit.loopLabel = "outer";
  const first = new IfNode(
    r,
    new CallExpr(r, "full", []),
    new BlockNode(r, [new BreakNode(r)]),
  );
  const second = new IfNode(
    r,
    new CallExpr(r, "stop", []),
    new BlockNode(r, [exit]),
  );
  if (mode === "alternative") second.elseBlock = new BlockNode(r, [step]);
  const loop = new LoopNode(r, LoopType.While, undefined, new ConstExpr(r, 1));
  loop.body.statements = [step, first, second];
  if (mode === "continue") {
    loop.body.statements.unshift(
      new IfNode(
        r,
        new VarRefExpr(r, "skip"),
        new BlockNode(r, [new ContinueNode(r)]),
      ),
    );
  }
  const before = loop.toString();
  recoverLoopLatch([loop]);
  assert(
    "post-tested loop preserves short circuit and exit scope: " + mode,
    mode === "latch"
      ? loop.loopType === LoopType.DoWhile &&
        loop.body.statements.length === 1 && loop.body.statements[0] === step &&
        /!full\(\).*&&.*!stop\(\)/.test(loop.condition!.toString())
      : loop.toString() === before,
  );
}
