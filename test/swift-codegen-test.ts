// test/swift-codegen-test.ts
// Focused tests for the Swift rendering backend.

import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { floatComparison } from "../src/analysis/ConditionRecovery.ts";
import { invertCondition } from "../src/ast/Condition.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const g = new SwiftCodeGenerator();
const r: [number, number] = [0, 0];

{
  const counter =
    "obj.___profc__Users_x_App.swift:_s13PasswordCheck05checkA0ySbSSF";
  const rendered = g.generateExpression(new VarRefExpr(r, counter));
  assert(
    "object counters render as compact valid identifiers when retained",
    /^profc_[A-Za-z0-9_]+$/.test(rendered) && rendered.length < 40,
  );
  assert(
    "raw symbol rendering remains available",
    new SwiftCodeGenerator(false).generateExpression(
      new VarRefExpr(r, counter),
    ) === counter,
  );
}

for (const bits of [32, 64] as const) {
  const word = TypeInfo.integer(bits, false);
  const fp = TypeInfo.float(bits);
  const base = new VarRefExpr(r, "record", TypeInfo.pointer(word));
  const field = new ArrayAccessExpr(r, base, new ConstExpr(r, 2), word);
  const other = new MemExpr(r, base, word);
  const name = bits === 64 ? "Double" : "Float";
  const first = `${name}(bitPattern: record[2])`;
  const second = `${name}(bitPattern: (record).pointee)`;
  const comparison = floatComparison(r, "eq", field, other, bits)!;
  assert(
    `preserve ${name} reads through a raw pointer on both branch outcomes`,
    g.generateExpression(comparison) === `(${first} == ${second})` &&
      g.generateExpression(invertCondition(comparison)!) ===
        `(${first} != ${second})`,
  );
  assert(
    `preserve ${name} reads in register initializers and assignments`,
    g.generateStatement(new VariableDeclNode(r, "x", fp as any, field), 0) ===
        `var x: ${name} = ${first}` &&
      g.generateStatement(
          new AssignmentNode(r, new VarRefExpr(r, "x", fp), other),
          0,
        ) ===
        `x = ${second}`,
  );
  const raw = new BinaryExpr(r, BinaryOperator.Eq, field, other);
  const mismatch = floatComparison(
    r,
    "eq",
    field,
    other,
    bits === 64 ? 32 : 64,
  )!;
  assert(
    `leave integer and mismatched ${bits}-bit loads alone`,
    g.generateExpression(raw) === "(record[2] == (record).pointee)" &&
      g.generateExpression(mismatch) === g.generateExpression(raw),
  );
  const native = new MemExpr(
    r,
    new VarRefExpr(r, "values", TypeInfo.pointer(fp)),
    fp,
  );
  assert(
    `a ${name} pointer already holds floating values`,
    g.generateExpression(floatComparison(r, "eq", field, native, bits)!) ===
      `(${first} == (values).pointee)`,
  );
}

// Swift reuses Objective-C runtime-call decoding but emits Swift call syntax.
{
  const objc = g.generateExpression(
    new CallExpr(r, "sym.imp.objc_msgSend", [
      new VarRefExpr(r, "dictionary"),
      new ConstExpr(r, "setObject:forKey:"),
      new VarRefExpr(r, "value"),
      new VarRefExpr(r, "key"),
    ]),
  );
  assert(
    "objc message dispatch renders as a Swift method call",
    objc === "dictionary.setObject(value, forKey: key)",
  );

  const classMessage = g.generateExpression(
    new CallExpr(r, "objc_msgSend", [
      new MemExpr(r, new VarRefExpr(r, "reloc._OBJC_CLASS_$_Widget")),
      new ConstExpr(r, "shared"),
    ]),
  );
  assert(
    "objc class receivers are shared with Swift rendering",
    classMessage === "Widget.shared()",
  );

  const cfString = new ConstExpr(r, "voltage");
  cfString.literalKind = "cfstring";
  assert(
    "CFString literals reuse ordinary Swift string spelling",
    g.generateExpression(cfString) === '"voltage"',
  );
}

