// Focused tests for Swift machine-value recovery.

import {
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  MemberAccessExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  combineSwiftSmallStringReturn,
  decodeSwiftSmallString,
  foldSwiftStringEquality,
  swiftABIReturnWordCount,
  swiftIndirectResultRegister,
} from "../src/semantics/SwiftABI.ts";
import { swiftStringTypeInfo } from "../src/semantics/SwiftTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0, 4];
const packed = (text: string): bigint => {
  let value = 0n;
  for (let index = 0; index < text.length; index++) {
    value |= BigInt(text.charCodeAt(index)) << BigInt(index * 8);
  }
  return value;
};
const inlineBytes = (bytes: number[], ascii: boolean): [bigint, bigint] => {
  let payload = 0n;
  bytes.forEach((byte, index) => payload |= BigInt(byte) << BigInt(index * 8));
  const tag = BigInt((ascii ? 0xe0 : 0xa0) | bytes.length) << 56n;
  return [payload & ((1n << 64n) - 1n), tag | (payload >> 64n)];
};
const smallString = (text: string): [bigint, bigint] => {
  const bytes = new TextEncoder().encode(text);
  return inlineBytes([...bytes], bytes.every((byte) => byte < 0x80));
};
const constant = (value: bigint): ConstExpr =>
  new ConstExpr(range, value as any);

for (const text of ["", "big", "zero", "password123", "123456789012345"]) {
  const [data, discriminator] = smallString(text);
  assert(
    `decodes ${text.length}-byte Swift small String`,
    decodeSwiftSmallString(data, discriminator) === text,
  );
}
assert(
  "ordinary packed integers are not Swift Strings",
  decodeSwiftSmallString(packed("zero"), 4) === undefined,
);
assert(
  "nonzero bytes beyond the byte count are rejected",
  decodeSwiftSmallString(packed("big"), 0xe200000000000000n) === undefined,
);

for (
  const text of [
    "mañana",
    "東京🌙",
    "1234567🌍",
    "123456é🌙",
    "a\0b\n\t",
    "\uFEFFhello",
  ]
) {
  const [data, tag] = smallString(text);
  assert(
    `decodes strict UTF-8 ${JSON.stringify(text)}`,
    decodeSwiftSmallString(data, tag) === text,
  );
  assert(
    `signed discriminator decodes ${JSON.stringify(text)}`,
    decodeSwiftSmallString(data, BigInt.asIntN(64, tag)) === text,
  );
  assert(
    `signed payload decodes ${JSON.stringify(text)}`,
    decodeSwiftSmallString(BigInt.asIntN(64, data), tag) === text,
  );
}
for (
  const [name, bytes] of [
    ["truncated scalar", [0xf0, 0x9f, 0x8c]],
    ["overlong encoding", [0xc0, 0x80]],
    ["isolated continuation", [0x80]],
    ["UTF-16 surrogate", [0xed, 0xa0, 0x80]],
    ["out-of-range scalar", [0xf4, 0x90, 0x80, 0x80]],
  ] as const
) {
  const [data, tag] = inlineBytes([...bytes], false);
  assert(`rejects ${name}`, decodeSwiftSmallString(data, tag) === undefined);
}
{
  const [data, tag] = smallString("é");
  assert(
    "ASCII flag must agree with UTF-8 payload",
    decodeSwiftSmallString(data, tag | (0x40n << 56n)) === undefined,
  );
  assert(
    "unsafe Number payload is not decoded",
    decodeSwiftSmallString(
      Number(smallString("12345678")[0]),
      smallString("12345678")[1],
    ) ===
      undefined,
  );
  assert(
    "unsafe Number discriminator is not decoded",
    decodeSwiftSmallString(packed("hi"), Number(0xe200000000000000n)) ===
      undefined,
  );
  assert(
    "nonfinite payload is not decoded",
    decodeSwiftSmallString(Infinity, tag) === undefined,
  );
  assert(
    "fractional payload is not decoded",
    decodeSwiftSmallString(1.5, tag) === undefined,
  );
  assert(
    "wider-than-word payload is not decoded",
    decodeSwiftSmallString(data + (1n << 64n), tag) === undefined,
  );
  assert(
    "wider-than-word discriminator is not decoded",
    decodeSwiftSmallString(data, tag + (1n << 64n)) === undefined,
  );
  assert(
    "unknown small-string flag combination is not decoded",
    decodeSwiftSmallString(data, tag | (0x10n << 56n)) === undefined,
  );
}

