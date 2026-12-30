import { NO_FUNCTION_ATTRIBUTES } from "../src/analysis/FunctionAttributes.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
import { Logger } from "../src/utils/Logger.ts";
import { walkAst } from "../src/ast/AstTraversal.ts";
import { CallSiteAnalyzer } from "../src/analysis/CallSiteAnalyzer.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  recoverCheckedCallResults,
  recoverCheckedZeroReturns,
} from "../src/semantics/CheckedCallResult.ts";

function sample(slot = "x0", mnemonic = "cbz", bits = 64, result = slot) {
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [slot, "w0", "x1", "stack"].map((name, i) => ({
      name,
      size: name === "w0" ? 32 : bits,
      offset: Math.max(0, i - 1) * bits,
      type_str: "gpr",
    })),
    alias_info: [
      { role_str: "A0", reg: slot },
      { role_str: "A1", reg: "x1" },
      { role_str: "SP", reg: "stack" },
      ...(result ? [{ role_str: "R0", reg: result }] : []),
    ],
  });
  const ir = new IRFunction("test", 4);
  const a = ir.createBlock(4), b = ir.createBlock(12);
  a.addSuccessor(b);
  const producer = new IRInstruction(4, 8, IROpcode.Call);
  a.addInstruction(producer);
  const branch = new IRInstruction(
    8,
    12,
    IROpcode.CJmp,
    [new IRRegister(slot, bits)],
    undefined,
    undefined,
    mnemonic,
  );
  branch.jump = 24;
  branch.fail = 12;
  a.addInstruction(branch);
  const dst = new RegisterExpression(new IRRegister("x1", bits));
  b.addInstruction(
    new IRInstruction(
      12,
      16,
      IROpcode.Assign,
      [],
      new AssignExpression(
        dst,
        new ConstantExpression(new IRConstant(12, bits)),
      ),
    ),
  );
  const invoke = new IRInstruction(16, 20, IROpcode.Call);
  b.addInstruction(invoke);
  const call = new CallExpr([4, 8], "source", []);
  const consumer = new CallExpr([16, 20], "sink", []);
  consumer.argumentStorage = [slot];
  consumer.parameterTypes = [new TypeInfo("char *", bits, true)];
  const test = new BinaryExpr(
    [8, 12],
    BinaryOperator.Eq,
    call,
    new ConstExpr([8, 12], 0),
  );
  const list: AstNode[] = [
    new ExprStmtNode([4, 8], call),
    new IfNode(
      [8, 12],
      test,
      new BlockNode([8, 12], [new GotoNode([8, 12], 24)]),
    ),
    new AssignmentNode(
      [12, 16],
      new VarRefExpr([12, 16], dst.register.name),
      new ConstExpr([12, 16], 12),
    ),
    new ExprStmtNode([16, 20], consumer),
  ];
  const fn = new FunctionNode([4, 24], "test", {
    name: "test",
    parameters: [],
    returnType: TypeInfo.integer(32),
  }, new BlockNode([4, 24], list));

  return {
    slot,
    arch,
    ir,
    a,
    b,
    producer,
    branch,
    dst,
    invoke,
    fn,
    list,
    consumer,
    test,
  };
}

type Sample = ReturnType<typeof sample>;

// The same result can be the first of several arguments before AST construction.
function pointerArgs({ a, b, ir, arch, invoke, slot }: Sample, typed = true) {
  invoke.callTarget = "consume";
  invoke.callStorage ??= { argumentRegisters: [slot, "x1"] };
  const r2 = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd: (command) =>
        typed && command === "afcfj consume"
          ? '[{"return":"void","args":[{"type":"char * const"},{"type":"int"}]}]'
          : "[]",
    }),
  );
  const currentInsts = [...a.instructions, ...b.instructions];
  const localVarMap = new StackSlotNameMap();
  const analyzer = new CallSiteAnalyzer({
    currentInsts,
    localVarMap,
    sourceLanguage: "c",
    instructionBlocks: new Map([[invoke.addr, b.addr]]),
    basicBlocks: ir.basicBlocks,
    callArgRecovery: new CallArgRecovery(r2, arch),
    exprMapper: new ExprMapper({
      arch,
      currentInsts,
      localVarMap,
      getArgRegisters: () => arch.getArgumentRegisters(),
    }),
  });
  return analyzer.recoverCallArgs(invoke).args;
}

