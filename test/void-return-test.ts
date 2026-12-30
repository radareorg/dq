import { Structurer } from "../src/analysis/Structurer.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import {
  BlockNode,
  CallExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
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
  UnknownValueExpression,
} from "../src/ir/IR.ts";
import { recoverVoidReturn } from "../src/semantics/VoidReturn.ts";

function write(reg: string, address: number) {
  return new IRInstruction(
    address,
    address + 4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister(reg, 32)),
      new ConstantExpression(new IRConstant(1, 32)),
    ),
  );
}

// The null-input path skips the cleanup call and shares its epilogue.
function cleanup() {
  const fn = new IRFunction("cleanup", 0);
  fn.returnRegister = "x0";
  fn.addInstruction(new IRInstruction(4, 8, IROpcode.CJmp), 0);
  fn.addInstruction(write("x0", 8), 8);
  const call = new IRInstruction(12, 16, IROpcode.Call);
  call.callTarget = "dispose";
  fn.addInstruction(call, 8);
  fn.addInstruction(
    new IRInstruction(20, 24, IROpcode.Ret, [], undefined, undefined, "ret"),
    20,
  );
  fn.addEdge(0, 8);
  fn.addEdge(0, 20);
  fn.addEdge(8, 20);
  const arch = new ArchModel().forFunction({
    args: ["x0"],
    ret: fn.returnRegister,
  });
  return { fn, call, arch, loc: "x0" };
}

function check(
  name: string,
  setup: (fixture: ReturnType<typeof cleanup>) => void,
  expectVoid = false,
) {
  const fixture = cleanup();
  setup(fixture);
  const { fn, arch, loc } = fixture;
  recoverVoidReturn(fn, arch, {
    getFunctionType(name) {
      if (name === "dispose") {
        return { ret: "void", args: [{ type: "void *", loc }] };
      }
      if (name === "notify") return { ret: "void" };
      if (name === "guess") {
        return { ret: "void", reflowInferredSignature: true };
      }
      if (name === "value") return { ret: "int" };
      return null;
    },
  });
  if ((fn.returnType?.name === "void") !== expectVoid) throw Error(name);
  console.log("PASS " + name);
}

check(
  "a void call clobbers the result before the shared epilogue",
  () => {},
  true,
);
check(
  "a known signature wins",
  ({ fn }) => fn.returnType = TypeInfo.integer(64),
);
check("missing prototype", ({ call }) => call.callTarget = "untyped");
check("guessed prototype", ({ call }) => call.callTarget = "guess");
check("value-returning callee", ({ call }) => call.callTarget = "value");
check(
  "conditional call",
  ({ call }) =>
    call.conditionalCall = new UnknownValueExpression(
      "call condition",
      call.addr,
    ),
);
check(
  "preserved result register",
  ({ call }) =>
    call.callStorage = { argumentRegisters: [], preservedRegisters: ["x0"] },
);
check(
  "explicit result on the other path",
  ({ fn }) => fn.entryBlock.instructions.unshift(write("w0", 0)),
);
for (const reg of ["w0", "d0", "s0"]) {
  check(
    "result after cleanup in " + reg,
    ({ fn }) => fn.addInstruction(write(reg, 16), 8),
  );
}
check("opaque instruction after cleanup", ({ fn }) => {
  const unknown = write("x1", 16);
  unknown.unlifted = ["unknown"];
  fn.addInstruction(unknown, 8);
});
check("a return without any calls retains identity semantics", ({ fn }) => {
  fn.basicBlocks.get(8)!.instructions.length = 0;
});