// Swift literals use scalar escapes rather than JSON's unsupported forms.
{
  const controls = "\0\b\f\n\r\t";
  const spelling = '"\\u{0}\\u{8}\\u{c}\\n\\r\\t"';
  assert(
    "control characters use valid Swift scalar escapes",
    g.generateExpression(new ConstExpr(r, controls)) === spelling,
  );
  const decoded = new ConstExpr(r, 0);
  (decoded as any).asciiComment = controls;
  assert(
    "decoded inline Strings share Swift escaping",
    g.generateExpression(decoded) === spelling,
  );
  assert(
    "literal backslash-u text is not rewritten as a scalar escape",
    g.generateExpression(new ConstExpr(r, String.raw`\u0000`)) ===
      String.raw`"\\u0000"`,
  );
  assert(
    "literal interpolation marker remains literal",
    g.generateExpression(new ConstExpr(r, String.raw`\(danger())`)) ===
      String.raw`"\\(danger())"`,
  );
  assert(
    "Unicode scalars remain readable in Swift literals",
    g.generateExpression(new ConstExpr(r, "東京🌙")) === '"東京🌙"',
  );
}

// Signature and types
const sig = {
  name: "main",
  returnType: { name: "int" },
  parameters: [
    { name: "argc", type: { name: "int" } },
    { name: "argv", type: { name: "char **" } },
  ],
} as any;
const fn = new FunctionNode(
  r,
  "main",
  sig,
  new BlockNode(r, [
    new ReturnNode(r, new ConstExpr(r, 0 as any)),
  ]),
);
const rendered = g.generateFunction(fn);
assert(
  "signature maps C types to Swift",
  rendered.includes("func main(_ argc: Int32") &&
    rendered.includes("-> Int32") &&
    rendered.includes("UnsafeMutablePointer<UnsafeMutablePointer<CChar>>"),
);
assert("return renders", rendered.includes("return 0"));

const constPointerFn = new FunctionNode(
  r,
  "borrowedCString",
  {
    name: "borrowedCString",
    returnType: { name: "const char *" },
    parameters: [{ name: "text", type: { name: "const char *" } }],
  } as any,
  new BlockNode(r, [new ReturnNode(r, new VarRefExpr(r, "text"))]),
);
const constPointerText = g.generateFunction(constPointerFn);
assert(
  "const C pointers render as Swift UnsafePointer",
  constPointerText.includes("UnsafePointer<CChar>") &&
    !constPointerText.includes("UnsafeMutablePointer<CChar>"),
);

const cfTypeFn = new FunctionNode(
  r,
  "usesCoreFoundation",
  {
    name: "usesCoreFoundation",
    returnType: { name: "CFStringRef" },
    parameters: [
      { name: "text", type: { name: "CFStringRef" } },
      { name: "items", type: { name: "CFArrayRef" } },
    ],
  } as any,
  new BlockNode(r, [new ReturnNode(r, new VarRefExpr(r, "text"))]),
);
const cfTypeText = g.generateFunction(cfTypeFn);
assert(
  "CoreFoundation reference typedefs use their Swift API names",
  cfTypeText.includes("text: CFString") &&
    cfTypeText.includes("items: CFArray") &&
    cfTypeText.includes("-> CFString"),
);

// For loop becomes init + while with the iter at the body end
const loop = new LoopNode(
  r,
  LoopType.For,
  new AssignmentNode(r, new VarRefExpr(r, "i"), new ConstExpr(r, 0 as any)),
  new BinaryExpr(
    r,
    BinaryOperator.Lt,
    new VarRefExpr(r, "i"),
    new ConstExpr(r, 3 as any),
  ),
  new AssignmentNode(
    r,
    new VarRefExpr(r, "i"),
    new BinaryExpr(
      r,
      BinaryOperator.Add,
      new VarRefExpr(r, "i"),
      new ConstExpr(r, 1 as any),
    ),
  ),
  new BlockNode(r, [
    new ExprStmtNode(
      r,
      new CallExpr(r, "puts", [new ConstExpr(r, "tick" as any)]),
    ),
  ]),
);
const loopText = g.generateStatement(loop, 0);
assert(
  "for renders as init + while with trailing iter",
  loopText.includes("while (i < 3) {") &&
    loopText.indexOf("puts") < loopText.indexOf("i = (i + 1)"),
);

