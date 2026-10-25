import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  MemoryExpression,
} from "../src/ir/IR.ts";
import { MemoryLiftingPass } from "../src/passes/MemoryLiftingPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { MemExpr } from "../src/ast/HighLevelAST.ts";
import {
  stackSlotFromMemoryRef,
  StackSlotNameMap,
} from "../src/structurer/StackSlot.ts";

const profile = {
  alias_info: [{ role_str: "SP", reg: "sp" }],
  reg_info: ["sp", "r1", "r2", "r3"].map((name, index) => ({
    name,
    size: 32,
    offset: index * 32,
    type_str: "gpr",
  })),
};
const arch = ArchModel.fromRegisterProfile(profile);
const parser = new EsilParser(
  new Map(profile.reg_info.map((r) => [r.name, r.size])),
);
function effect(esil: string): AssignExpression {
  const lifted = parser.liftAll(esil);
  if (!lifted.complete || !(lifted.effects[0] instanceof AssignExpression)) {
    throw Error(`failed to lift ${esil}`);
  }
  return lifted.effects[0];
}
const aligned = effect("r1,sp,0xfffffffc,&,=[4]");
if (!(aligned.dst instanceof MemoryExpression)) throw Error("missing store");
const ref = aligned.dst.memref;
if (
  ref.addressMask !== 0xfffffffcn || ref.base?.name !== "sp" ||
  ref.size !== 4 || ref.sizeUnit !== "bytes" ||
  (0x103n & BigInt(ref.addressMask)) !== 0x100n ||
  stackSlotFromMemoryRef(ref) !== undefined
) throw Error("aligned address was treated as an ordinary stack slot");

ref.hardwareRegister = {
  name: "DEVICE_DATA",
  address: 0x100,
  bits: 32,
  fields: [],
};
const mapped = new ExprMapper({
  arch,
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
}).mapExpr(aligned.dst);
if (
  !(mapped instanceof MemExpr) ||
  mapped.hardwareRegister !== ref.hardwareRegister
) {
  throw Error("masked access lost explicit hardware metadata");
}
ref.hardwareRegister = undefined;

const nested = effect("6,5,r1,&,&,[4],r2,=");
if (
  !(nested.src instanceof MemoryExpression) ||
  nested.src.memref.addressMask !== 4n
) {
  throw Error(
    "nested masks were simplified by numeric order instead of bit inclusion",
  );
}

for (const conditional of [false, true]) {
  const fn = new IRFunction("masked_store", 0x1000);
  const block = fn.createBlock(0x1000);
  const store = conditional
    ? new ConditionalEffectExpression(
      new ConstantExpression(new IRConstant(1, 8)),
      [aligned],
      [],
    )
    : aligned;
  const load = effect("sp,[4],r2,=");
  block.instructions.push(
    new IRInstruction(0x1000, 0x1004, IROpcode.Assign, [], effect("7,sp,=[4]")),
    new IRInstruction(0x1004, 0x1008, IROpcode.Assign, [], store),
    new IRInstruction(0x1008, 0x100c, IROpcode.Assign, [], load),
  );
  const snapshot = new ReachingDefsPass(arch).analyze(fn).get(0x1008);
  if (snapshot?.mem.get("sp:0")) {
    throw Error("masked store left a stale memory fact");
  }
  new MemoryLiftingPass(arch).apply(fn);
  if (!(load.src instanceof MemoryExpression)) {
    throw Error("masked store was forwarded into an unmasked load");
  }
}
console.log(
  "PASS masked addresses preserve alignment, nested masks and memory alias barriers",
);
