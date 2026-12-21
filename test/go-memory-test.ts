import { ArchModel } from "../src/arch/ArchUtils.ts";
import { GoStackMemory } from "../src/semantics/GoMemory.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  SourceValueExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import {
  ReachingDefsPass,
  type Snapshot,
} from "../src/passes/ReachingDefsPass.ts";
import { VarRefExpr } from "../src/ast/HighLevelAST.ts";
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log("PASS " + name);
}
const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "A0", reg: "x0" }, { role_str: "R0", reg: "x0" }, {
    role_str: "SP",
    reg: "sp",
  }],
  reg_info: [
    { name: "x0", size: 64, offset: 0 },
    { name: "x19", size: 64, offset: 64 },
    { name: "x2", size: 64, offset: 128 },
    { name: "x9", size: 64, offset: 192 },
    { name: "sp", size: 64, offset: 256 },
  ],
});
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 64)),
  c = (n: number | bigint) => new ConstantExpression(new IRConstant(n, 64));
const pointer = new BinaryOpExpression(
  "+",
  new BinaryOpExpression("-", reg("sp"), c(32)),
  c(8),
);
const store = new IRInstruction(
  4,
  8,
  IROpcode.Assign,
  [],
  new AssignExpression(
    new MemoryExpression(
      new IRMemoryRef(new IRRegister("x2", 64), 0, undefined, 1, 64),
    ),
    c(0x1122334455667788n),
  ),
);
const call = new IRInstruction(8, 12, IROpcode.Call, []);
const fn = new IRFunction("fixture", 4);
fn.addInstruction(store, 4);
fn.addInstruction(call, 4);
const snapshot: Snapshot = {
  regs: new Map([["sp", new BinaryOpExpression("-", reg("sp"), c(32))], [
    "x2",
    pointer,
  ]]),
  mem: new Map(),
};
const memory = new GoStackMemory(
  fn,
  new Map([[4, snapshot], [8, snapshot]]),
  arch,
);
const location = memory.address(pointer, call)!;
assert(
  "saved frame pointers and live SP use one coordinate system",
  location.offset === -24,
);
const displayAlias = reg("x2");
displayAlias.toString = () => pointer.toString();
assert(
  "a display alias cannot hide the defining stack address",
  memory.address(displayAlias, call)?.offset === -24,
);
snapshot.regs.set("x9", reg("x9"));
assert(
  "a register defined as itself stops the address walk",
  memory.address(reg("x9"), call) === undefined,
);

const low = memory.read(location, call, 4),
  high = memory.read({ ...location, offset: location.offset + 4 }, call, 4);
assert(
  "packed fields retain both halves of a wide stack store",
  low?.value instanceof ConstantExpression &&
    low.value.constant.value === 0x55667788n &&
    high?.value instanceof ConstantExpression &&
    high.value.constant.value === 0x11223344n,
);
for (const offset of [-1, 0, 3, 7, 8]) {
  const block = new IRFunction("overlap", 4);
  const recent = new IRInstruction(
    6,
    8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new MemoryExpression(
        new IRMemoryRef(new IRRegister("x2", 64), offset, undefined, 1, 16),
      ),
      c(42),
    ),
  );
  for (const inst of [store, recent, call]) block.addInstruction(inst, 4);
  const stack = new GoStackMemory(
    block,
    new Map([4, 6, 8].map((addr) => [addr, snapshot])),
    arch,
  );
  assert(
    "wide read after halfword store at " + offset,
    (stack.read(location, call)?.store === store) === (offset === 8),
  );
  assert(
    "disjoint low half at " + offset,
    (stack.read(location, call, 4)?.store === store) === (offset >= 4),
  );
}

assert(
  "partial captures cannot discard a wider store",
  memory.discardCapturedStores(new Set([store]), location, 4).length === 0 &&
    store.expr !== undefined,
);
assert(
  "complete captures discard only their own stores",
  memory.discardCapturedStores(new Set([store]), location, 8).length === 1,
);

const flow = new IRFunction("lifetime", 0x100);
const source = new VarRefExpr([0, 0], "result", TypeInfo.integer(64));
const first = new IRInstruction(
  0x100,
  0x104,
  IROpcode.Call,
  [],
  new AssignExpression(
    reg("x0"),
    new SourceValueExpression(source, ["result"]),
  ),
);
first.sourceResultNames = ["result"];
const save = new IRInstruction(
  0x104,
  0x108,
  IROpcode.Assign,
  [],
  new AssignExpression(reg("x19"), reg("x0")),
);
const spill = new IRInstruction(
  0x108,
  0x10c,
  IROpcode.Assign,
  [],
  new AssignExpression(
    new MemoryExpression(new IRMemoryRef(new IRRegister("sp", 64), 0)),
    reg("x0"),
  ),
);
const next = new IRInstruction(
  0x10c,
  0x110,
  IROpcode.Call,
  [],
  new AssignExpression(
    reg("x0"),
    new SourceValueExpression(source, ["result"]),
  ),
);
next.sourceResultNames = ["result"];
const end = new IRInstruction(0x110, 0x114, IROpcode.Ret, []);
for (const inst of [first, save, spill, next, end]) {
  flow.addInstruction(inst, 0x100);
}
const snapshots = new ReachingDefsPass(arch).analyze(flow),
  after = snapshots.get(end.addr)!;
assert(
  "reusing a source result cannot rewrite older saved ABI values",
  after.regs.get("x19") === null && after.mem.get("sp:0") === null &&
    after.regs.get("x0") instanceof SourceValueExpression,
);
