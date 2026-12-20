// The same source runs under Deno and CFabric. Keep the imports pointed at
// production code so changes in either project exercise the compiler.
import {
  functionAttributes,
  isVariadicParameter,
  NO_FUNCTION_ATTRIBUTES,
} from "../../src/analysis/FunctionAttributes.ts";
import {
  integerSemantics,
  integerValue,
} from "../../src/ir/IntegerSemantics.ts";
import {
  BinaryOperator,
  flipRelation,
  isCommutative,
  parseBinary,
  parseUnary,
} from "../../src/ir/IRTypes.ts";
import { splitTopLevel } from "../../src/utils/DelimitedText.ts";

// A numeric enum exercises reverse lookup in the compiled module.
enum MemWidth {
  Byte = 8,
  HWord = 16,
  Word = 32,
  DWord = 64,
  QWord = 128,
}

console.log(JSON.stringify(splitTopLevel(
  "Map<Key, List<Value>>, void (*)(int, int), Array[Tuple<A, B>]",
)));
console.log(JSON.stringify(splitTopLevel("{v0, v1, v2}, Lexample/Foo;")));
console.log(JSON.stringify(splitTopLevel("  α | | [b|c] | 🍕  ", "|")));
console.log(JSON.stringify(splitTopLevel(")foo, bar,, ")));
console.log(JSON.stringify(splitTopLevel("")));

console.log(JSON.stringify(NO_FUNCTION_ATTRIBUTES));
console.log(JSON.stringify(functionAttributes("NIPVTLSCDKQERM")));
console.log(JSON.stringify(functionAttributes("ZNV")));
console.log(JSON.stringify(functionAttributes(null)));
console.log(JSON.stringify([
  isVariadicParameter({}),
  isVariadicParameter({ name: "..." }),
  isVariadicParameter({ type: "..." }),
  isVariadicParameter({ type: { name: "..." } }),
  isVariadicParameter({ type: null }),
  isVariadicParameter({ name: "arg0", type: { name: "int" } }),
]));

console.log(JSON.stringify([
  parseUnary("!"),
  parseBinary("LSL"),
  parseBinary("ROR"),
  parseBinary("=="),
  parseBinary("~%"),
]));
console.log(JSON.stringify([
  isCommutative(BinaryOperator.Add),
  isCommutative(BinaryOperator.Mul),
  isCommutative(BinaryOperator.Sub),
  flipRelation(BinaryOperator.Lt),
  flipRelation(BinaryOperator.Ge),
  flipRelation(BinaryOperator.Xor),
  MemWidth[32],
  MemWidth.QWord,
]));

// Keep the full bit pattern on both sides of the comparison with Deno.
const signed64 = integerSemantics(64, true);
const unsigned128 = integerSemantics(128, false, 32);
console.log(integerValue(0xffff_ffff_ffff_ffffn, signed64).toString());
console.log(integerValue(0x8000_0000_0000_0000n, signed64).toString());
console.log(integerValue(-1n, unsigned128).toString(16));
const wide = BigInt("0x10000000000000001");
console.log(integerValue(wide * wide, unsigned128).toString(16));
console.log(integerValue(-wide, integerSemantics(33)).toString());
const highBit = 1n << BigInt(unsigned128.bits - 1);
let pattern = wide | highBit;
console.log(integerValue(pattern, unsigned128).toString(16));
pattern >>= 64n;
console.log(integerValue(pattern, signed64).toString());
console.log((integerValue(pattern, signed64) >> 32n).toString());
console.log((~pattern & 0xffffn).toString(16));
console.log(Object.isFrozen(unsigned128));
try {
  integerSemantics(129);
} catch (error) {
  console.log((error as Error).message);
}