const arg = new ConstExpr(range, 0);
const belowTen = new BinaryExpr(
  range,
  BinaryOperator.Lt,
  arg,
  new ConstExpr(range, 10),
);
const isZero = new BinaryExpr(
  range,
  BinaryOperator.Eq,
  arg,
  new ConstExpr(range, 0),
);
const [bigData, bigTag] = smallString("big");
const [smallData, smallTag] = smallString("small");
const [zeroData, zeroTag] = smallString("zero");
const zeroLiteral = combineSwiftSmallStringReturn([
  constant(zeroData),
  constant(zeroTag),
]);
assert(
  "a two-register return becomes one String literal",
  zeroLiteral instanceof ConstExpr && zeroLiteral.value === "zero" &&
    zeroLiteral.typeInfo?.name === "String",
);
assert(
  "an invalid return discriminator is left untouched",
  combineSwiftSmallStringReturn([constant(zeroData), constant(4n)]) ===
    undefined,
);
const [unicodeData, unicodeTag] = smallString("mañana");
const [otherData, otherTag] = smallString("東京🌙");
const unicodeChoice = combineSwiftSmallStringReturn([
  new ConditionalExpr(
    range,
    isZero,
    constant(unicodeData),
    constant(otherData),
  ),
  new ConditionalExpr(range, isZero, constant(unicodeTag), constant(otherTag)),
]);
assert(
  "paired Unicode words become one String conditional",
  unicodeChoice instanceof ConditionalExpr &&
    unicodeChoice.whenTrue instanceof ConstExpr &&
    unicodeChoice.whenTrue.value === "mañana" &&
    unicodeChoice.whenFalse instanceof ConstExpr &&
    unicodeChoice.whenFalse.value === "東京🌙",
);
assert(
  "already-decoded literal is not mistaken for a numeric word",
  combineSwiftSmallStringReturn([
    new ConstExpr(range, "already decoded"),
    constant(unicodeTag),
  ]) === undefined,
);
assert(
  "nonzero unused tail bytes are rejected",
  decodeSwiftSmallString(unicodeData, unicodeTag | (1n << 48n)) === undefined,
);

const rangedData = new ConditionalExpr(
  range,
  belowTen,
  constant(smallData),
  constant(bigData),
);
const rangedTag = new ConditionalExpr(
  range,
  belowTen,
  constant(smallTag),
  constant(bigTag),
);
const result = combineSwiftSmallStringReturn([
  new ConditionalExpr(range, isZero, constant(zeroData), rangedData),
  new ConditionalExpr(range, isZero, constant(zeroTag), rangedTag),
]);
assert(
  "paired csel trees become a nested String conditional",
  result instanceof ConditionalExpr &&
    result.whenTrue instanceof ConstExpr && result.whenTrue.value === "zero" &&
    result.whenFalse instanceof ConditionalExpr &&
    result.whenFalse.whenTrue instanceof ConstExpr &&
    result.whenFalse.whenTrue.value === "small" &&
    result.whenFalse.whenFalse instanceof ConstExpr &&
    result.whenFalse.whenFalse.value === "big",
);
assert(
  "lowered csel pairs carry the Swift String type",
  result?.typeInfo?.name === "String" && result.typeInfo.size === 128,
);
assert(
  "mismatched csel conditions are not paired",
  combineSwiftSmallStringReturn([
    rangedData,
    new ConditionalExpr(range, isZero, constant(smallTag), constant(bigTag)),
  ]) === undefined,
);
const sameTextDifferentProducer = new BinaryExpr(
  [8, 12],
  BinaryOperator.Lt,
  arg,
  new ConstExpr([8, 12], 10),
);
assert(
  "identical-looking conditions from different compare sites are not paired",
  combineSwiftSmallStringReturn([
    rangedData,
    new ConditionalExpr(
      range,
      sameTextDifferentProducer,
      constant(smallTag),
      constant(bigTag),
    ),
  ]) === undefined,
);
assert(
  "an incomplete return tuple is not combined",
  combineSwiftSmallStringReturn([constant(zeroData)]) === undefined,
);

