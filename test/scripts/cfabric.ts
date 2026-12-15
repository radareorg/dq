// The same source runs under Deno and CFabric. Keep the imports pointed at
// production code so changes in either project exercise the compiler.
import {
  functionAttributes,
  isVariadicParameter,
  NO_FUNCTION_ATTRIBUTES,
} from "../../src/analysis/FunctionAttributes.ts";
import {
  BinaryOperator,
  flipRelation,
  isCommutative,
  MemWidth,
  parseBinary,
  parseUnary,
} from "../../src/ir/IRTypes.ts";
import { splitTopLevel } from "../../src/utils/DelimitedText.ts";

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
