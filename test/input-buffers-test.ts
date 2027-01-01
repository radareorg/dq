import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  LabelNode,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { recoverStandardStreams } from "../src/semantics/StandardStreams.ts";
import {
  nameNativeLocals,
  recoverInputBuffers,
} from "../src/structurer/InputBuffers.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

const arch = ArchModel.fromRegisterProfile({
  reg_info: ["x0", "x8", "x19", "sp"].map((name, i) => ({
    name,
    size: 64,
    offset: i * 8,
    type_str: "gpr",
  })),
  alias_info: [{ role_str: "R0", reg: "x0" }, { role_str: "SP", reg: "sp" }],
});
const r: [number, number] = [4, 8];
const v = (s: string) => new VarRefExpr(r, s);
const c = (n: number) => new ConstExpr(r, n);
const set = (reg: string, value: AstNode) =>
  new AssignmentNode(r, v(reg), value);

function stream(reg: string, bits = 64, join = false) {
  const got = new MemExpr(r, v("reloc.__stdoutp"), TypeInfo.integer(64));
  const read = new MemExpr(r, v(reg), TypeInfo.integer(bits));
  const result = new ReturnNode([8, 12], read);
  const body = [
    set(reg, got),
    new ExprStmtNode(r, new CallExpr(r, "other", [])),
    result,
  ];
  recoverStandardStreams(body, arch, new Map([[4, 4], [8, join ? 8 : 4]]));
  return result.expr?.toString();
}
if (
  stream("x19") !== "stdout" || stream("x8") !== "*x8" ||
  stream("x19", 32) !== "*x19" || stream("x19", 64, true) !== "*x19"
) {
  throw Error(
    "stream addresses must survive intervening calls and stay in one block",
  );
}

for (
  const [name, width] of [["optarg", 64], ["optind", 32], ["opterr", 32], [
    "optopt",
    32,
  ]] as const
) {
  const load = set(
    "x8",
    new MemExpr(r, v("reloc." + name), TypeInfo.integer(64)),
  );
  const read = set("x8", new MemExpr(r, v("x8"), TypeInfo.integer(width)));
  const body = [load, read];
  recoverStandardStreams(body, arch, new Map([[4, 4]]));
  if (body.length !== 1 || read.value.toString() !== name) {
    throw Error("missing getopt variable " + name);
  }
}

{
  const cgen = new CCodeGenerator();
  const deref = (name: string, bits: number) =>
    cgen.generateExpression(
      new MemExpr(
        r,
        new CallExpr(r, name, [], new TypeInfo("int *", 64, true)),
        TypeInfo.integer(bits),
      ),
      0,
    );
  if (
    deref("__error", 32) !== "errno" ||
    deref("__errno_location", 32) !== "errno" ||
    deref("__error", 64) === "errno" || deref("error", 32) === "errno"
  ) {
    throw Error("errno requires an int load from the libc accessor");
  }
}

function buffer(size: number, extra: AstNode[] = []) {
  const fn = new IRFunction("example", 4);
  fn.localVarFacts = [0, 32].map((offset) => ({
    name: offset ? "next" : "line",
    kind: "local",
    confidence: "high",
    source: "afvj",
    storage: { kind: "stack", base: "sp", baseRole: "stack", offset },
  }));
  const addr = () => new UnaryExpr(r, UnaryOperator.AddressOf, v("line"));
  const decl = new VariableDeclNode(r, "line", new TypeInfo("char", 8));
  const read = new ExprStmtNode(
    r,
    new CallExpr(r, "fgets", [addr(), c(size), v("stdin")]),
  );
  const ptr = set("x19", addr());
  const index = set("x0", new CallExpr(r, "strlen", [addr()]));
  const store = new AssignmentNode(
    r,
    new MemExpr(
      r,
      new BinaryExpr(r, BinaryOperator.Add, v("x19"), v("x0")),
      TypeInfo.integer(8),
    ),
    c(0),
  );
  const body = [decl, ptr, read, index, store, ...extra];
  recoverInputBuffers(body, fn, [], arch);
  return {
    array: decl.typeInfo.isArray,
    folded: store.target instanceof ArrayAccessExpr && !body.includes(index),
  };
}
if (
  !buffer(32).folded || buffer(31).array || buffer(33).array ||
  buffer(32, [new ReturnNode(r, v("line"))]).array ||
  buffer(32, [new ReturnNode(r, v("x0"))]).folded ||
  buffer(32, [set("x19", c(3))]).folded
) throw Error("unsafe input buffer recovery");

// With goto inlining disabled, both values can reach the same return.
const first = set("x0", c(2));
const exits = [
  first,
  new GotoNode(r, 12),
  set("x0", c(1)),
  new ReturnNode([12, 16], v("x0")),
];
new PrologueEpilogueFilter(arch).eliminateDeadCode(exits);
if (!exits.includes(first)) {
  throw Error("lost an exit status at a shared return");
}

