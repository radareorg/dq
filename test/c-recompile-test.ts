import { CRecompilePass } from "../src/analysis/CRecompilePass.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");

// The branch uses the result of CMP before MOV advances the counter.
const fn = new IRFunction("count", 0x1000, TypeInfo.integer(32));
const loop = fn.createBlock(0x1000);
const done = fn.createBlock(0x100c);
const counter = new IRRegister("eax", 32);
const next = new IRRegister("ecx", 32);
const compare = new IRInstruction(0x1000, 0x1004, IROpcode.Cmp, [
  counter,
  new IRConstant(3, 32),
]);
compare.mnemonic = "cmp";
loop.addInstruction(compare);
const advance = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Assign,
  [counter, next],
  new AssignExpression(
    new RegisterExpression(counter),
    new RegisterExpression(next),
  ),
);
advance.mnemonic = "mov";
loop.addInstruction(advance);
const branch = new IRInstruction(0x1008, 0x100c, IROpcode.CJmp, [
  new IRConstant(loop.addr, 64),
]);
Object.assign(branch, {
  mnemonic: "ja",
  condCode: "a",
  jump: loop.addr,
  fail: done.addr,
});
loop.addInstruction(branch);
loop.addSuccessor(loop);
loop.addSuccessor(done);
done.addInstruction(new IRInstruction(done.addr, done.addr + 4, IROpcode.Ret));
const structurer = new Structurer(undefined, { sourceLanguage: "c" });
function render(enabled: boolean) {
  GlobalConfig.set("recompile", enabled);
  return new CCodeGenerator().generateFunction(structurer.structure(fn));
}
const plain = render(false);
const first = render(true);
const second = render(true);
const restored = render(false);
if (
  !first.includes("predicate_") || first !== second || restored !== plain ||
  branch.sourceCondition || compare.sourceStatement
) {
  throw Error(
    `Reusing the same IR changed the captured comparison\n${plain}\n${first}\n${second}\n${restored}`,
  );
}
advance.setsFlags = true;
if (render(true).includes("predicate_")) {
  throw Error("A flag write must invalidate the old comparison");
}
console.log(
  "PASS recompiling C captures the old counter only for the current function render",
);

// No display operands or mnemonics. The slot can be narrower than the pointer.
function pair(bytes = 4, value = "42", pointerBits = 32) {
  const bits = bytes * 8;
  const reg_info = [
    { name: "top", size: pointerBits, offset: 0 },
    { name: "result", size: bits, offset: 64 },
    { name: "other", size: pointerBits, offset: 128 },
    { name: "overlap", size: bits, offset: 8 },
  ].map((reg) => ({ ...reg, type_str: "gpr" }));
  const arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "top" }, {
      role_str: "R0",
      reg: "result",
    }],
    reg_info,
  });
  const parser = new EsilParser(new Map(reg_info.map((r) => [r.name, r.size])));
  const fn = new IRFunction("transfer", 0x2000, TypeInfo.integer(bits));
  const block = fn.createBlock(fn.addr);
  const lift = (esil: string) => {
    const addr = block.endAddr;
    const inst = new IRInstruction(addr, addr + 2, IROpcode.Assign);
    const lifted = parser.liftAll(esil, addr);
    if (!lifted.complete) throw Error(esil);
    inst.exprs = lifted.effects;
    inst.expr = inst.exprs.at(-1);
    block.addInstruction(inst);
    return inst;
  };
  const save = lift(`${value},${bytes},top,-,=[${bytes}],${bytes},top,-=`);
  const take = lift(`top,[${bytes}],${bytes},top,+=,result,=`);
  const [store, reserve] = save.exprs!;
  const [load, release, copy] = take.exprs!;
  if (
    !(store instanceof AssignExpression &&
      store.dst instanceof MemoryExpression &&
      load instanceof AssignExpression &&
      load.src instanceof MemoryExpression &&
      copy instanceof AssignExpression && reserve instanceof AssignExpression &&
      release instanceof AssignExpression)
  ) throw Error("Unexpected ESIL lift");
  return {
    fn,
    block,
    arch,
    save,
    take,
    store,
    reserve,
    load,
    release,
    copy,
    slot: store.dst.memref,
    read: load.src.memref,
  };
}

for (
  const [bytes, input, expected, pointer] of [
    [8, "42", "42", 64],
    [4, "42", "42", 32],
    [2, "65578", "42", 32],
    [8, "18446744073709551615", "-1", 64],
  ] as const
) {
  const { fn, block, arch, save, take } = pair(bytes, input, pointer);
  // The host can report a signed operand and an unsigned ESIL constant.
  save.operands = [new IRConstant(Number(expected), bytes * 8)];
  block.addInstruction(
    new IRInstruction(block.endAddr, block.endAddr + 2, IROpcode.Ret),
  );
  const before = save.exprs, after = take.exprs;
  GlobalConfig.set("recompile", true);
  for (let i = 0; i < 2; i++) {
    const c = new CCodeGenerator().generateFunction(
      structurer.structure(fn, undefined, undefined, arch),
    );
    if (
      !c.includes(`return ${expected};`) || c.includes("esil_value_") ||
      save.exprs !== before || take.exprs !== after ||
      save.expr !== before?.at(-1) || take.expr !== after?.at(-1) ||
      save.sourceStatement !== undefined
    ) throw Error(c);
  }
  console.log(
    `PASS ${bytes}-byte constant transfer and return survive repeated structuring`,
  );
}

