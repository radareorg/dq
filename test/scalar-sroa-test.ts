import { ArchModel } from "../src/arch/ArchUtils.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import {
  AssignmentNode,
  type AstNode,
  BlockNode,
  CastExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";
import { stackScalars } from "../src/passes/ScalarSROA.ts";
import { simplifyIntegerLocals } from "../src/passes/IntegerCleanup.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function check(ok: boolean, reason: string) {
  if (!ok) throw Error(reason);
}

const arch = ArchModel.fromRegisterProfile({
  alias_info: [
    { role_str: "SP", reg: "top" },
    { role_str: "BP", reg: "frame" },
    { role_str: "R0", reg: "out" },
  ],
  reg_info: ["top", "frame", "in", "out"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 64,
    type_str: "gpr",
  })),
});
const reg = (name: string) => new RegisterExpression(new IRRegister(name, 64));
const mem = (offset = 4, width = 32, base = "top") =>
  new MemoryExpression(
    new IRMemoryRef(reg(base).register, offset, undefined, 1, width),
  );
const num = (n: number) => new ConstantExpression(new IRConstant(n, 64));
const assign = (addr: number, dst: IRExpression, src: IRExpression) =>
  new IRInstruction(
    addr,
    addr + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(dst, src),
  );
const word = TypeInfo.integer(32, false);
function example() {
  const fn = new IRFunction("example", 0, word);
  fn.returnRegister = "out";
  fn.addInstruction(
    assign(0, reg("top"), new BinaryOpExpression("-", reg("top"), num(16))),
    0,
  );
  fn.addInstruction(assign(4, mem(), reg("in")), 0);
  fn.addEdge(0, 16);
  fn.addInstruction(assign(16, reg("out"), mem()), 16);
  fn.addInstruction(new IRInstruction(20, 24, IROpcode.Ret, []), 16);
  return fn;
}
const analyze = (fn: IRFunction) => new ReachingDefsPass(arch).analyze(fn);
const slots = (fn: IRFunction) => stackScalars(fn, arch, analyze(fn));
const sample = example();
const snapshots = analyze(sample);
const recovered = stackScalars(sample, arch, snapshots);
const slot = recovered[0];
check(
  recovered.length === 1 && slot.inferred && slot.width === 32 &&
    slot.copy === "invariant",
  "fixed private slot across blocks",
);
const ast = new Structurer(undefined, {
  scalarSlots: recovered,
  sourceLanguage: "c",
}).structure(sample, snapshots, [], arch);
check(
  ast.body.toString().includes("uint32_t " + slot.name),
  ast.body.toString(),
);

const named = example();
named.locals.push({
  name: "counter",
  type: word,
  ref: { base: "top", offset: 4 },
});
check(slots(named)[0]?.name === "counter", "keep recovered name");
named.locals[0].type = TypeInfo.pointer(word);
check(slots(named).length === 0, "pointer is not an integer spill");
const reject = (reason: string, change: (fn: IRFunction) => void) => {
  const fn = example();
  change(fn);
  check(slots(fn).length === 0, reason);
};
reject(
  "stack address escapes",
  (fn) =>
    fn.addInstruction(
      assign(8, reg("out"), new BinaryOpExpression("+", reg("top"), num(4))),
      0,
    ),
);
reject(
  "address of local",
  (fn) =>
    fn.addInstruction(
      assign(8, reg("out"), new UnaryOpExpression("&", mem())),
      0,
    ),
);
reject(
  "dynamic frame",
  (fn) => fn.addInstruction(assign(8, reg("top"), reg("in")), 0),
);
reject(
  "unknown alias",
  (fn) => fn.addInstruction(assign(8, mem(4, 32, "in"), reg("in")), 0),
);
reject("unlifted effect", (fn) => {
  fn.entryBlock.instructions[1].unlifted = ["unknown"];
});
reject(
  "call",
  (fn) => fn.addInstruction(new IRInstruction(8, 12, IROpcode.Call, []), 0),
);
reject(
  "partial store",
  (fn) => fn.addInstruction(assign(8, mem(4, 8), reg("in")), 0),
);
reject(
  "overlapping load",
  (fn) => fn.addInstruction(assign(8, reg("out"), mem(3, 16)), 0),
);
reject("indexed access", (fn) => {
  const indexed = mem();
  indexed.memref.index = reg("in").register;
  fn.addInstruction(assign(8, indexed, reg("in")), 0);
});
reject("uninitialized read", (fn) => {
  fn.entryBlock.instructions.splice(1, 0, assign(2, reg("out"), mem()));
});
reject("frame alias", (fn) => {
  fn.entryBlock.instructions.splice(
    1,
    0,
    assign(2, reg("frame"), new BinaryOpExpression("+", reg("top"), num(16))),
  );
  fn.addInstruction(assign(8, reg("out"), mem(-12, 32, "frame")), 0);
});
reject("varargs", (fn) => {
  fn.attributes = { ...fn.attributes, variadic: true };
});
reject("custom frame", (fn) => {
  fn.observableRegisters = true;
});
reject("VM", (fn) => {
  fn.callsPreserveRegisters = true;
});
reject("argument storage", (fn) => {
  fn.args.push({ name: "arg", ref: { base: "top", offset: 4 }, type: word });
});