function check(f: Sample, expected: boolean, label: string) {
  const { fn, ir, arch, list, test, consumer } = f;
  recoverCheckedCallResults(fn, ir, arch);
  const args = pointerArgs(f);
  if (!expected) {
    if (consumer.args.length || args.length) {
      throw Error("unproven result: " + label);
    }
    return;
  }
  let evaluations = 0;
  walkAst(list, (node) => {
    if (node instanceof CallExpr && node.addrRange[0] === f.producer.addr) {
      evaluations++;
    }
  });
  if (
    !(list[0] instanceof VariableDeclNode) ||
    !(test.left instanceof VarRefExpr) ||
    list[0].name !== test.left.name ||
    !(consumer.args[0] instanceof VarRefExpr) ||
    consumer.args[0].name !== test.left.name ||
    evaluations !== 1
  ) throw Error("checked result must be evaluated once: " + label);
  if (
    !(args[0] instanceof VarRefExpr) || args[0].name !== f.slot ||
    !(args[1] instanceof ConstExpr) || args[1].value !== 12
  ) throw Error("lost checked pointer before the second argument: " + label);
}
{
  const f = sample();
  f.a.instructions.unshift(
    new IRInstruction(
      0,
      4,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("x0", 64)),
        new ConstantExpression(new IRConstant(123, 64)),
      ),
    ),
  );
  const args = pointerArgs(f, false);
  if (
    !(args[0] instanceof VarRefExpr) || args[0].name !== "x0" ||
    args.length !== 2
  ) {
    throw Error(
      "checked result precedes a prepared second slot without a prototype",
    );
  }
  const join = sample();
  join.ir.createBlock(100).addSuccessor(join.b);
  if (pointerArgs(join, false).length) {
    throw Error("a join cannot prove the checked result");
  }
}
check(sample(), true, "ARM64");
check(sample("a0", "beqz"), true, "RISC-V");
check(sample("a0", "beqz", 32), true, "32-bit pointer");
check(sample("out"), true, "renamed profile");
check(sample("x0", "cbz", 64, ""), false, "missing result role");

const override = sample("out", "cbz", 64, "x1");
override.producer.callStorage = {
  argumentRegisters: [],
  returnRegister: "out",
};
check(override, true, "explicit result storage");

const wrong = sample();
wrong.producer.callStorage = { argumentRegisters: [], returnRegister: "x1" };
check(wrong, false, "different result storage");
const edge = sample();
edge.branch.fail = 24;
check(edge, false, "wrong edge");
const join = sample();
new IRBasicBlock(32).addSuccessor(join.b);
check(join, false, "second predecessor");
const narrow = sample();
narrow.branch.operands = [new IRRegister("w0", 32)];
check(narrow, false, "partial pointer test");

const zero = sample("x0", "cbnz");
zero.branch.operands = [new IRRegister("w0", 32)];
zero.consumer.parameterTypes = [TypeInfo.integer(32)];
zero.test.op = BinaryOperator.Ne;
recoverCheckedCallResults(zero.fn, zero.ir, zero.arch);
const arg = zero.consumer.args[0];
if (!(arg instanceof ConstExpr) || arg.value !== 0) {
  throw Error("missing zero on cbnz fallthrough");
}

