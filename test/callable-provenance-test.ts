import {
  type CallableRecoveryContext,
  recoverCallableRegister,
} from "../src/analysis/CallableRecovery.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const arch = ArchModel.fromRegisterProfile({
  reg_info: [
    ...["x0", "x1", "x2", "x3", "x20"].flatMap((
      name,
      index,
    ) => [{ name, size: 64, offset: index * 64, type_str: "gpr" }, {
      name: `w${name.slice(1)}`,
      size: 32,
      offset: index * 64,
      type_str: "gpr",
    }]),
  ],
});
const reg = (name: string) =>
  new RegisterExpression(new IRRegister(name, arch.registerBitWidth(name)));
const value = (n: number) => new ConstantExpression(new IRConstant(n, 64));
const assign = (addr: number, dst: string, src = reg("x2")) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(reg(dst), src),
  );
const call = new IRInstruction(100, 104, IROpcode.Call, [reg("x1").register]);
function recover(insts: IRInstruction[], name = "x20", loop = false) {
  const block = new IRBasicBlock(insts[0]?.addr ?? call.addr);
  block.instructions = [...insts, call];
  if (loop) block.predecessors.add(block);
  const ctx = {
    arch,
    currentInsts: block.instructions,
    basicBlocks: new Map([[block.addr, block]]),
    instructionBlocks: new Map(
      block.instructions.map((i) => [i.addr, block.addr]),
    ),
    fact: {
      addr: 100,
      target: "x1",
      args: [],
      confidence: "high",
      provenance: [],
    },
    machineArgs: [],
    mapExpr: () => {
      throw new Error("not used");
    },
    mapOperand: () => {
      throw new Error("not used");
    },
  } as CallableRecoveryContext;
  return recoverCallableRegister(ctx, name, block.instructions.indexOf(call));
}
const entry = (expr: unknown, name: string) =>
  expr instanceof RegisterExpression && expr.register.entry === true &&
  expr.register.name === name;
assert(
  "untouched entry code has explicit entry provenance",
  entry(recover([], "x1"), "x1"),
);
assert(
  "context copy freezes the original source before later overwrite",
  entry(
    recover([
      assign(0, "x20"),
      new IRInstruction(
        4,
        8,
        IROpcode.Assign,
        [],
        new AssignExpression(reg("x2"), value(9)),
      ),
    ]),
    "x2",
  ),
);
const multi = assign(0, "x2");
multi.exprs = [
  new AssignExpression(reg("x20"), reg("x2")),
  new AssignExpression(reg("x2"), value(9)),
];
assert(
  "multi-effect source reads precede later writes in the same instruction",
  entry(recover([multi]), "x2"),
);
const reverse = assign(0, "x20");
reverse.exprs = [
  new AssignExpression(reg("x2"), value(9)),
  new AssignExpression(reg("x20"), reg("x2")),
];
const nine = recover([reverse]);
assert(
  "multi-effect source reads observe preceding writes",
  nine instanceof ConstantExpression && nine.constant.value === 9,
);
assert(
  "partial code pointer writes cannot replace its full value",
  recover([assign(0, "w1", reg("w2"))], "x1") === undefined,
);
assert(
  "narrow source copies cannot invent a full pointer",
  recover([assign(0, "x20", reg("w2"))]) === undefined,
);
const conditional = new IRInstruction(
  0,
  4,
  IROpcode.Cmov,
  [],
  new ConditionalEffectExpression(value(1), [
    new AssignExpression(reg("x20"), reg("x2")),
  ], []),
);
assert(
  "conditional context writes remain unresolved",
  recover([conditional]) === undefined,
);
for (
  const opcode of [IROpcode.Call, IROpcode.Jmp, IROpcode.CJmp, IROpcode.Ret]
) {
  assert(
    `entry provenance stops at ${opcode}`,
    recover([new IRInstruction(0, 4, opcode)]) === undefined,
  );
}
assert(
  "unknown effects invalidate callable origins",
  recover([
    new IRInstruction(
      0,
      4,
      IROpcode.Invalid,
      [],
      new UnknownEffectExpression("unknown"),
    ),
  ]) === undefined,
);
const load = new IRInstruction(
  0,
  4,
  IROpcode.Assign,
  [],
  new AssignExpression(
    reg("x20"),
    new MemoryExpression(
      new IRMemoryRef(reg("x2").register, 0, undefined, 1, 64),
    ),
  ),
);
assert(
  "memory reads are not treated as captured-value snapshots",
  recover([load]) === undefined,
);
assert(
  "loop entry does not invent original parameter provenance",
  recover([], "x1", true) === undefined,
);
const frozen = reg("x2");
frozen.register.entry = true;
const oldValue = new IRInstruction(
  0,
  4,
  IROpcode.Assign,
  [],
  new AssignExpression(reg("x2"), value(9)),
);
assert(
  "an already frozen entry read retains its original meaning",
  entry(recover([oldValue, assign(4, "x20", frozen)]), "x2"),
);
const timed = reg("x2");
timed.register.readAt = 0;
assert(
  "a readAt-only value cannot masquerade as entry state",
  recover([assign(4, "x20", timed)]) === undefined,
);
const computed = new IRInstruction(
  0,
  4,
  IROpcode.Assign,
  [],
  new AssignExpression(
    reg("x20"),
    new BinaryOpExpression("+", reg("x2"), value(1)),
  ),
);
const expression = recover([computed]);
assert(
  "pure argument computations freeze their register reads",
  expression instanceof BinaryOpExpression && entry(expression.left, "x2"),
);