const r: [number, number] = [0, 4];
const v = (name: string) => new VarRefExpr(r, name);
const set = (name: string) =>
  new AssignmentNode(r, v(name), new ConstExpr(r, 1));
const loop = (...body: AstNode[]) =>
  new LoopNode(
    r,
    LoopType.While,
    undefined,
    v("a"),
    undefined,
    new BlockNode(r, body),
  );
function clean(
  name: string,
  body: AstNode[],
  copy: typeof slot.copy | null = "invariant",
) {
  const fn = new FunctionNode(
    r,
    "sample",
    {
      name: "sample",
      parameters: [{ name: "a", type: TypeInfo.integer(64) }],
      returnType: word,
    },
    new BlockNode(r, [
      new VariableDeclNode(r, name, word, v("a")),
      ...body,
      new ReturnNode(r, v(name)),
    ]),
  );
  simplifyIntegerLocals(fn, () => false, [{
    ...slot,
    name,
    copy: copy ?? undefined,
  }]);
  return fn.body;
}
const name = slot.name;
const result = clean(name, [loop()]);
const ret = result.statements.at(-1) as ReturnNode;
check(
  ret.expr instanceof CastExpr && ret.expr.toType.size === 32 &&
    !result.toString().includes(name),
  "keep truncation after a loop",
);
check(
  clean(name, [loop(set("a"))]).toString().includes(name),
  "keep snapshot of modified input",
);
check(
  clean(name, [loop(set(name))], "initial").toString().includes(name),
  "keep loop-carried writes",
);
check(
  clean(name, [loop()], null).toString().includes(name),
  "missing reaching definition",
);
check(
  clean("count", [loop()]).toString().includes("count"),
  "preserve user name",
);
const fork = new IfNode(r, v("a"), new BlockNode(r, [set(name)]));
check(
  clean(name, [fork, loop()], "initial").toString().includes("return " + name),
  "keep both definitions at join",
);

// A second path writes a different value. The slot is still a scalar,
// but no single input can replace a load at the join.
const join = example();
join.addEdge(0, 8);
join.addInstruction(assign(8, mem(), num(7)), 8);
join.addEdge(8, 16);
const merged = slots(join);
check(
  merged.length === 1 && !merged[0].copy,
  "conflicting definitions at a real CFG join",
);
check(
  !stackScalars(example(), arch, new Map())[0].copy,
  "missing snapshot prevents copy removal",
);

const collision = example();
collision.locals.push({ name: slot.name, type: word, synthetic: true });
check(
  slots(collision)[0]?.name === slot.name + "_2",
  "avoid synthetic local name collisions",
);
reject("volatile storage", (fn) => {
  fn.locals.push({
    name: "status",
    type: new TypeInfo("volatile uint32_t", 32),
    ref: { base: "top", offset: 4 },
  });
});
reject("untracked operand", (fn) => {
  fn.entryBlock.instructions[1].operands.push(mem(3, 8).memref);
});
reject("untracked flag load", (fn) => {
  fn.entryBlock.instructions[1].flagResult = mem(6, 16);
});
reject("address mask", (fn) => {
  const ref = mem();
  ref.memref.addressMask = 0xffff;
  fn.addInstruction(assign(8, reg("out"), ref), 0);
});
reject("incoming back edge", (fn) => fn.addEdge(16, 0));

for (const width of [8, 16, 32, 64]) {
  const fn = example();
  fn.entryBlock.instructions[1] = assign(4, mem(0, width), reg("in"));
  fn.basicBlocks.get(16)!.instructions[0] = assign(
    16,
    reg("out"),
    mem(0, width),
  );
  check(slots(fn)[0]?.type.size === width, "recover " + width + " bit storage");
}
