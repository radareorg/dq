import { GlobalConfig } from "../src/utils/Config.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");
GlobalConfig.set("casts", true);

const range: [number, number] = [0, 4];
const sign = 0x8000000000000000n;
const signed = TypeInfo.integer(64);
function assert(name: string, condition: boolean): void {
  if (!condition) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
function build(
  operator: BinaryOperator = BinaryOperator.Lt,
  leftType = signed,
  rightType = signed,
  mask: bigint | number = sign,
  commuted = false,
  maskType?: TypeInfo,
) {
  const left = new VarRefExpr(range, "left", leftType);
  const right = new VarRefExpr(range, "right", rightType);
  const bias = (value: VarRefExpr) => {
    const constant = new ConstExpr(range, mask as any, maskType);
    return new BinaryExpr(
      range,
      BinaryOperator.Xor,
      commuted ? constant : value,
      commuted ? value : constant,
    );
  };
  const comparison = new BinaryExpr(range, operator, bias(left), bias(right));
  const fn = new FunctionNode(range, "compare", {
    kind: TypeKind.Function,
    name: "compare",
    returnType: TypeInfo.boolean() as any,
    parameters: [{ name: "left", type: leftType as any }, {
      name: "right",
      type: rightType as any,
    }],
  }, new BlockNode(range, [new ReturnNode(range, comparison)]));
  new TypePropagator({ pointerBits: 32 }).propagate(fn);
  return { fn, comparison, source: new CCodeGenerator().generateFunction(fn) };
}
const operators = [
  BinaryOperator.Lt,
  BinaryOperator.Le,
  BinaryOperator.Gt,
  BinaryOperator.Ge,
];
for (const operator of operators) {
  for (const commuted of [false, true]) {
    const result = build(operator, signed, signed, sign, commuted);
    assert(
      `${operator}: exact signed64 bias becomes unsigned casts (commuted=${commuted})`,
      result.comparison.left instanceof CastExpr &&
        result.comparison.right instanceof CastExpr &&
        result.comparison.left.toType.name === "uint64_t" &&
        result.comparison.right.toType.name === "uint64_t" &&
        !result.source.includes("9223372036854775808"),
    );
  }
}
for (
  const [name, result] of [
    [
      "32-bit operands",
      build(
        BinaryOperator.Lt,
        TypeInfo.integer(32),
        TypeInfo.integer(32),
        0x80000000n,
      ),
    ],
    [
      "mixed operand widths",
      build(BinaryOperator.Lt, signed, TypeInfo.integer(32)),
    ],
    [
      "unsigned operands",
      build(
        BinaryOperator.Lt,
        TypeInfo.integer(64, false),
        TypeInfo.integer(64, false),
      ),
    ],
    [
      "floating operands",
      build(
        BinaryOperator.Lt,
        new TypeInfo("double", 64),
        new TypeInfo("double", 64),
      ),
    ],
    [
      "32-bit pointer operands",
      build(BinaryOperator.Lt, new TypeInfo("int *", 32, true), signed),
    ],
    [
      "unknown-width types",
      build(BinaryOperator.Lt, new TypeInfo("opaque", 0), signed),
    ],
    ["a different mask", build(BinaryOperator.Lt, signed, signed, sign - 1n)],
    [
      "unsafe Number mask",
      build(BinaryOperator.Lt, signed, signed, Number(sign)),
    ],
    [
      "an unsigned biased expression",
      build(
        BinaryOperator.Lt,
        signed,
        signed,
        sign,
        false,
        TypeInfo.integer(64, false),
      ),
    ],
    ["equality rather than ordering", build(BinaryOperator.Eq)],
  ] as const
) {
  assert(
    `${name} does not trigger signed64 bias recovery`,
    result.comparison.left instanceof BinaryExpr,
  );
}
const narrowed = build();
narrowed.comparison.left = new BinaryExpr(
  range,
  BinaryOperator.Xor,
  new CastExpr(
    range,
    signed as any,
    new BinaryExpr(
      range,
      BinaryOperator.SignExt,
      new BinaryExpr(
        range,
        BinaryOperator.Add,
        new VarRefExpr(range, "left", signed),
        new ConstExpr(range, 1),
      ),
      new ConstExpr(range, 32),
    ),
  ),
  new ConstExpr(range, sign as any),
);
narrowed.comparison.right = new BinaryExpr(
  range,
  BinaryOperator.Xor,
  new VarRefExpr(range, "right", signed),
  new ConstExpr(range, sign as any),
);
new TypePropagator({ pointerBits: 32 }).propagate(narrowed.fn);
assert(
  "unsigned recovery retains MIPS32 add/sign-extension boundaries",
  new CCodeGenerator().generateFunction(narrowed.fn).includes(
    "(int64_t)(int32_t)",
  ),
);

const values = [
  0n,
  1n,
  -1n,
  0x7fffffffn,
  -0x80000000n,
  0x7fffffffffffffffn,
  -0x8000000000000000n,
];
const compare = (operator: BinaryOperator, left: bigint, right: bigint) =>
  operator === BinaryOperator.Lt
    ? left < right
    : operator === BinaryOperator.Le
    ? left <= right
    : operator === BinaryOperator.Gt
    ? left > right
    : left >= right;
for (const operator of operators) {
  for (const left of values) {
    for (const right of values) {
      const biased = compare(
        operator,
        BigInt.asIntN(64, left ^ sign),
        BigInt.asIntN(64, right ^ sign),
      );
      const unsigned = compare(
        operator,
        BigInt.asUintN(64, left),
        BigInt.asUintN(64, right),
      );
      assert(
        `${operator}: bias and unsigned ordering agree at ${left},${right}`,
        biased === unsigned,
      );
    }
  }
}