function guarded({ fn, call }: ReturnType<typeof cleanup>, bits = 64) {
  const reg = new IRRegister(fn.returnRegister!, bits);
  const load = new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(reg),
      new MemoryExpression(new IRMemoryRef(reg, 0, undefined, 1, bits)),
    ),
  );
  const branch = new IRInstruction(
    4,
    8,
    IROpcode.CJmp,
    [reg],
    undefined,
    undefined,
    "cbz",
  );
  branch.jump = 20;
  branch.fail = 8;
  fn.entryBlock.instructions = [load, branch];
  call.addr = 8;
  call.endAddr = 12;
  fn.basicBlocks.get(8)!.instructions = [call];
  call.callStorage = { argumentRegisters: [reg.name] };
  return branch;
}
check("a guarded pointer load supplies the cleanup argument", guarded, true);
check("a test on another register does not guard the result", (fixture) => {
  guarded(fixture).operands = [new IRRegister("x1", 64)];
});
check("a guarded preload needs a pointer parameter", (fixture) => {
  guarded(fixture);
  fixture.call.callTarget = "notify";
});
check("a guarded preload cannot hide another result", (fixture) => {
  guarded(fixture);
  fixture.fn.entryBlock.instructions.unshift(write("d0", 0));
});
check("a guarded value call can return a result", (fixture) => {
  guarded(fixture);
  fixture.call.callTarget = "value";
});
check("the nonzero edge must reach cleanup", (fixture) => {
  guarded(fixture).mnemonic = "cbnz";
});
check("the branch must lead directly to cleanup", (fixture) => {
  guarded(fixture).endAddr = 6;
});
check("the cleanup cannot return on a separate path", (fixture) => {
  guarded(fixture);
  const { fn } = fixture;
  const body = fn.basicBlocks.get(8)!;
  const join = fn.basicBlocks.get(20)!;
  body.successors.delete(join);
  join.predecessors.delete(body);
  fn.addInstruction(new IRInstruction(12, 16, IROpcode.Ret), 12);
  fn.addEdge(8, 12);
});
check("a narrow load cannot supply a pointer", (fixture) => {
  guarded(fixture, 32);
});
check("the ABI slot must cover the whole pointer", (fixture) => {
  guarded(fixture);
  fixture.call.callStorage = { argumentRegisters: ["w0"] };
});
check("the prototype location must agree with the slot", (fixture) => {
  guarded(fixture);
  fixture.loc = "x1";
});
check("another predecessor can change the cleanup argument", (fixture) => {
  guarded(fixture);
  fixture.fn.addEdge(24, 8);
});
check("an opaque return is not a plain epilogue", (fixture) => {
  guarded(fixture);
  fixture.fn.basicBlocks.get(20)!.instructions[0].unlifted = ["unknown"];
});
check("a return that writes the result is significant", (fixture) => {
  guarded(fixture);
  fixture.fn.basicBlocks.get(20)!.instructions[0].expr = write("w0", 20).expr;
});

function renamed(fixture: ReturnType<typeof cleanup>) {
  fixture.arch = ArchModel.fromRegisterProfile({
    alias_info: [
      { role_str: "SP", reg: "stack" },
      { role_str: "R0", reg: "first" },
      { role_str: "R1", reg: "second" },
      { role_str: "F0", reg: "scalar" },
    ],
    reg_info: ["stack", "first", "arg", "second", "high", "scalar"].map(
      (name, i) => ({
        name,
        size: name === "high" ? 16 : 32,
        offset: [0, 32, 32, 64, 80, 96][i],
        type_str: "gpr",
      }),
    ),
  });
  fixture.fn.returnRegister = "first";
  fixture.loc = "arg";
  guarded(fixture, 32).mnemonic = "beqz";
  fixture.fn.basicBlocks.get(20)!.instructions[0].mnemonic = undefined;
}
check("a 32-bit pointer in renamed result and argument slots", renamed, true);
check("an ABI without a primary result leaves the return alone", (fixture) => {
  renamed(fixture);
  fixture.arch = ArchModel.fromRegisterProfile({
    alias_info: [{ role_str: "SP", reg: "stack" }],
    reg_info: ["stack", "first", "arg"].map((name, i) => ({
      name,
      size: 32,
      offset: i ? 32 : 0,
      type_str: "gpr",
    })),
  });
});
check("a second result may survive the call", (fixture) => {
  fixture.arch.applyCallingConvention(["x0"], "x0", undefined, ["x0", "x1"]);
  fixture.fn.basicBlocks.get(8)!.instructions[0] = write("w1", 8);
  fixture.call.callStorage = {
    argumentRegisters: [],
    preservedRegisters: ["x1"],
  };
});
for (const reg of ["second", "high", "scalar"]) {
  check("keep a live result in " + reg, (fixture) => {
    renamed(fixture);
    fixture.fn.basicBlocks.get(20)!.instructions.unshift(write(reg, 16));
  });
}
check(
  "a second result stays live even with the usual primary name",
  (fixture) => {
    fixture.arch.applyCallingConvention(["x0"], "x0", undefined, ["x0", "x1"]);
    guarded(fixture);
    fixture.fn.basicBlocks.get(20)!.instructions.unshift(write("w1", 16));
  },
);

