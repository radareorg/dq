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
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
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
const table = new UnaryExpr(
  range,
  UnaryOperator.AddressOf,
  new VarRefExpr(range, "crc32_table"),
);
const scale = new BinaryExpr(
  range,
  BinaryOperator.Shl,
  index,
  new ConstExpr(range, 2),
);
scale.integer = integerSemantics(64);
const sum = new BinaryExpr(range, BinaryOperator.Add, table, scale);
sum.integer = integerSemantics(64);
const memory = new MemExpr(range, sum, TypeInfo.integer(32, false));
const fn = new FunctionNode(range, "lookup", {
  name: "lookup",
  returnType: TypeInfo.integer(32),
  parameters: [{ name: "index", type: TypeInfo.integer(32) }],
}, new BlockNode(range, [new ReturnNode(range, memory)]));
new TypePropagator({ pointerBits: 32 }).propagate(fn);
assert(
  "address-of produces pointer type and byte-address facts",
  !!table.typeInfo?.isPointer && table.address?.bits === 32 &&
    sum.address?.bits === 32,
);
const generator = new CCodeGenerator();
const code = generator.generateExpression(memory, 0);
assert(
  "scaled byte loads render as element access with unsigned register index",
  code.includes("uint32_t *") && code.includes("crc32_table") &&
    code.includes("[(uint32_t)index]"),
);
const narrowed = new CastExpr(range, TypeInfo.integer(32, false) as any, scale);
narrowed.registerTruncation = true;
narrowed.integer = integerSemantics(32);
const narrowSum = new BinaryExpr(range, BinaryOperator.Add, table, narrowed);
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
  BinaryOperator.Add,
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

// A displacement after the scaled index is still in bytes. An inferred
// pointer declaration must not apply the element size a second time.
{
  const pointer = TypeInfo.pointer(TypeInfo.integer(64, false), 64);
  const base = new VarRefExpr(range, "items", pointer);
  const stride = new BinaryExpr(
    range,
    BinaryOperator.Mul,
    new VarRefExpr(range, "i"),
    new ConstExpr(range, 8),
  );
  const sum = new BinaryExpr(range, BinaryOperator.Add, base, stride, pointer);
  const biased = new BinaryExpr(
    range,
    BinaryOperator.Sub,
    sum,
    new ConstExpr(range, 8),
    pointer,
  );
  const load = new MemExpr(range, biased, TypeInfo.integer(64, false));
  for (const casts of [false, true]) {
    generator.casts = casts;
    const value = generator.generateExpression(load, 0);
    assert(
      "subtract one element in bytes, casts " + casts,
      value.includes("(uintptr_t)items") && value.includes("i * 8") &&
        value.includes("- 8") && value.includes("uint64_t *"),
    );
    const plain = generator.generateExpression(
      new MemExpr(range, sum, load.typeInfo),
      0,
    );
    assert(
      "a direct scaled load still uses an index",
      plain.includes("[i]") && !plain.includes("uintptr_t"),
    );
    assert(
      "rendering a dereference never changes the original address",
      sum.left === base &&
        !generator.generateExpression(biased, 0).includes("uintptr_t"),
    );
    const unscaled = new MemExpr(
      range,
      new BinaryExpr(
        range,
        BinaryOperator.Add,
        new VarRefExpr(range, "offset"),
        base,
        pointer,
      ),
      TypeInfo.integer(16, false),
    );
    assert(
      "a pointer on the right also uses byte offsets",
      generator.generateExpression(unscaled, 0).includes(
        "offset + (uintptr_t)items",
      ),
    );
  }
}
