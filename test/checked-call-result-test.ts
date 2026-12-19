import { EsilParser } from "../src/r2/esil.ts";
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
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
import { recoverCheckedCallResults } from "../src/semantics/CheckedCallResult.ts";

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
  const a = new IRBasicBlock(4), b = new IRBasicBlock(12);
  ir.basicBlocks.set(4, a);
  ir.basicBlocks.set(12, b);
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
    kind: TypeKind.Function,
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
function pointerArgs({ a, b, ir, arch, invoke, slot }: Sample) {
  invoke.callTarget = "consume";
  invoke.callStorage ??= { argumentRegisters: [slot, "x1"] };
  const r2 = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd: (command) =>
        command === "afcfj consume"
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
