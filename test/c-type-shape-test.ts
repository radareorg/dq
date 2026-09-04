import {
  parseCTypeShape,
  typeInfoFromCType,
} from "../src/types/CTypeParser.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const pointer = parseCTypeShape(" const  unsigned int * ");
assert(
  "C type shapes retain policy-neutral qualifier and pointer views",
  pointer?.text === "const unsigned int *" &&
    pointer.pointerDepth === 1 &&
    pointer.rawBase === "const unsigned int" &&
    pointer.constFreeBase === "unsigned int" &&
    pointer.unqualifiedBase === "int" &&
    pointer.constPointee,
);
assert(
  "C scalar facts retain width, category, and signedness",
  pointer?.scalar?.category === "integer" &&
    pointer.scalar.bits === 32 && pointer.scalar.unsigned,
);

const array = parseCTypeShape("int[4]");
assert(
  "C array shape remains separate from its element spelling",
  array?.rawBase === "int" && array.arraySuffix === "[4]" && !array.scalar,
);

const nested = typeInfoFromCType("const char **");
assert(
  "TypeInfo construction consumes the shared pointer shape",
  nested?.isPointer === true && nested.underlyingType?.isPointer === true &&
    nested.underlyingType.underlyingType?.name === "char",
);
