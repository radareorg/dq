// Focused tests for shared Objective-C message decoding and rendering.

import { ObjectiveCCodeGenerator } from "../src/codegen/ObjectiveCCodeGenerator.ts";
import {
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  MemExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const r: [number, number] = [0, 0];
const g = new ObjectiveCCodeGenerator();

assert(
  "objc is an advertised output language",
  new Config().getOptions("lang")?.includes("objc") === true,
);

function render(call: CallExpr): string {
  return g.generateStatement(new ExprStmtNode(r, call), 0);
}

const message = new CallExpr(r, "sym.imp.objc_msgSend", [
  new VarRefExpr(r, "dictionary"),
  new ConstExpr(r, "setObject:forKey:"),
  new VarRefExpr(r, "value"),
  new VarRefExpr(r, "key"),
  // A stale reaching definition must not become a spurious variadic arg.
  new VarRefExpr(r, "stale_x4"),
]);
assert(
  "msgSend renders selector labels and fixed arguments",
  render(message) === "[dictionary setObject:value forKey:key];",
);

assert(
  "selector-specialized Apple stub renders as the same message",
  render(
    new CallExpr(r, "sym._objc_msgSend_combine:with:", [
      new VarRefExpr(r, "target"),
      new VarRefExpr(r, "left"),
      new VarRefExpr(r, "right"),
    ]),
  ) === "[target combine:left with:right];",
);

assert(
  "dollar-form Apple stub is recognized",
  render(
    new CallExpr(r, "_objc_msgSend$take:", [
      new VarRefExpr(r, "target"),
      new VarRefExpr(r, "value"),
    ]),
  ) === "[target take:value];",
);

assert(
  "no-argument message renders bracket syntax",
  render(
    new CallExpr(r, "objc.msgSend", [
      new VarRefExpr(r, "object"),
      new ConstExpr(r, "description"),
    ]),
  ) === "[object description];",
);

assert(
  "class reference receiver becomes a class name",
  render(
    new CallExpr(r, "objc_msgSend", [
      new MemExpr(r, new VarRefExpr(r, "reloc._OBJC_CLASS_$_Widget")),
      new ConstExpr(r, "alloc"),
    ]),
  ) === "[Widget alloc];",
);

const variants = [
  "objc_msgSend_fpret",
  "objc_msgSend_fp2ret",
  "objc_msgSend_noarg",
  "objc_msgSendSuper",
  "objc_msgSendSuper2",
  "objc_msgSend_fixup",
  "objc_msgSend_fpret_fixup",
  "objc_msgSendSuper_fixup",
  "objc_msgSendSuper2_fixup",
];
for (const variant of variants) {
  const output = render(
    new CallExpr(r, variant, [
      new VarRefExpr(r, "object"),
      new ConstExpr(r, "take:"),
      new VarRefExpr(r, "value"),
    ]),
  );
  assert(
    `${variant} is recognized`,
    output ===
      (variant.includes("Super")
        ? "[super take:value];"
        : "[object take:value];"),
  );
}

const stretVariants = [
  "objc_msgSend_stret",
  "objc_msgSendSuper_stret",
  "objc_msgSendSuper2_stret",
  "objc_msgSend_stret_fixup",
  "objc_msgSendSuper_stret_fixup",
  "objc_msgSendSuper2_stret_fixup",
];
for (const variant of stretVariants) {
  const output = render(
    new CallExpr(r, variant, [
      new VarRefExpr(r, "resultBuffer"),
      new VarRefExpr(r, "object"),
      new ConstExpr(r, "frameFor:"),
      new VarRefExpr(r, "view"),
    ]),
  );
  assert(
    `${variant} handles the hidden result buffer`,
    output ===
      (variant.includes("Super")
        ? "[super frameFor:view];"
        : "[object frameFor:view];"),
  );
}

const inner = new CallExpr(r, "objc_msgSend", [
  new VarRefExpr(r, "factory"),
  new ConstExpr(r, "make"),
]);
assert(
  "nested messages compose through inherited expression rendering",
  render(
    new CallExpr(r, "objc_msgSend", [inner, new ConstExpr(r, "run")]),
  ) === "[[factory make] run];",
);

// A stack slot at a negative offset reads as subtraction, not `fp + -N`.
assert(
  "negative addend renders as subtraction",
  g.generateExpression(
    new MemExpr(
      r,
      new BinaryExpr(
        r,
        BinaryOperator.Add,
        new VarRefExpr(r, "fp"),
        new ConstExpr(r, -24 as any),
      ),
    ),
    0,
  ) === "*(fp - 24)",
);

assert(
  "unknown selectors fall back to the inherited C call renderer",
  render(
    new CallExpr(r, "sym.imp.objc_msgSend", [
      new VarRefExpr(r, "object"),
      new VarRefExpr(r, "x1"),
    ]),
  ) === "objc_msgSend(object, x1);",
);

assert(
  "ordinary calls retain C rendering",
  render(new CallExpr(r, "puts", [new ConstExpr(r, "hello")])) ===
    'puts("hello");',
);

const ordinaryString = new ConstExpr(r, "voltage");
const cfString = new ConstExpr(r, "voltage");
cfString.literalKind = "cfstring";
assert(
  "ordinary string literals remain plain C strings",
  render(new CallExpr(r, "consume", [ordinaryString])) ===
    'consume("voltage");',
);
assert(
  "CFString literals use Objective-C source spelling",
  render(new CallExpr(r, "consume", [cfString])) ===
    'consume(@"voltage");',
);

for (const selector of ["take:with", "take:1:", "take: "]) {
  const raw = new CallExpr(r, "objc_msgSend", [
    new VarRefExpr(r, "object"),
    new ConstExpr(r, selector),
    new VarRefExpr(r, "first"),
    new VarRefExpr(r, "second"),
  ]);
  assert(
    "malformed selector stays raw " + selector,
    render(raw).includes("objc_msgSend"),
  );
}
