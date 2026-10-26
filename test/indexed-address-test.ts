import { GlobalConfig } from "../src/utils/Config.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import {
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { indexedByteAddress } from "../src/semantics/MemoryAddress.ts";

function assert(name: string, condition: boolean) {
  if (!condition) throw Error(name);
  console.log(`PASS ${name}`);
}
// These checks validate executable casts; readability mode is tested separately.
GlobalConfig.set("casts", true);

const range: [number, number] = [0, 4];
const index = new VarRefExpr(range, "index", TypeInfo.integer(32));
index.integer = integerSemantics(32);
const table = new UnaryExpr(range, "&", new VarRefExpr(range, "crc32_table"));
const scale = new BinaryExpr(range, "<<", index, new ConstExpr(range, 2));
scale.integer = integerSemantics(64);
const sum = new BinaryExpr(range, "+", table, scale);
sum.integer = integerSemantics(64);
const memory = new MemExpr(range, sum, TypeInfo.integer(32, false));
const fn = new FunctionNode(range, "lookup", {
  kind: TypeKind.Function,
  name: "lookup",
  returnType: TypeInfo.integer(32),
  parameters: [{ name: "index", type: TypeInfo.integer(32) }],
}, new BlockNode(range, [new ReturnNode(range, memory)]));
new TypePropagator({ pointerBits: 32 }).propagate(fn);
assert(
  "address-of produces pointer type and byte-address facts",
  table.typeInfo?.isPointer && table.address?.bits === 32 &&
    sum.address?.bits === 32,
);
const generator = new CCodeGenerator();
const code = generator.generateExpression(memory);
assert(
  "scaled byte loads render as element access with unsigned register index",
  code.includes("uint32_t *") && code.includes("crc32_table") &&
    code.includes("[(uint32_t)index]"),
);
const narrowed = new CastExpr(range, TypeInfo.integer(32, false) as any, scale);
narrowed.registerTruncation = true;
narrowed.integer = integerSemantics(32);
const narrowSum = new BinaryExpr(range, "+", table, narrowed);
narrowSum.address = table.address;
const access = indexedByteAddress(narrowSum, 4);
assert(
  "narrowed scaled indices preserve the modulo in their subscript",
  access?.index instanceof BinaryExpr && access.index.op === "&" &&
    access.index.right instanceof ConstExpr &&
    access.index.right.value === 0x3fffffff,
);
for (const value of [0, 1, 255, 0x3fffffff, 0x40000000, 0xffffffff]) {
  const expected = Number(BigInt.asUintN(32, BigInt(value) << 2n)) / 4;
  assert(
    `index truncation is exact for 0x${value.toString(16)}`,
    (value & 0x3fffffff) === expected,
  );
}
assert(
  "element-size mismatches retain byte arithmetic",
  !indexedByteAddress(narrowSum, 8),
);
const scalar = new BinaryExpr(
  range,
  "+",
  new VarRefExpr(range, "scalar", TypeInfo.integer(32)),
  scale,
);
assert(
  "unproven scalar bases do not become arrays",
  !indexedByteAddress(scalar, 4),
);
const wrongCast = new CastExpr(range, TypeInfo.integer(16, false) as any, sum);
wrongCast.registerTruncation = true;
assert(
  "actual pointer narrowing remains explicit",
  !indexedByteAddress(wrongCast, 4),
);