function reject(label: string, edit: (f: Sample) => void) {
  const f = sample();
  edit(f);
  recoverCheckedCallResults(f.fn, f.ir, f.arch);
  if (f.consumer.args.length) throw Error("unproven call argument: " + label);
}
reject("overlapping write", (f) => f.dst.register = new IRRegister("w0", 32));
reject("unknown prototype", (f) => f.consumer.parameterTypes = undefined);
reject("different argument", (f) => f.consumer.argumentStorage = ["x1"]);
reject(
  "conflicting storage",
  (f) => f.invoke.callStorage = { argumentRegisters: ["x1"] },
);
reject("inverted test", (f) => f.test.op = BinaryOperator.Ne);

// Compare and branch are separate instructions, with the original call
// immediately before the flag producer.
function flagSample(esil = "0,rax,rax,&,==,$z,zf,:=,0,cf,:=,0,of,:=") {
  const f = sample("rax", "je");
  f.producer.endAddr = 6;
  const reg = new IRRegister("rax", 64);
  const flags = new IRInstruction(
    6,
    8,
    IROpcode.Cmp,
    [reg, reg],
    undefined,
    undefined,
    "test",
  );
  const lift = new EsilParser().liftAll(esil);
  flags.flagResult = lift.flagResult;
  flags.exprs = lift.effects;
  f.a.instructions.splice(1, 0, flags);
  f.branch.operands = [new IRConstant(24, 64)];
  return { ...f, flags };
}
check(flagSample(), true, "separate self-test");
const nested = flagSample();
const guard = nested.list[1];
if (!(guard instanceof IfNode)) throw Error("missing guard");
guard.thenBlock.statements = nested.list.splice(2);
nested.test.op = BinaryOperator.Ne;
check(nested, true, "structured fallthrough");
const explicit = flagSample("0,rax,==,$z,zf,:=");
explicit.flags.mnemonic = "cmp";
explicit.flags.operands[1] = new IRConstant(0, 64);
check(explicit, true, "explicit comparison with zero");
check(flagSample("0,1,rax,&,==,$z,zf,:="), false, "masked result");
const changed = flagSample();
changed.flags.exprs?.push(
  new AssignExpression(
    new RegisterExpression(new IRRegister("rax", 64)),
    new ConstantExpression(new IRConstant(1, 64)),
  ),
);
recoverCheckedCallResults(changed.fn, changed.ir, changed.arch);
const [replacement] = pointerArgs(changed);
if (
  changed.consumer.args.length || !(replacement instanceof ConstExpr) ||
  replacement.value !== 1
) {
  throw Error("a write at the comparison replaces the result");
}
const clobber = flagSample();
clobber.flags.endAddr = 7;
const write = new IRInstruction(
  7,
  8,
  IROpcode.Assign,
  [],
  new AssignExpression(
    new RegisterExpression(new IRRegister("zf", 1)),
    new ConstantExpression(new IRConstant(0, 1)),
  ),
);
clobber.a.instructions.splice(2, 0, write);
check(clobber, false, "unrelated flag write");

const profile = {
  alias_info: [
    { role_str: "R0", reg: "rax" },
    { role_str: "A0", reg: "rdi" },
    { role_str: "SP", reg: "rsp" },
    { role_str: "PC", reg: "rip" },
  ],
  reg_info: ["rax", "eax", "rdi", "edi", "rsp", "rip"].map((name, i) => ({
    name,
    size: name.startsWith("e") ? 32 : 64,
    offset: [0, 0, 64, 64, 128, 192][i],
    type_str: "gpr",
  })),
};

function copied() {
  const f = flagSample();
  f.arch = ArchModel.fromRegisterProfile(profile);
  f.invoke.callStorage = { argumentRegisters: ["rdi"] };
  f.consumer.argumentStorage = ["rdi"];
  f.consumer.args = [new VarRefExpr([12, 16], "rax")];
  const src = new RegisterExpression(new IRRegister("rax", 64));
  const dst = new RegisterExpression(new IRRegister("rdi", 64));
  const move = f.b.instructions[0];
  move.expr = new AssignExpression(dst, src);
  f.list.splice(2, 1); // The move has already been folded into the argument.
  return { ...f, src, dst, move };
}