function checkPair(
  name: string,
  change: (p: ReturnType<typeof pair>) => void,
  accept = false,
  consumed = new Set<number>(),
) {
  const p = pair();
  change(p);
  const { arch, save, take, fn } = p;
  const currentInsts = [...fn.basicBlocks.values()].flatMap((b) =>
    b.instructions
  );
  const exprMapper = new ExprMapper({
    arch,
    currentInsts,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  const instructions = new InstructionMapper({
    currentInsts,
    exprMapper,
    callArgRecovery: new CallArgRecovery(undefined, arch),
  });
  const before = save.exprs, after = take.exprs;
  const source = save.sourceStatement;
  const pass = new CRecompilePass(arch, new Set());
  pass.apply([...fn.basicBlocks.values()], consumed, exprMapper, instructions);
  const folded = save.sourceStatement === null && !save.expr && !save.exprs &&
    take.expr instanceof AssignExpression &&
    take.expr.src instanceof ConstantExpression &&
    take.expr.src.constant.value === 42;
  if (
    accept ? !folded : save.exprs !== before || take.exprs !== after ||
      save.sourceStatement !== source || take.sourceStatement !== undefined
  ) throw Error(name);
  pass.restore();
  console.log("PASS " + name);
}
checkPair(
  "reserve before store and direct load",
  ({ save, take, slot, copy, load, release }) => {
    save.exprs!.reverse();
    save.expr = save.exprs!.at(-1);
    slot.offset = 0;
    load.dst = copy.dst;
    take.exprs = [load, release];
    take.expr = release;
  },
  true,
);
checkPair("unmatched release", (p) => p.release.src = p.reserve.src);
checkPair("wrong reservation", (p) => p.reserve.src = p.release.src);
checkPair("load overlaps only part of the slot", (p) => p.read.offset = 1);
checkPair("width mismatch", (p) => p.slot.size = 2);
checkPair("different base", (p) => p.read.base = new IRRegister("other", 32));
checkPair("indexed store", (p) => p.slot.index = new IRRegister("other", 32));
checkPair("masked address", (p) => p.read.addressMask = 255);
checkPair("unrelated copy", (p) => p.copy.src = p.reserve.dst);
checkPair(
  "destination overlaps the stack pointer",
  (p) => p.copy.dst = new RegisterExpression(new IRRegister("overlap", 32)),
);
checkPair("extra memory write", (p) => p.save.exprs!.push(p.store));
checkPair("partial lift", (p) => p.take.unlifted = ["?"]);
checkPair("conditional transfer", (p) => p.take.opcode = IROpcode.Cmov);
checkPair("nonadjacent instructions", (p) => p.save.endAddr--);
checkPair("separate blocks", (p) => {
  p.block.instructions.pop();
  p.fn.createBlock(p.take.addr).addInstruction(p.take);
});
checkPair("already consumed store", () => {}, false, new Set([0x2000]));
checkPair("suppressed statement", (p) => p.save.sourceStatement = null);
checkPair(
  "unknown effect",
  (p) => p.take.exprs![1] = new UnknownEffectExpression("unknown"),
);
for (const offset of [-4, -1, 0]) {
  checkPair(`later byte read at offset ${offset}`, ({ block, slot, copy }) => {
    const ref = Object.assign(new IRMemoryRef(), slot, { offset, size: 1 });
    const read = new AssignExpression(copy.dst, new MemoryExpression(ref));
    block.addInstruction(
      new IRInstruction(
        block.endAddr,
        block.endAddr + 2,
        IROpcode.Assign,
        [],
        read,
      ),
    );
  }, offset === 0);
}

{
  const { fn, block, arch, slot, copy } = pair();
  const reread = new AssignExpression(copy.dst, new MemoryExpression(slot));
  block.addInstruction(
    new IRInstruction(
      block.endAddr,
      block.endAddr + 2,
      IROpcode.Assign,
      [],
      reread,
    ),
  );
  block.addInstruction(
    new IRInstruction(block.endAddr, block.endAddr + 2, IROpcode.Ret),
  );
  const c = new CCodeGenerator().generateFunction(
    structurer.structure(fn, undefined, undefined, arch),
  );
  if (
    !c.includes("[-1] = 42;") || !c.includes("top - 4") ||
    !c.includes("top + 4") || !c.includes("return ((uint32_t *)top)[-1];")
  ) throw Error(c);
  console.log(
    "PASS frame cleanup retains the live store and both pointer updates",
  );
}
