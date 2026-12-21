import { GoCodeGenerator } from "../src/codegen/GoCodeGenerator.ts";
import {
  goIdentifier,
  goScalarType,
  goSourceType,
  goSymbolName,
} from "../src/semantics/GoTypes.ts";
import {
  AbiProjectionExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  FunctionNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  TupleExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { finishGoValues } from "../src/semantics/GoRecovery.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { createRenderer } from "../src/codegen/Renderers.ts";
const r: [number, number] = [1, 2];
const gen = new GoCodeGenerator();
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
for (
  const [input, expected] of [
    ["uint64_t", "uint64"],
    ["void", ""],
    ["const char *", "*int8"],
    ["int32_t[4]", "[4]int32"],
    ["[]int", "[]int"],
    ["*string", "*string"],
  ]
) assert(`Go type ${input}`, goSourceType(input) === expected);
assert(
  "Go identifiers escape keywords and retain Unicode",
  goIdentifier("range") === "range_" && goIdentifier("λ") === "λ",
);
assert(
  "Go symbols preserve compiler instantiations",
  goSymbolName("sym._main.id[go.shape.int]") === "main.id[go.shape.int]",
);
assert(
  "Go renderer is selectable",
  createRenderer("go", {} as any) instanceof GoCodeGenerator,
);
for (const kind of ["slice", "string"] as const) {
  const expr = new AbiProjectionExpr(
    r,
    new VarRefExpr(r, "data"),
    0,
    kind,
    undefined,
    kind,
  );
  const cast = new CastExpr(r, new TypeInfo("*byte", 0), expr);
  const projection = kind === "slice" ? "SliceData" : "StringData";
  assert(
    `Go ${kind} pointers stay live across pointer casts`,
    gen.generateExpression(cast) ===
      `(*byte)(unsafe.Pointer(unsafe.${projection}(data)))`,
  );
  assert(
    `Go ${kind} address words retain their numeric representation`,
    gen.generateExpression(expr).startsWith("uint64(uintptr("),
  );
}
const fn = new FunctionNode(
  r,
  "main.sample",
  {
    name: "main.sample",
    returnType: TypeInfo.integer(64),
    parameters: [{ name: "n", type: TypeInfo.integer(64) }],
  } as any,
  new BlockNode(r, [
    new ReturnNode(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Sub,
        new ConstExpr(r, 0, TypeInfo.integer(32)),
        new VarRefExpr(r, "n", TypeInfo.integer(64)),
      ),
    ),
  ]),
);
const code = gen.generateFunction(fn);
const bounds = new BinaryExpr(
  r,
  BinaryOperator.Le,
  new VarRefExpr(r, "n", TypeInfo.integer(64)),
  new ConstExpr(r, 7),
);
bounds.integer = integerSemantics(64, false);
assert(
  "unsigned range checks send negative signed inputs to the default",
  gen.generateExpression(bounds) === "(uint64(n) <= 7)",
);
bounds.integer = integerSemantics(32, true);
assert(
  "a signed low word comparison truncates a wide input",
  gen.generateExpression(bounds) === "(int32(n) <= 7)",
);
assert(
  "Go negation preserves a 64-bit input",
  code.includes("func sample(n int64) int64") && !code.includes("int32(n)"),
);
const conditional = gen.generateExpression(
  new ConditionalExpr(
    r,
    new VarRefExpr(r, "n"),
    new ConstExpr(r, 1),
    new ConstExpr(r, 2),
  ),
);
assert(
  "Go conditionals use a typed closure with a boolean condition",
  conditional.includes("func() int64") && conditional.includes("n != 0") &&
    !conditional.includes("?"),
);
const counted = new LoopNode(
  r,
  LoopType.For,
  undefined,
  new BinaryExpr(
    r,
    BinaryOperator.Lt,
    new VarRefExpr(r, "i"),
    new ConstExpr(r, 3),
  ),
  new AssignmentNode(
    r,
    new VarRefExpr(r, "i"),
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, "i"),
      new ConstExpr(r, 1),
    ),
  ),
  new BlockNode(r, [new ContinueNode(r)]),
);
assert(
  "Go for preserves continue through the native post clause",
  gen.generateStatement(counted, 0).includes("for ; (i < 3); i = (i + 1)"),
);
const switched = new SwitchNode(r, new VarRefExpr(r, "n"), [
  new SwitchCase(r, 0, new BlockNode(r)),
  new SwitchCase(r, 1, new BlockNode(r, [new BreakNode(r)])),
]);
assert(
  "Go switches spell implicit source fallthrough explicitly",
  gen.generateStatement(switched, 0).includes("fallthrough"),
);

assert(
  "Go int follows target width rather than C int",
  goScalarType("int", 64)?.size === 64 &&
    goScalarType("int", 32)?.size === 32 && goScalarType("rune")?.size === 32,
);

const declarations = gen.generateFunction(
  new FunctionNode(
    r,
    "main.locals",
    {
      parameters: [],
      returnType: TypeInfo.integer(64),
    } as any,
    new BlockNode(r, [
      new VariableDeclNode(r, "unused", TypeInfo.integer(64) as any),
      new VariableDeclNode(
        r,
        "value",
        TypeInfo.integer(64) as any,
        new ConstExpr(r, 7),
      ),
      new VariableDeclNode(r, "written", TypeInfo.integer(64) as any),
      new AssignmentNode(r, new VarRefExpr(r, "written"), new ConstExpr(r, 1)),
      new ReturnNode(r, new VarRefExpr(r, "value")),
    ]),
  ),
);
assert(
  "Go locals omit unused storage, declaration comments and unnecessary blank reads",
  !declarations.includes("unused") && !declarations.includes("// value") &&
    !declarations.includes("_ = value") &&
    declarations.includes("_ = written") &&
    declarations.includes("value = 7"),
);

// Returning a single call result plus nil can use a direct Go return even
// after declaration merging. A later tuple component must preserve evaluation order.
for (const first of [true, false]) {
  const type = new TypeInfo("[]byte", 192), error = new TypeInfo("error", 128);
  const result = new VarRefExpr(r, "result", type);
  const call = new CallExpr(r, "appendBytes", [], type);
  const decl = new VariableDeclNode(r, "result", type as any, call);
  const tuple = new TupleExpr(
    r,
    first
      ? [result, new ConstExpr(r, 0, error)]
      : [new CallExpr(r, "other", [], error), result],
  );
  const ret = new ReturnNode(r, tuple);
  const fn = new FunctionNode(r, "main.forward", {
    parameters: [],
    returnType: type,
    returnTypes: first ? [type, error] : [error, type],
  } as any, new BlockNode(r, [decl, ret]));
  const ir = new IRFunction("main.forward", 1);
  ir.locals.push({ name: "result", type, sourceValue: true });
  finishGoValues(fn, ir);
  assert(
    "Go forwarding preserves tuple evaluation order " + first,
    first
      ? tuple.values[0] === call && !decl.initializer
      : tuple.values[1] === result && decl.initializer === call,
  );
}

{
  const args = [new VarRefExpr([0, 4], "a"), new VarRefExpr([0, 4], "n")];
  const call = new CallExpr([0, 4], "__go_reslice", args);
  const gen = new GoCodeGenerator();
  if (gen.generateExpression(call) === "a[:n]") {
    throw Error("ordinary call mistaken for slice");
  }
  call.callKind = "go-reslice";
  if (gen.generateExpression(call) !== "a[:n]") {
    throw Error("typed prefix slice");
  }
}
