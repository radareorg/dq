// AArch64 keeps FP values in d/s registers as raw bits in ESIL: `fmov d2, x8`
// of a `movk` constant, `fmov d1, #3.0` propagated into `fdiv`, and a `csel`
// of two bit patterns must read as double literals, not 64-bit integers.
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { recoverArmVfpValues } from "../src/semantics/ArmVfp.ts";
import { swiftSourceType } from "../src/semantics/SwiftTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const r: [number, number] = [0x1000, 0x1100];
const int64 = TypeInfo.integer(64);
const cond = new BinaryExpr(
  r,
  BinaryOperator.Eq,
  new VarRefExpr(r, "arg1"),
  new ConstExpr(r, 0),
);
const select = new VariableDeclNode(
  r,
  "d2",
  int64,
  new ConditionalExpr(
    r,
    cond,
    new ConstExpr(r, 4609434218613702656), // 1.5
    new ConstExpr(r, 0x3f9eb851eb851eb8n), // 0.03
  ),
);
const quotient = new BinaryExpr(
  r,
  BinaryOperator.Div,
  new VarRefExpr(r, "d3"),
  new ConstExpr(r, 4613937818241073152), // 3.0
);
quotient.floating = true;
const divide = new AssignmentNode(r, new VarRefExpr(r, "d1"), quotient);
const max = new AssignmentNode(
  r,
  new VarRefExpr(r, "d0"),
  new ConditionalExpr(
    r,
    new BinaryExpr(
      r,
      BinaryOperator.Gt,
      new VarRefExpr(r, "arg2"),
      new VarRefExpr(r, "arg3"),
    ),
    new VarRefExpr(r, "arg2"),
    new VarRefExpr(r, "arg3"),
  ),
);
const convert = new AssignmentNode(
  r,
  new VarRefExpr(r, "d3"),
  new CallExpr(r, "__reflow_esil_d2f", [
    new CastExpr(r, TypeInfo.float(64), new VarRefExpr(r, "arg1")),
    new ConstExpr(r, 64),
  ]),
);
const sum = new BinaryExpr(
  r,
  BinaryOperator.Add,
  new VarRefExpr(r, "d0"),
  new VarRefExpr(r, "d2"),
);
sum.floating = true;
const add = new AssignmentNode(r, new VarRefExpr(r, "d0"), sum);
const limit = new ConstExpr(r, 0x4008000000000000n);
limit.doubleValue = 3;
const compare = new BinaryExpr(
  r,
  BinaryOperator.Gt,
  new VarRefExpr(r, "arg3"),
  limit,
);
const fn = new FunctionNode(
  r,
  "f",
  {
    name: "f",
    returnType: new TypeInfo("void", 0),
    parameters: [
      { name: "arg1", type: new TypeInfo("int64_t", 0) },
      { name: "arg2", type: new TypeInfo("double", 0) },
      { name: "arg3", type: new TypeInfo("Double", 64) },
    ],
  },
  new BlockNode(r, [
    select,
    convert,
    divide,
    max,
    add,
    new ReturnNode(r, compare),
  ]),
);
recoverArmVfpValues(fn, true);
assert(
  "Swift Double parameter comparison decodes a proven fmov constant",
  compare.right instanceof ConstExpr && compare.right.value === 3,
);

const literal = select.initializer as ConditionalExpr;
assert(
  "a select of fmov bit patterns becomes double literals",
  select.typeInfo?.name === "double" && literal instanceof ConditionalExpr &&
    (literal.whenTrue as ConstExpr).value === 1.5 &&
    (literal.whenFalse as ConstExpr).value === 0.03,
);
assert(
  "a propagated fmov immediate in fdiv is a double literal",
  (quotient.right as ConstExpr).value === 3 &&
    quotient.right.typeInfo?.name === "double",
);
assert(
  "fcsel of double parameters is not reinterpreted as bits",
  !/bits_to_float/.test(max.value.toString()),
);
assert(
  "scvtf result is a single cast, not a double cast of a double",
  convert.value instanceof CastExpr &&
    !(convert.value.expr instanceof CastExpr),
);
assert(
  "fadd result stored to a d register is not reinterpreted as bits",
  add.value === sum && sum.typeInfo?.name === "double",
);
assert(
  "Swift spells C float types natively",
  swiftSourceType("double") === "Double" &&
    swiftSourceType("float") === "Float",
);
console.log("arm64-float-values: all assertions passed");

const quarter = new ReturnNode(r, new ConstExpr(r, 0x3fd0000000000000n));
const constant = new FunctionNode(
  r,
  "threshold",
  {
    name: "threshold",
    returnType: new TypeInfo("Double", 0),
    parameters: [],
  },
  new BlockNode(r, [quarter]),
);
recoverArmVfpValues(constant, true);
assert(
  "Swift Double leaf returns a value",
  (quarter.expr as ConstExpr).value === 0.25,
);