function rejectCopy(
  label: string,
  edit: (f: ReturnType<typeof copied>) => void,
) {
  const f = copied();
  edit(f);
  const arg = f.consumer.args[0];
  recoverCheckedCallResults(f.fn, f.ir, f.arch);
  if (f.consumer.args[0] !== arg || !(f.test.left instanceof CallExpr)) {
    throw Error("unproven copy: " + label);
  }
}
rejectCopy("partial read", (f) => f.src.register = new IRRegister("eax", 32));
rejectCopy(
  "partial argument read",
  (f) => f.consumer.args[0] = new VarRefExpr([12, 16], "edi"),
);
rejectCopy("empty argument list", (f) => f.consumer.argumentStorage = []);
rejectCopy(
  "no incoming slots",
  (f) => f.invoke.callStorage = { argumentRegisters: [] },
);
rejectCopy("partial write", (f) => f.dst.register = new IRRegister("edi", 32));
rejectCopy(
  "different input",
  (f) => f.src.register = new IRRegister("rsp", 64),
);
rejectCopy(
  "different argument",
  (f) => f.consumer.args[0] = new VarRefExpr([12, 16], "rsp"),
);
rejectCopy(
  "known argument",
  (f) => f.consumer.args[0] = new ConstExpr([12, 16], 42),
);
rejectCopy("clobbered argument", (f) => {
  f.move.endAddr = 14;
  f.b.instructions.splice(
    1,
    0,
    new IRInstruction(
      14,
      16,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("edi", 32)),
        new ConstantExpression(new IRConstant(12, 32)),
      ),
    ),
  );
});

const visible = copied();
const saved = new AssignmentNode(
  [12, 16],
  new VarRefExpr([12, 16], "rdi"),
  new VarRefExpr([12, 16], "rax"),
);
visible.list.splice(2, 0, saved);
visible.consumer.args[0] = new VarRefExpr([12, 16], "rdi");
recoverCheckedCallResults(visible.fn, visible.ir, visible.arch);
if (
  !(visible.test.left instanceof VarRefExpr) ||
  !(saved.value instanceof VarRefExpr) ||
  saved.value.name !== visible.test.left.name
) {
  throw Error("a retained copy must read the local result");
}

const copy = copied();
const second = new ConstExpr([12, 16], 42);
copy.consumer.args.push(second);
copy.consumer.parameterTypes?.push(TypeInfo.integer(32));
recoverCheckedCallResults(copy.fn, copy.ir, copy.arch);
if (
  !(copy.test.left instanceof VarRefExpr) ||
  !(copy.consumer.args[0] instanceof VarRefExpr) ||
  copy.test.left.name !== copy.consumer.args[0].name ||
  copy.consumer.args[1] !== second
) throw Error("lost full-width copy or changed a later argument");

// Exercise structuring, argument recovery, type propagation and rendering
// together. The conditional PC write is what creates the guarded region.
Logger.setLevel("error");
const { ir, producer, branch, invoke } = copied();
invoke.callStorage = undefined;
ir.returnType = new TypeInfo("void", 0);
producer.callTarget = "source";
producer.callStorage = { argumentRegisters: [] };
invoke.callTarget = "sink";
branch.jump = 20;
branch.operands = [new IRConstant(20, 64)];
branch.expr = new EsilParser().liftAll("zf,?{,20,rip,=,}").effects.at(-1);
ir.addInstruction(new IRInstruction(20, 21, IROpcode.Ret), 20);
ir.addEdge(4, 20);
ir.addEdge(12, 20);
const prototypes = [
  { name: "source", ret: "char *", args: [] },
  {
    name: "sink",
    ret: "void",
    args: [{ name: "s", type: "char *", loc: "rdi" }],
  },
];
const r2 = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      if (command === "drpj") return JSON.stringify(profile);
      if (command === "tfj") return JSON.stringify(prototypes);
      return JSON.stringify(
        prototypes.filter((p) => command === "afcfj " + p.name),
      );
    },
  }),
);
const { ast, renderer } = decompileFunction(ir, r2, "c");
const code = renderer.generateFunction(ast);
const [declaration, guarded] = ast.body.statements;
if (
  !(declaration instanceof VariableDeclNode) || !(guarded instanceof IfNode) ||
  !(guarded.condition instanceof BinaryExpr) ||
  guarded.condition.op !== BinaryOperator.Ne ||
  !(guarded.condition.left instanceof VarRefExpr) ||
  guarded.condition.left.name !== declaration.name ||
  !code.includes("sink(" + declaration.name + ")") ||
  code.split("source()").length !== 2 || code.includes("rax") ||
  code.includes("rdi")
) {
  throw Error("checked result did not survive the pipeline: " + code);
}