// do/while becomes repeat/while
const doWhile = new LoopNode(
  r,
  LoopType.DoWhile,
  undefined,
  new BinaryExpr(
    r,
    BinaryOperator.Ne,
    new VarRefExpr(r, "n"),
    new ConstExpr(r, 0 as any),
  ),
  undefined,
  new BlockNode(r, [
    new ExprStmtNode(r, new CallExpr(r, "step", [])),
  ]),
);
assert(
  "do/while renders as repeat/while",
  g.generateStatement(doWhile, 0).startsWith("repeat {"),
);

// Switch: trailing breaks disappear, missing breaks become fallthrough,
// a default is synthesized, printable values are annotated.
const sw = new SwitchNode(r, new VarRefExpr(r, "c"), [
  new SwitchCase(
    r,
    97,
    new BlockNode(r, [
      new ExprStmtNode(r, new CallExpr(r, "one", [])),
      new BreakNode(r),
    ]),
  ),
  new SwitchCase(
    r,
    98,
    new BlockNode(r, [
      new ExprStmtNode(r, new CallExpr(r, "two", [])),
    ]),
  ),
]);
const swText = g.generateStatement(sw, 0);
assert(
  "trailing break is implicit in Swift cases",
  swText.includes("case 97") && !swText.includes("break\nfallthrough") &&
    !/one\(\)\n\s*break/.test(swText),
);
assert(
  "missing break renders as explicit fallthrough",
  /two\(\)\n\s*fallthrough/.test(swText),
);
assert("missing default is synthesized", swText.includes("default:"));
assert(
  "printable case values are annotated",
  swText.includes("case 97 /* 'a' */"),
);

// Scalar conditions wrap into Bool comparisons
const scalarIf = g.generateStatement(
  {
    kind: 11, // AstKind.If
    addrRange: r,
    condition: new VarRefExpr(r, "n"),
    thenBlock: new BlockNode(r, [new BreakNode(r)]),
  } as any,
  0,
);
assert(
  "scalar condition becomes a Bool comparison",
  scalarIf.includes("if (n != 0) {"),
);

// A boolean-typed local (e.g. from a comparison) renders as Swift `Bool`.
{
  const decl = g.generateStatement(
    {
      kind: AstKind.VariableDecl,
      addrRange: r,
      name: "ok",
      typeInfo: { name: "bool" },
      initializer: new BinaryExpr(
        r,
        BinaryOperator.Eq,
        new VarRefExpr(r, "a"),
        new VarRefExpr(r, "b"),
      ),
    } as any,
    0,
  );
  assert("boolean local renders as Bool", decl.includes("var ok: Bool"));
}

// An indirect call through a register renders as a call through the pointer.
{
  const indirect = g.generateStatement(
    new ExprStmtNode(r, new CallExpr(r, "x8", [new ConstExpr(r, 0)])),
    0,
  );
  assert(
    "register call target renders as (*reg)(...)",
    indirect.includes("(*x8)(0)"),
  );
  const named = g.generateStatement(
    new ExprStmtNode(r, new CallExpr(r, "puts", [])),
    0,
  );
  assert("named call is not dereferenced", named.includes("puts()"));
}

{
  const signed = new TypeInfo("Int", 64);
  signed.signed = true;
  const bound = new BinaryExpr(
    r,
    BinaryOperator.Lt,
    new VarRefExpr(r, "n", signed),
    new ConstExpr(r, 10),
  );
  bound.integer = { bits: 64, signed: false, overflow: "wrap" };
  assert(
    "negative Int values fail unsigned upper bounds",
    g.generateExpression(bound) === "(n >= 0 && n < 10)",
  );
  bound.integer = { ...bound.integer, signed: true };
  assert(
    "signed comparisons retain negative inputs",
    g.generateExpression(bound) === "(n < 10)",
  );
}