import { scalarFloatLoad } from "../src/semantics/ScalarFloat.ts";
import { IRMemoryRef, IRRegister } from "../src/ir/IR.ts";
const mem = new IRMemoryRef(
  new IRRegister("x8", 64),
  0x930,
  undefined,
  1,
  8,
  undefined,
  "bytes",
);
for (const endian of ["little", "big"] as const) {
  const bytes = new Uint8Array(8);
  const reader = {
    getByteOrder: () => endian,
    readReadOnlyBytes: (addr: number) =>
      addr === 0x4930 ? [...bytes] : undefined,
  };
  const absolute = new IRMemoryRef(undefined, 0x4930, undefined, 1, 64);
  new DataView(bytes.buffer).setFloat64(0, Math.PI, endian === "little");
  const pi = scalarFloatLoad(absolute, 64, reader)?.constant;
  assert(
    "preserve full precision without a register base",
    pi?.value === 0x400921fb54442d18n && pi.doubleValue === Math.PI,
  );
  assert(
    "reject an unknown byte order or mismatched width",
    !scalarFloatLoad(absolute, 64, {
      readReadOnlyBytes: reader.readReadOnlyBytes,
    }) &&
      !scalarFloatLoad(absolute, 32, reader),
  );
  new DataView(bytes.buffer).setFloat64(0, 0.03, endian === "little");
  const load = scalarFloatLoad(mem, 64, reader, new Map([["x8", 0x4000n]]));
  assert(
    "decode a proven read-only " + endian + "-endian literal",
    load?.constant.value === 0x3f9eb851eb851eb8n,
  );
  assert(
    "reject unknown bases and mutable storage",
    !scalarFloatLoad(mem, 64, reader) &&
      !scalarFloatLoad(mem, 64, {}, new Map([["x8", 0x4000n]])),
  );
}
const margin = new ConstExpr(r, 0x3f9eb851eb851eb8n);
margin.doubleValue = 0.03;
const inline = new BinaryExpr(
  r,
  BinaryOperator.Add,
  new VarRefExpr(r, "d0"),
  new ConditionalExpr(r, cond, margin, new ConstExpr(r, 0)),
);
inline.floating = true;
constant.body.statements = [new ReturnNode(r, inline)];
recoverArmVfpValues(constant, true);
assert(
  "a selected immediate inside an FP sum stays floating",
  ((inline.right as ConditionalExpr).whenTrue as ConstExpr).value === 0.03,
);

for (const bits of [32, 64] as const) {
  const raw = new ConstExpr(r, bits === 32 ? 0x45610000 : 0x40ac200000000000n);
  const cmp = new BinaryExpr(
    r,
    BinaryOperator.Lt,
    new VarRefExpr(r, "arg3"),
    raw,
  );
  cmp.floatCompareBits = bits;
  fn.body.statements = [new ReturnNode(r, cmp)];
  recoverArmVfpValues(fn, true);
  assert(
    "decode propagated FP comparison bits " + bits,
    cmp.right instanceof ConstExpr && cmp.right.value === 3600 &&
      cmp.right.typeInfo?.size === bits,
  );
}

import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
for (const raw of [true, false]) {
  const shift = new BinaryExpr(
    r,
    BinaryOperator.Shr,
    new CastExpr(
      r,
      TypeInfo.integer(64, false),
      new VarRefExpr(r, "arg3", raw ? int64 : TypeInfo.float(64)),
    ),
    new ConstExpr(r, 52),
  );
  fn.body.statements = [new ReturnNode(r, shift)];
  recoverArmVfpValues(fn, true);
  const code = new SwiftCodeGenerator().generateExpression(shift);
  assert(
    "only shift the floating bit pattern for an integer view " + raw,
    code.includes(".bitPattern") === raw,
  );
}

for (
  const mode of [
    "strict",
    "signed zero",
    "other input",
    "write",
    "disabled",
    "reachable",
  ]
) {
  const B = BinaryOperator;
  const cmp = (op: BinaryOperator, value: number, name = "arg3") => {
    const test = new BinaryExpr(
      r,
      op,
      new VarRefExpr(r, name),
      new ConstExpr(r, value, TypeInfo.float(64)),
    );
    test.floatCompareBits = 64;
    return test;
  };
  const trap = new CallExpr(r, "__reflow_control_trap", []);
  trap.callKind = "system-effect";
  trap.doesNotReturn = true;
  const guard = (test: BinaryExpr) =>
    new IfNode(r, test, new BlockNode(r, [new ExprStmtNode(r, trap)]));
  const word = TypeInfo.integer(64, false);
  const shift = new BinaryExpr(
    r,
    B.Shr,
    new CastExpr(r, word, new VarRefExpr(r, "arg3", int64)),
    new ConstExpr(r, 52),
  );
  const body = new BlockNode(r, [
    guard(
      new BinaryExpr(
        r,
        B.Gt,
        new CastExpr(r, word, shift),
        new CastExpr(r, word, new ConstExpr(r, 2046)),
      ),
    ),
    guard(cmp(B.Le, -1)),
    guard(cmp(B.Ge, mode === "reachable" ? 9 : 10)),
  ]);
  if (mode === "write") {
    body.statements.unshift(
      new AssignmentNode(r, new VarRefExpr(r, "arg3"), new ConstExpr(r, -1)),
    );
  }
  const interval = new BinaryExpr(
    r,
    B.LogAnd,
    cmp(mode === "signed zero" ? B.Ge : B.Gt, 0),
    cmp(B.Lt, 10, mode === "other input" ? "arg2" : "arg3"),
  );
  fn.body.statements = [new IfNode(r, interval, body)];
  recoverArmVfpValues(fn, true, mode !== "disabled");
  const remaining = body.statements.filter((s) => s instanceof IfNode);
  assert(
    "bounded conversion traps: " + mode,
    remaining.length === (mode === "strict" ? 0 : mode === "reachable" ? 1 : 3),
  );
}