for (
  const mode of [
    "success",
    "typed",
    "clobber",
    "returns",
    "shared",
    "explicit",
    "other-register",
  ]
) {
  const { fn, ir, arch, a, b, test, slot } = sample();
  const call = test.left as CallExpr;
  call.typeInfo = new TypeInfo("void *", 64, true);
  fn.signature.returnTypeSource = mode === "typed" ? "r2" : "default";
  if (mode === "other-register") ir.returnRegister = "x1";
  test.op = BinaryOperator.Ne;
  const address = new RegisterExpression(new IRRegister(slot, 64));
  b.instructions = [];
  b.addInstruction(
    new IRInstruction(
      12,
      16,
      IROpcode.Assign,
      [],
      new AssignExpression(
        mode === "clobber"
          ? address
          : new RegisterExpression(new IRRegister("x1", 64)),
        address,
      ),
    ),
  );
  b.addInstruction(new IRInstruction(16, 20, IROpcode.Ret));
  const bad = ir.createBlock(24);
  a.addSuccessor(bad);
  if (mode === "shared") ir.addEdge(40, 24);
  const exit = new IRInstruction(24, 28, IROpcode.Call);
  exit.callSummary = {
    address: 100,
    name: "stop",
    attributes: NO_FUNCTION_ATTRIBUTES,
    doesNotReturn: mode !== "returns",
    variadic: false,
  };
  bad.addInstruction(exit);
  const ret = new ReturnNode([16, 20], new ConstExpr([0, 0], 0));
  ret.synthetic = mode !== "explicit";
  const store = new AssignmentNode(
    [12, 16],
    new MemExpr([12, 16], new VarRefExpr([12, 16], slot)),
    new ConstExpr([12, 16], 1),
  );
  const tail = new CallExpr([24, 28], "stop", []);
  tail.doesNotReturn = mode !== "returns";
  const guard = new IfNode(
    [8, 20],
    test,
    new BlockNode([12, 20], [store, ret]),
  );
  fn.body.statements = [guard, new ExprStmtNode([24, 28], tail)];
  recoverCheckedCallResults(fn, ir, arch);
  const [first, second, third, last] = fn.body.statements;
  if (mode === "success" || mode === "typed") {
    if (
      !(first instanceof VariableDeclNode && first.initializer === call &&
        second === guard &&
        guard.thenBlock.statements.length === 1 && third === store &&
        store.target instanceof MemExpr &&
        store.target.expr instanceof VarRefExpr &&
        store.target.expr.name === first.name &&
        last instanceof ReturnNode && last.expr instanceof VarRefExpr &&
        last.expr.name === first.name &&
        fn.signature.returnType.name ===
          (mode === "typed" ? "int32_t" : "void *"))
    ) throw Error("failed checked result: " + mode);
  } else if (first !== guard) throw Error("unsafe checked result: " + mode);
}

