import { TypeInfo } from "../src/ir/IR.ts";
import {
  parseCTypeShape,
  signatureType,
  typeInfoFromCType,
  typeShape,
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
    pointer.scalar.bits === 32 && pointer.scalar.unsigned === true,
);

const array = parseCTypeShape("int[4]");
assert(
  "C array shape remains separate from its element spelling",
  array?.rawBase === "int" && array.arraySuffix === "[4]" && !array.scalar,
);

const words = typeInfoFromCType("uint16_t[4]");
const slots = typeInfoFromCType("char *[3]", new Map([["void *", 32]]));
assert(
  "C arrays retain element types and total widths",
  words?.isArray === true && words.size === 64 && words.arraySize === 4 &&
    words.underlyingType?.size === 16 && words.toString() === "uint16_t[4]",
);
assert(
  "arrays of pointers use target pointer stride",
  slots?.isArray === true && !slots.isPointer && slots.size === 96 &&
    slots.underlyingType?.isPointer === true && slots.name === "char *[3]",
);
const nested = typeInfoFromCType("const char **");
assert(
  "TypeInfo construction consumes the shared pointer shape",
  nested?.isPointer === true && nested.underlyingType?.isPointer === true &&
    nested.underlyingType.underlyingType?.name === "char",
);

for (const [pointerBits, longBits] of [[32, 32], [64, 32], [64, 64]]) {
  const sizes = new Map([["void *", pointerBits], ["long", longBits]]);
  const parsed = typeInfoFromCType("const unsigned long int **", sizes);
  assert(
    `${pointerBits}-bit pointers retain ${longBits}-bit long elements at every depth`,
    parsed?.size === pointerBits &&
      parsed.underlyingType?.size === pointerBits &&
      parsed.underlyingType.underlyingType?.size === longBits,
  );
  assert(
    "pointer-sized integers follow the target",
    typeInfoFromCType("size_t", sizes)?.size === pointerBits &&
      typeInfoFromCType("uintptr_t", sizes)?.size === pointerBits,
  );
  assert(
    "long long keeps its own width",
    typeInfoFromCType("long long", sizes)?.size === 64,
  );
}
const incomplete = new Map([["void *", 64], ["size_t", 32]]);
assert(
  "explicit scalar widths win and a missing long stays opaque",
  typeInfoFromCType("size_t", incomplete)?.size === 32 &&
    typeInfoFromCType("long", incomplete)?.size === 0,
);

const narrow = typeInfoFromCType(
  "const unsigned long",
  new Map([["long", 32]]),
)!;
const wide = typeInfoFromCType("const unsigned long", new Map([["long", 64]]))!;
assert(
  "one spelling preserves independent target widths and original qualifiers",
  typeShape(narrow)?.scalar?.bits === 32 &&
    typeShape(wide)?.scalar?.bits === 64 &&
    typeShape(narrow)?.constPointee === true &&
    typeShape(nested)?.scalar?.bits === 8,
);
assert(
  "parsed type shapes are reused",
  typeShape(narrow) === typeShape(narrow) &&
    parseCTypeShape("int") === parseCTypeShape("int"),
);
narrow.signed = true;
assert(
  "explicit signedness overrides the spelling without changing other targets",
  !typeShape(narrow)?.scalar?.unsigned &&
    typeShape(wide)?.scalar?.unsigned === true,
);
assert(
  "unknown target widths stay unknown in analysis",
  !typeShape(typeInfoFromCType("long", incomplete))?.scalar &&
    typeShape(
        typeInfoFromCType("long *", new Map([["long", 32], ["void *", 64]])),
      )?.scalar?.bits === 32,
);
const callback = signatureType("long (*)(long)", 32);
assert(
  "function pointer signatures retain the declarator",
  callback?.name === "long (*)(long)" && callback.size === 32 &&
    callback.isPointer,
);
narrow.name = "float";
assert(
  "renaming a parsed type invalidates its old shape",
  typeShape(narrow)?.scalar?.category === "floating",
);
const byte = TypeInfo.integer(8);
assert(
  "a pointer never inherits the width of its pointee",
  TypeInfo.pointer(byte).size === 0 && TypeInfo.pointer(byte, 32).size === 32 &&
    byte.size === 8,
);