for (const mode of ["known", "conflict", "inferred", "collision", "named"]) {
  const slot = mode === "named" ? "saved" : "var_8h";
  const decl = new VariableDeclNode(r, slot, TypeInfo.integer(32));
  const ref = v(slot);
  const body = new BlockNode(r, [
    decl,
    ...["first", "second"].map((f) =>
      new ExprStmtNode(
        r,
        new CallExpr(r, f, [new UnaryExpr(r, UnaryOperator.AddressOf, ref)]),
      )
    ),
    new ReturnNode(r, v(mode === "collision" ? "local_count" : slot)),
  ]);
  const fn = new FunctionNode(r, "example", {
    name: "example",
    parameters: [],
    returnType: TypeInfo.integer(32),
  }, body);
  nameNativeLocals(fn, undefined, {
    getFunctionType: (f) => ({
      reflowInferredSignature: mode === "inferred",
      args: [{
        name: mode === "conflict" && f === "second" ? "length" : "count",
        type: "int *",
      }],
    }),
  });
  if (
    decl.name !== (mode === "known" ? "local_count" : slot) ||
    ref.name !== decl.name
  ) throw Error(mode);
}

for (const mode of ["saved", "clobbered", "join", "collision", "cpp"]) {
  const save = set(
    "x19",
    new VarRefExpr(r, "stream", new TypeInfo("FILE *", 64, true)),
  );
  const use = () => new CallExpr(r, "inspect", [v("x19")]);
  const a = use(), b = use(), after = use();
  const body = new BlockNode(r, [
    set("x0", v(mode === "collision" ? "saved_stream" : "argc")),
    save,
    new ExprStmtNode(r, a),
    ...mode === "join" ? [new LabelNode(r, "entry")] : [],
    new ExprStmtNode(r, b),
    set("x19", c(3)),
    new ExprStmtNode(r, after),
  ]);
  const fn = new FunctionNode(r, "test", {
    name: "test",
    parameters: [],
    returnType: TypeInfo.integer(32),
  }, body);
  const call = new IRInstruction(4, 8, IROpcode.Call);
  call.callStorage = {
    argumentRegisters: ["x0"],
    preservedRegisters: mode === "clobbered" ? [] : ["x19"],
  };
  nameNativeLocals(fn, undefined, undefined, {
    arch,
    calls: new Map([[4, call]]),
    cpp: mode === "cpp",
  });
  const expected = mode === "saved" || mode === "cpp" ? "saved_stream" : "x19";
  if (
    a.args[0].toString() !== expected || b.args[0].toString() !== expected ||
    after.args[0].toString() !== "x19"
  ) throw Error("snapshot " + mode);
}

{
  const cgen = new CCodeGenerator();
  const ptr = new TypeInfo("int *", 64, true);
  const accessor = new CallExpr(r, "errno_location", [], ptr);
  if (cgen.generateExpression(accessor, 0) !== "errno_location()") {
    throw Error("local accessor misidentified");
  }
  accessor.functionSummary = {
    address: 4,
    name: "sym.imp.__errno_location",
    attributes: new IRFunction("example", 4).attributes,
    doesNotReturn: false,
    variadic: false,
    forwardTarget: { name: "__errno_location", slot: 64, chain: [4] },
  };
  if (
    cgen.generateExpression(accessor, 0) !== "(&errno)" ||
    cgen.generateExpression(
        new MemExpr(r, accessor, TypeInfo.integer(32)),
        0,
      ) !== "errno"
  ) {
    throw Error("lost imported errno pointer");
  }
  accessor.args.push(v("x0"));
  if (cgen.generateExpression(accessor, 0).includes("&errno")) {
    throw Error("lost call argument");
  }
}

for (
  const mode of ["exact", "padded", "other slot", "overlap", "conflict", "read"]
) {
  const fn = new IRFunction("format", 4);
  fn.localVarFacts = [0, mode === "exact" ? 32 : mode === "overlap" ? 24 : 40]
    .map((offset) => ({
      name: offset ? (mode === "other slot" ? "next" : "canary") : "s",
      kind: "local",
      source: "afvj",
      confidence: "high",
      storage: { kind: "stack", base: "sp", baseRole: "stack", offset },
    }));
  const decl = new VariableDeclNode(r, "s", new TypeInfo("char *", 64, true));
  const addr = () => new UnaryExpr(r, UnaryOperator.AddressOf, v("s"));
  const out = new CallExpr(r, "vsnprintf", [
    addr(),
    c(32),
    v("format"),
    v("args"),
  ]);
  const body: AstNode[] = [decl, new ExprStmtNode(r, out)];
  if (mode === "conflict") {
    body.push(
      new ExprStmtNode(
        r,
        new CallExpr(r, "snprintf", [addr(), c(16), v("format")]),
      ),
    );
  }
  if (mode === "read") body.push(new ReturnNode(r, v("s")));
  recoverInputBuffers(body, fn, [], arch);
  const ok = mode === "exact" || mode === "padded";
  if (
    decl.typeInfo.isArray !== ok ||
    (out.args[0] instanceof VarRefExpr) !== ok ||
    ok && decl.typeInfo.arraySize !== 32
  ) throw Error("format buffer " + mode);
}