for (
  const mode of [
    "diamond",
    "clobber",
    "call",
    "bypass",
    "wide",
    "explicit",
    "opposite",
    "synthetic",
    "narrow",
    "declared-narrow",
    "declared-wide",
    "nested-bare",
    "unknown-width",
    "wider-write",
  ]
) {
  const { fn, ir, arch, a, b, slot } = sample(
    "x0",
    mode === "opposite" ? "cbz" : "cbnz",
  );
  const fail = ir.createBlock(24),
    left = ir.createBlock(32),
    right = ir.createBlock(36),
    join = ir.createBlock(40);
  a.addSuccessor(fail);
  if (mode === "declared-narrow") ir.returnType = fn.signature.returnType;
  if (mode === "declared-wide") {
    ir.returnType = fn.signature.returnType = TypeInfo.integer(64);
  }
  const partial = [
    "narrow",
    "declared-wide",
    "nested-bare",
    "unknown-width",
    "wider-write",
  ]
    .includes(mode);
  if (
    partial || mode === "declared-narrow"
  ) {
    a.instructions.at(-1)!.operands = [new IRRegister("w0", 32)];
    if (mode !== "unknown-width") {
      const dst = mode === "wider-write"
        ? new IRRegister("x0", 64)
        : new IRRegister("w0", 32);
      fail.addInstruction(
        new IRInstruction(
          24,
          28,
          IROpcode.Assign,
          [dst],
          new AssignExpression(
            new RegisterExpression(dst),
            new ConstantExpression(new IRConstant(12, 32)),
          ),
          undefined,
          "mov",
        ),
      );
      fail.addInstruction(new IRInstruction(28, 32, IROpcode.Ret));
    }
  }
  b.instructions.pop();
  b.addSuccessor(left);
  b.addSuccessor(right);
  for (const block of [left, right]) {
    const target = mode === "clobber" && block === right ? "w0" : "x1";
    block.addInstruction(
      new IRInstruction(
        block.addr,
        block.addr + 4,
        IROpcode.Assign,
        [],
        new AssignExpression(
          new RegisterExpression(new IRRegister(target, 32)),
          new ConstantExpression(new IRConstant(9, 32)),
        ),
      ),
    );
    block.addSuccessor(join);
  }
  if (mode === "call") {
    right.instructions[0] = new IRInstruction(36, 40, IROpcode.Call);
  }
  if (mode === "bypass") fail.addSuccessor(join);
  if (mode === "wide") fn.signature.returnType = TypeInfo.integer(128);
  join.addInstruction(new IRInstruction(40, 44, IROpcode.Ret));
  const ret = new ReturnNode(
    [40, 44],
    new VarRefExpr([40, 44], mode === "explicit" ? "x1" : slot),
  );
  if (mode === "synthetic") {
    ret.markUnknownValue();
  }
  if (mode === "nested-bare") {
    ret.expr = undefined;
    fn.body.statements = [
      new IfNode(
        [8, 44],
        new VarRefExpr([8, 12], "guard"),
        new BlockNode([40, 44], [ret]),
      ),
    ];
  } else fn.body.statements = [ret];
  recoverCheckedZeroReturns(fn, ir, arch);
  const recovered = ret.expr instanceof ConstExpr && ret.expr.value === 0 &&
    !ret.synthetic;
  if (
    partial &&
    (!(ret.expr instanceof CallExpr) || ret.expr.callKind !== "unknown-value" ||
      !ret.annotation?.includes("w0 == 0, upper bits of x0 unknown"))
  ) throw Error("missing partial return: " + mode);
  if (
    recovered !==
      (mode === "diamond" || mode === "synthetic" || mode === "declared-narrow")
  ) {
    throw Error("zero edge " + mode);
  }
}