// Only a jump to the exit itself requires keeping the final statement.
for (const target of [4, 8]) {
  const exit = new ReturnNode([8, 12]);
  const stmts = [
    new LabelNode([4, 4], "again"),
    new GotoNode([4, 8], target),
    exit,
  ];
  new AstFixup().omitFinalVoidReturn(stmts);
  if (stmts.includes(exit) !== (target === 8)) throw Error("wrong goto target");
}
{
  const stmts = [new LabelNode([4, 4], "done"), new ReturnNode([8, 12])];
  new AstFixup().omitFinalVoidReturn(stmts);
  if (stmts.length !== 2) throw Error("left a dangling label");
}

// A final void exit may fall through, but keep a real result or raw return.
for (const type of ["void", "int32_t"]) {
  const fn = new IRFunction(
    "example",
    0,
    new TypeInfo(type, type === "void" ? 0 : 32),
  );
  fn.returnRegister = "x0";
  fn.addInstruction(write("x0", 0), 0);
  fn.addInstruction(
    new IRInstruction(4, 8, IROpcode.Ret, [], undefined, undefined, "ret"),
    0,
  );
  const arch = new ArchModel().forFunction({ args: [], ret: "x0" });
  const ast = new Structurer(undefined, { sourceLanguage: "c" }).structure(
    fn,
    undefined,
    [],
    arch,
  );
  if (ast.body.toString().includes("return") !== (type !== "void")) {
    throw new Error(type + ast.body.toString());
  }
}

for (const mode of ["then", "else", "value", "early", "target"]) {
  const r: [number, number] = [0, 4];
  const exit = new BlockNode(r, [
    new ReturnNode(
      r,
      mode === "value" ? new VarRefExpr(r, "answer") : undefined,
    ),
  ]);
  const work = new BlockNode(r, [
    new ExprStmtNode(r, new CallExpr(r, "flush", [])),
  ]);
  const guard = new IfNode(
    r,
    new VarRefExpr(r, "done"),
    mode === "then" ? exit : work,
    mode === "then" ? work : exit,
  );
  const stmts = mode === "early"
    ? [guard, work]
    : mode === "target"
    ? [new GotoNode(r, 0), guard]
    : [guard];
  new AstFixup().omitFinalVoidReturn(stmts);
  const simplify = mode === "then" || mode === "else";
  if (
    !!guard.elseBlock === simplify ||
    (simplify &&
      (guard.thenBlock !== work ||
        guard.condition.toString().includes("!") !== (mode === "then")))
  ) throw Error("void exit " + mode);
}

for (const mode of ["tail", "after", "jump", "value", "both"]) {
  const r: [number, number] = [0, 4];
  const test = new CallExpr(r, "failed", []);
  const exit = new ReturnNode(
    r,
    mode === "value" ? new VarRefExpr(r, "value") : undefined,
  );
  const inner = new IfNode(r, test, new BlockNode(r, [exit]));
  const work = new ExprStmtNode(r, new CallExpr(r, "finish", []));
  const branch = new BlockNode(r, [inner, work]);
  const outer = new IfNode(
    r,
    new VarRefExpr(r, "enabled"),
    branch,
    mode === "both" ? new BlockNode(r, [new ReturnNode(r)]) : undefined,
  );
  const body = mode === "jump"
    ? [new GotoNode(r, 0), outer]
    : mode === "after"
    ? [outer, work]
    : [outer];
  new AstFixup().omitFinalVoidReturn(body);
  const changed = mode === "tail" || mode === "both";
  if (
    changed
      ? (branch.statements.length !== 1 ||
        inner.thenBlock.statements[0] !== work ||
        inner.condition.toString() !== "(!failed())")
      : (inner.thenBlock.statements[0] !== exit ||
        branch.statements[1] !== work)
  ) throw Error("nested void guard " + mode + outer.toString());
}

