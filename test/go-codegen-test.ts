import { GoCodeGenerator } from "../src/codegen/GoCodeGenerator.ts";
import {
  goIdentifier,
  goScalarType,
  goSourceType,
  goSymbolName,
} from "../src/semantics/GoTypes.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  FunctionNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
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