// A direct callee can establish the upper half even when its caller only
// tests w0. Two predecessors share one ret. Both must supply a full write.
for (
  const mode of [
    "all",
    "wide",
    "missing",
    "unknown",
    "indirect",
    "mismatch",
    "unlifted",
    "clobber",
    "bad-edge",
    "bound",
  ]
) {
  const { fn, ir, arch, a, b, producer, branch } = sample("x0", "cbnz");
  producer.opType = mode === "indirect" ? "ucall" : "call";
  producer.callTargetAddr = producer.jump = 100;
  const fail = ir.createBlock(24);
  a.addSuccessor(fail);
  branch.operands = [new IRRegister("w0", 32)];
  b.instructions.pop();
  b.addInstruction(new IRInstruction(16, 20, IROpcode.Ret));
  const ret = new ReturnNode([16, 20]);
  ret.markUnknownValue();
  const guard = new BinaryExpr(
    [8, 12],
    BinaryOperator.Eq,
    new CallExpr([4, 8], "source", []),
    new ConstExpr([8, 12], 0),
  );
  fn.body.statements = [
    new IfNode([8, 20], guard, new BlockNode([12, 20], [ret])),
  ];

  if (mode === "bound") {
    const saved = new VarRefExpr([4, 8], "x0");
    fn.body.statements.unshift(new AssignmentNode([4, 8], saved, guard.left));
    guard.left = new VarRefExpr([4, 8], "x0");
  }
  const source = new IRFunction("produce", mode === "mismatch" ? 96 : 100);
  const head = source.createBlock(100),
    left = source.createBlock(104),
    right = source.createBlock(112),
    exit = source.createBlock(116);
  const split = new IRInstruction(100, 104, IROpcode.CJmp);
  split.jump = 112;
  split.fail = 104;
  head.addInstruction(split);
  head.addSuccessor(left);
  if (mode !== "bad-edge") head.addSuccessor(right);
  function write(addr: number, wide = false) {
    const dst = new IRRegister(wide ? "x0" : "w0", wide ? 64 : 32);
    return new IRInstruction(
      addr,
      addr + 4,
      IROpcode.Assign,
      [dst],
      new AssignExpression(
        new RegisterExpression(dst),
        new ConstantExpression(
          new IRConstant(wide ? 0x100000000 : 3, dst.size),
        ),
      ),
      undefined,
      "mov",
    );
  }
  left.addInstruction(write(104));
  const jump = new IRInstruction(108, 112, IROpcode.Jmp);
  jump.jump = 116;
  left.addInstruction(jump);
  left.addSuccessor(exit);
  const alt = mode === "missing"
    ? new IRInstruction(112, 116, IROpcode.Nop)
    : mode === "clobber"
    ? new IRInstruction(112, 116, IROpcode.Call)
    : write(112, mode === "wide" || mode === "bound");
  if (mode === "unlifted") alt.unlifted = ["opaque"];
  right.addInstruction(alt);
  right.addSuccessor(exit);
  exit.addInstruction(
    new IRInstruction(116, 120, IROpcode.Ret, [], undefined, undefined, "ret"),
  );
  recoverCheckedZeroReturns(
    fn,
    ir,
    arch,
    (addr) => addr === 100 && mode !== "unknown" ? source : undefined,
  );
  if (
    mode === "all"
      ? !(ret.expr instanceof ConstExpr && ret.expr.value === 0 &&
        ret.provenance?.includes("callee-zero-extension"))
      : !(ret.expr instanceof CallExpr &&
        ret.expr.callKind === "unknown-value" &&
        ret.annotation?.includes("upper bits"))
  ) {
    throw Error("direct result extension: " + mode);
  }
  if (
    mode !== "all" &&
    !(guard.left instanceof BinaryExpr &&
      guard.left.op === BinaryOperator.And &&
      (mode === "bound"
        ? guard.left.left instanceof VarRefExpr
        : guard.left.left instanceof CallExpr) &&
      guard.left.left.integer?.bits === 64 &&
      guard.left.right instanceof ConstExpr &&
      guard.left.right.value === 0xffffffff)
  ) throw Error("lost tested width: " + mode);
}