for (const mode of ["paired", "unpaired", "jump", "else", "after"]) {
  const r: [number, number] = [4, 8];
  function effect(name: string) {
    const call = new CallExpr(r, name, []);
    call.callKind = "system-effect";
    return new ExprStmtNode(r, call);
  }
  const action = new ExprStmtNode(r, new CallExpr(r, "update", []));
  const region = new BlockNode(r, [effect("enter"), action]);
  if (mode !== "unpaired") region.statements.push(effect("leave"));
  const guard = new IfNode(
    r,
    new CallExpr(r, "ready", []),
    region,
    mode === "else" ? new BlockNode(r, [action]) : undefined,
  );
  const body: (GotoNode | IfNode | ExprStmtNode)[] = [guard];
  if (mode === "jump") body.unshift(new GotoNode(r, 4));
  if (mode === "after") body.push(action);
  new AstFixup().omitFinalVoidReturn(body);
  if (
    mode === "paired"
      ? (body.length !== 4 || body[2] !== action ||
        guard.condition.toString() !== "(!ready())" ||
        !(guard.thenBlock.statements[0] instanceof ReturnNode))
      : guard.thenBlock !== region
  ) throw Error("critical section " + mode);
}

for (const mode of ["terminal", "jump", "else", "following"]) {
  const r: [number, number] = [4, 12];
  const action = new ExprStmtNode(r, new CallExpr(r, "notify", []));
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new CallExpr(r, "more", []),
    undefined,
    new BlockNode(r, [action]),
  );
  const branch = new IfNode(
    r,
    new CallExpr(r, "ready", []),
    new BlockNode(r, [loop]),
    mode === "else" ? new BlockNode(r, [action]) : undefined,
  );
  const body: (GotoNode | IfNode | ExprStmtNode | LoopNode)[] = mode === "jump"
    ? [new GotoNode(r, 4), branch]
    : mode === "following"
    ? [branch, action]
    : [branch];
  new AstFixup().omitFinalVoidReturn(body);
  if (
    mode === "terminal"
      ? body.at(-1) !== loop || branch.condition.toString() !== "(!ready())" ||
        !(branch.thenBlock.statements[0] instanceof ReturnNode)
      : branch.thenBlock.statements[0] !== loop
  ) throw Error(mode);
}

for (
  const mode of ["tail", "jump", "following", "loop", "value", "unreachable"]
) {
  const r: [number, number] = [4, 12];
  const action = new ExprStmtNode(r, new CallExpr(r, "update", []));
  const ret = new ReturnNode(
    r,
    mode === "value" ? new CallExpr(r, "value", []) : undefined,
  );
  ret.flowUnreachable = mode === "unreachable";
  const arm = new BlockNode(r, [action, ret]);
  const guard = new IfNode(r, new CallExpr(r, "ready", []), arm);
  const wrapped = new IfNode(
    r,
    new CallExpr(r, "first", []),
    new BlockNode(r, [guard]),
  );
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    new CallExpr(r, "more", []),
    undefined,
    new BlockNode(r, [guard]),
  );
  const body = mode === "jump"
    ? [new GotoNode(r, 4), wrapped]
    : mode === "following"
    ? [wrapped, action]
    : mode === "loop"
    ? [loop]
    : [wrapped];
  new AstFixup().omitFinalVoidReturn(body);
  if (
    arm.statements.includes(ret) !== (mode !== "tail") ||
    arm.statements[0] !== action
  ) throw Error("terminal return " + mode);
}

for (const mode of ["early", "last", "unknown", "value"]) {
  const r: [number, number] = [32, 36];
  const call = new CallExpr(r, "update", []);
  const ret = new ReturnNode(
    r,
    mode === "value" ? new VarRefExpr(r, "result") : call,
  );
  if (mode === "unknown") ret.markUnknownValue();
  const arm = new BlockNode(r, [ret]);
  const guard = new IfNode(r, new VarRefExpr(r, "run"), arm);
  const body = mode === "early"
    ? [guard, new ExprStmtNode(r, new CallExpr(r, "after", []))]
    : [guard];
  const fixup = new AstFixup();
  fixup.splitVoidTailCalls(body);
  fixup.omitFinalVoidReturn(body);
  const [first, second] = arm.statements;
  if (mode === "value" || mode === "unknown") {
    if (first !== ret || !ret.expr || second) throw Error(mode);
  } else if (
    !(first instanceof ExprStmtNode) || first.expr !== call || ret.expr ||
    (mode === "early" ? second !== ret : !!second)
  ) throw Error("void exit " + mode);
}
