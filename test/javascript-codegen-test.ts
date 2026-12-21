// Focused tests for the VM-neutral JavaScript renderer (`pdqe.lang=js`).
import { TypeInfo } from "../src/ir/IR.ts";

import {
  JavaScriptCodeGenerator,
  javascriptIdentifier,
} from "../src/codegen/JavaScriptCodeGenerator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];
const generator = new JavaScriptCodeGenerator(false);

assert(
  "js is an advertised output language",
  new Config().getOptions("lang")?.includes("js") === true,
);
assert(
  "reserved identifiers are escaped",
  javascriptIdentifier("class") === "class_",
);
assert(
  "punctuated identifiers are sanitized",
  javascriptIdentifier("a-b") === "a_b",
);

const method = new CallExpr(range, "ignored", [new ConstExpr(range, 7)]);
method.callee = new MemberAccessExpr(
  range,
  new VarRefExpr(range, "object"),
  "method",
);
method.receiver = new VarRefExpr(range, "receiver");

const directMethod = new CallExpr(range, "ignored", [
  new ConstExpr(range, 7),
]);
directMethod.callee = new MemberAccessExpr(
  range,
  new VarRefExpr(range, "object"),
  "method",
);
directMethod.receiver = new VarRefExpr(range, "object");

const construct = new CallExpr(range, "ignored", []);
construct.callee = new VarRefExpr(range, "Ctor");
construct.constructorCall = true;

const fn = new FunctionNode(
  range,
  "sym.example_0x1000",
  {
    name: "example",
    returnType: { name: "dynamic" },
    parameters: [{ name: "class", type: { name: "dynamic" } }],
  } as any,
  new BlockNode(range, [
    new VariableDeclNode(
      range,
      "r0",
      { name: "dynamic" } as any,
      new ConstExpr(range, "line\ntext"),
    ),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "r0"),
      new BinaryExpr(
        range,
        BinaryOperator.StrictEq,
        new VarRefExpr(range, "class"),
        new ConstExpr(range, 1),
      ),
    ),
    new AssignmentNode(range, new VarRefExpr(range, "r1"), method),
    new AssignmentNode(range, new VarRefExpr(range, "r2"), construct),
    new ThrowNode(range, new VarRefExpr(range, "r1")),
    new TryNode(
      range,
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new VarRefExpr(range, "r3"),
          new ConstExpr(range, 1),
        ),
      ]),
      "error",
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new VarRefExpr(range, "r3"),
          new VarRefExpr(range, "error"),
        ),
      ]),
    ),
    new ReturnNode(range, new VarRefExpr(range, "r0")),
  ]),
);

const text = generator.generateFunction(fn);
assert(
  "function signatures omit machine types",
  text.startsWith("function example(class_) {"),
);
assert("strings use valid JavaScript escapes", text.includes('"line\\ntext"'));
assert(
  "strict comparisons retain JavaScript semantics",
  text.includes("(class_ === 1)"),
);
assert(
  "receiver calls use Function.prototype.call syntax",
  text.includes("object.method.call(receiver, 7)"),
);
assert(
  "matching member receivers use direct method syntax",
  generator.generateExpression(directMethod) === "object.method(7)",
);
assert("construct calls use new syntax", text.includes("new Ctor()"));
assert("throw statements are emitted", text.includes("throw r1;"));
assert("try/catch statements are emitted", text.includes("catch (error)"));
{
  const loop = new LoopNode(range, LoopType.ForIn);
  loop.iterationVariable = new VarRefExpr(range, "key");
  loop.iterable = new VarRefExpr(range, "object");
  loop.body = new BlockNode(range, []);
  assert(
    "for-in loops use JavaScript iteration syntax",
    generator.generateStatement(loop, 0) === "for (const key in object) {\n}",
  );
}