assert(
  "Swift String returns occupy two 64-bit words",
  swiftABIReturnWordCount(swiftStringTypeInfo()) === 2,
);
assert(
  "ordinary scalar returns occupy one word",
  swiftABIReturnWordCount({ name: "Int", size: 64 } as any) === 1,
);
assert(
  "Void returns occupy no words",
  swiftABIReturnWordCount({ name: "Void", size: 0 } as any) === 0,
);
assert(
  "an unknown return layout stays unknown",
  swiftABIReturnWordCount(undefined) === undefined,
);

// -- indirect result register --------------------------------------------------
assert(
  "arm64 passes an indirect result through x8",
  swiftIndirectResultRegister({
    isRegister: (name) => /^x\d+$/.test(String(name)),
    isLinkRegister: (name) => name === "x30",
  }) === "x8",
);
assert(
  "x86-64 has no modelled indirect result register",
  swiftIndirectResultRegister({
    isRegister: (name) => name === "rax" || name === "rdi",
    isLinkRegister: () => false,
  }) === undefined,
);

// -- word-wise String equality ---------------------------------------------------
{
  const [lo, hi] = smallString("password123");
  const wordOf = (expr: ExprNode) => {
    const name = expr instanceof VarRefExpr ? expr.name : "";
    return name === "x2"
      ? "lo" as const
      : name === "x20"
      ? "hi" as const
      : undefined;
  };
  const constants = new Map<string, ConstExpr>([
    ["x22", new ConstExpr(range, lo as any)],
    ["x21", new ConstExpr(range, hi as any)],
  ]);
  const constantOf = (expr: ExprNode) =>
    expr instanceof ConstExpr
      ? expr
      : expr instanceof VarRefExpr
      ? constants.get(expr.name)
      : undefined;
  const value = () =>
    new MemberAccessExpr(range, new VarRefExpr(range, "self"), "password");
  const eq = (left: string, right: string) =>
    new BinaryExpr(
      range,
      BinaryOperator.Eq,
      new VarRefExpr(range, left),
      new VarRefExpr(range, right),
    );
  // (x2 == K1) && (x20 == K2), the ccmp shape, with the literal on either side.
  const folded = foldSwiftStringEquality(
    new BinaryExpr(
      range,
      BinaryOperator.LogAnd,
      eq("x2", "x22"),
      eq("x21", "x20"),
    ),
    wordOf,
    constantOf,
    value,
  );
  assert(
    "both halves of a two-word compare fold to one String equality",
    folded instanceof BinaryExpr && folded.op === BinaryOperator.Eq &&
      folded.left instanceof MemberAccessExpr &&
      folded.right instanceof ConstExpr && folded.right.value === "password123",
  );
  assert(
    "a compare that reads the same word twice is not a String equality",
    foldSwiftStringEquality(
      new BinaryExpr(
        range,
        BinaryOperator.LogAnd,
        eq("x2", "x22"),
        eq("x2", "x21"),
      ),
      wordOf,
      constantOf,
      value,
    ) === undefined,
  );
  assert(
    "a compare against non-literal words is left alone",
    foldSwiftStringEquality(
      new BinaryExpr(
        range,
        BinaryOperator.LogAnd,
        eq("x2", "x9"),
        eq("x20", "x10"),
      ),
      wordOf,
      constantOf,
      value,
    ) === undefined,
  );
  assert(
    "a single-word compare is not a String equality",
    foldSwiftStringEquality(eq("x2", "x22"), wordOf, constantOf, value) ===
      undefined,
  );
}

console.log("swift-abi: all assertions passed");
