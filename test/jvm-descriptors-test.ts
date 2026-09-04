// Neutral JVM descriptor parsing shared by source-language and JNI adapters.

import {
  parseJVMDescriptorList,
  parseJVMMethod,
  parseJVMType,
} from "../src/semantics/JVMDescriptors.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const array = parseJVMType("[[Ljava/lang/String;", {
  validateInternalNames: true,
});
assert(
  "array descriptors expose neutral component facts",
  array?.tag === "L" && array.dimensions === 2 &&
    array.internalName === "java/lang/String" && array.parameterUnits === 1,
);

const method = parseJVMMethod("(IJD[Ljava/lang/Object;)V", {
  validateInternalNames: true,
});
assert(
  "method descriptors retain parameter widths and void results",
  method?.parameters.map((type) => type.parameterUnits).join(",") ===
      "1,2,2,1" && method.result.tag === "V",
);

assert(
  "descriptor lists reject partial input",
  parseJVMDescriptorList("ILjava/lang/String;")?.length === 2 &&
    parseJVMDescriptorList("ILjava/lang/String") === undefined,
);
assert(
  "lenient descriptor lists preserve unknown Dalvik metadata tags",
  parseJVMDescriptorList("QI", { allowUnknownTags: true })?.map((type) =>
    type.descriptor
  ).join(",") === "Q,I",
);
assert(
  "strict JVM methods reject void parameters and malformed class names",
  parseJVMMethod("(V)V") === undefined &&
    parseJVMMethod("(Ljava.lang.String;)V", {
        validateInternalNames: true,
      }) === undefined,
);
assert(
  "array depth limits are configurable",
  parseJVMType("[[I", { maxArrayDimensions: 2 }) !== undefined &&
    parseJVMType("[[[I", { maxArrayDimensions: 2 }) === undefined,
);