{
  const assignment = (name: string, value: number) =>
    new AssignmentNode(
      range,
      new VarRefExpr(range, name),
      new ConstExpr(range, value),
    );
  const loop = new LoopNode(
    range,
    LoopType.For,
    assignment("i", 0),
    new BinaryExpr(
      range,
      BinaryOperator.Lt,
      new VarRefExpr(range, "i"),
      new VarRefExpr(range, "limit"),
    ),
    new BlockNode(range, [assignment("i", 1), assignment("limit", 2)]),
    new BlockNode(range, []),
  );
  const generated = generator.generateStatement(loop, 0);
  assert(
    "multi-statement for iterations use a parseable comma sequence",
    generated.includes("; i = 1, limit = 2)") &&
      !generated.includes("// unsupported Block") &&
      (() => {
        try {
          new Function(`let i, limit; ${generated}`);
          return true;
        } catch {
          return false;
        }
      })(),
  );
}

{
  const switchFunction = new FunctionNode(
    range,
    "dispatch",
    {
      name: "dispatch",
      returnType: { name: "dynamic" },
      parameters: [{ name: "tag", type: { name: "dynamic" } }],
    } as any,
    new BlockNode(range, [
      new SwitchNode(range, new VarRefExpr(range, "tag"), [
        new SwitchCase(range, 0, new BlockNode(range, [])),
        new SwitchCase(
          range,
          2,
          new BlockNode(range, [
            new ReturnNode(range, new ConstExpr(range, "shared")),
          ]),
        ),
        new SwitchCase(
          range,
          "default",
          new BlockNode(range, [
            new ReturnNode(range, new ConstExpr(range, "other")),
          ]),
        ),
      ]),
    ]),
  );
  const generated = generator.generateFunction(switchFunction);
  assert(
    "stacked switch labels emit valid JavaScript",
    generated.includes("case 0:\n    case 2:") &&
      generated.includes("default:") &&
      (() => {
        try {
          new Function(generated);
          return true;
        } catch {
          return false;
        }
      })(),
  );
}

{
  const awaitCall = new CallExpr(range, "__await", [
    new VarRefExpr(range, "r0"),
  ]);
  const asyncFunction = new FunctionNode(
    range,
    "load",
    {
      name: "load",
      returnType: { name: "dynamic" },
      parameters: [],
    } as any,
    new BlockNode(range, [new ExprStmtNode(range, awaitCall)]),
  );
  asyncFunction.isAsync = true;
  const generated = generator.generateFunction(asyncFunction);
  assert(
    "await helpers become valid async function syntax",
    generated.includes("async function load()") &&
      generated.includes("await r0;") &&
      (() => {
        try {
          new Function(generated);
          return true;
        } catch {
          return false;
        }
      })(),
  );
}
assert(
  "register declarations are not duplicated",
  (text.match(/\blet r0\b/g) || []).length === 1,
);
assert(
  "generated function parses as JavaScript",
  (() => {
    try {
      new Function(text);
      return true;
    } catch {
      return false;
    }
  })(),
);

{
  const yieldCall = new CallExpr(range, "__yield", [
    new VarRefExpr(range, "r0"),
  ]);
  const generatorFunction = new FunctionNode(
    range,
    "gen",
    {
      name: "gen",
      returnType: { name: "dynamic" },
      parameters: [],
    } as any,
    new BlockNode(range, [new ExprStmtNode(range, yieldCall)]),
  );
  const generated = generator.generateFunction(generatorFunction);
  assert(
    "yield helpers become valid generator syntax",
    generated.includes("function* gen()") && generated.includes("yield r0;") &&
      (() => {
        try {
          new Function(generated);
          return true;
        } catch {
          return false;
        }
      })(),
  );
}

for (const type of ["bool", "dynamic"]) {
  const fn = new FunctionNode(range, "flag", {
    name: "flag",
    returnType: new TypeInfo(type, 8),
    parameters: [],
  }, new BlockNode(range, [new ReturnNode(range, new ConstExpr(range, 1))]));
  assert(
    "canonical bit return for " + type,
    generator.generateFunction(fn).includes(
      type === "bool" ? "return true;" : "return 1;",
    ),
  );
}
