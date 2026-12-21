import { typeInfoFromCType } from "../src/types/CTypeParser.ts";
import { RustCodeGenerator } from "../src/codegen/RustCodeGenerator.ts";
import {
  rustIdentifier,
  rustScalarType,
  rustSourceType,
  rustStringLiteral,
} from "../src/semantics/RustTypes.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
const r: [number, number] = [0x1000, 0x1004];
const generator = new RustCodeGenerator();
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
for (
  const [input, output] of [
    ["int32_t", "i32"],
    ["uint64_t", "u64"],
    ["size_t", "usize"],
    ["void", "()"],
    ["const char *", "*const i8"],
    ["void *", "*mut core::ffi::c_void"],
    ["&str", "&str"],
    ["i32[4]", "[i32; 4]"],
  ]
) assert(`Rust type ${input}`, rustSourceType(input) === output);
assert(
  "Rust scalar DWARF widths",
  rustScalarType("i32")?.size === 32 &&
    rustScalarType("usize", 32)?.size === 32 && !rustScalarType("SomeStruct"),
);
assert(
  "Rust identifiers escape keywords and source paths",
  rustIdentifier("match") === "match_" && rustIdentifier("a::b") === "a__b",
);
assert(
  "Rust strings preserve Unicode and use scalar control escapes",
  rustStringLiteral("a\x0b\nλ") === '"a\\u{b}\\nλ"',
);
const cString = typeInfoFromCType("const char *")!;
const getenv = new CallExpr(r, "getenv", [
  new ConstExpr(r, "COLUMNS", cString),
]);
getenv.parameterTypes = [cString];
assert(
  "Rust passes a terminated string pointer to a C parameter",
  generator.generateExpression(getenv) ===
    String.raw`getenv("COLUMNS\u{0}".as_ptr() as *const i8)`,
);
const signature = {
  name: "samples::main",
  returnType: TypeInfo.integer(32),
  parameters: [{ name: "limit", type: TypeInfo.integer(32) }],
} as any;
const fn = new FunctionNode(
  r,
  "samples::helper",
  signature,
  new BlockNode(r, [
    new ReturnNode(
      r,
      new CallExpr(r, "sym.samples::step", [new VarRefExpr(r, "limit")]),
    ),
  ]),
);
const code = generator.generateFunction(fn);
assert(
  "Rust function declarations and local calls agree",
  code.includes("fn helper(limit: i32) -> i32") &&
    code.includes("return step(limit);"),
);
const ternary = generator.generateExpression(
  new ConditionalExpr(
    r,
    new VarRefExpr(r, "n"),
    new ConstExpr(r, 1),
    new ConstExpr(r, 2),
  ),
);
assert(
  "Rust uses if expressions and boolean conditions",
  ternary.includes("if (n != 0)") && !ternary.includes("?"),
);
const loop = new LoopNode(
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
const rendered = generator.generateStatement(loop, 0);
assert(
  "continue executes a lowered for-loop increment",
  rendered.includes("break 'iteration;") &&
    rendered.indexOf("break 'iteration;") < rendered.indexOf("i = (i + 1);"),
);
const switchNode = new SwitchNode(r, new VarRefExpr(r, "n"), [
  new SwitchCase(
    r,
    0,
    new BlockNode(r, [
      new IfNode(
        r,
        new VarRefExpr(r, "stop"),
        new BlockNode(r, [new BreakNode(r)]),
      ),
    ]),
  ),
  new SwitchCase(
    r,
    1,
    new BlockNode(r, [
      new ExprStmtNode(r, new CallExpr(r, "work", [])),
      new BreakNode(r),
    ]),
  ),
]);
const match = generator.generateStatement(switchNode, 0);
assert(
  "switch breaks exit the match and C fallthrough survives",
  match.includes("break 'switch_exit;") &&
    (match.match(/work\(\)/g) ?? []).length === 2 && match.includes("_ => {}"),
);

import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
const word = TypeInfo.integer(32, false);
const addWord = new BinaryExpr(
  r,
  BinaryOperator.Add,
  new VarRefExpr(r, "word", word),
  new ConstExpr(r, 5),
  word,
);
addWord.integer = integerSemantics(32);
const rebuild = new RustCodeGenerator(true, true);
assert(
  "checked builds preserve wrapping at an integer operation",
  rebuild.generateExpression(addWord) === "word.wrapping_add(5)" &&
    generator.generateExpression(addWord) === "(word + 5)",
);
addWord.floating = true;
assert(
  "float arithmetic never uses integer methods",
  !rebuild.generateExpression(addWord).includes("wrapping_"),
);
