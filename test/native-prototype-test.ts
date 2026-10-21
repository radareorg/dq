import { nativeSourcePrototype } from "../src/r2/NativePrototype.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
function parse(name: string, signature: string, extra = {}) {
  return nativeSourcePrototype({
    addr: 4096,
    file: "fixture.c",
    name,
    signature,
    ...extra,
  }, 4096);
}
const block = parse(
  "dbg.apply_block",
  "long dbg.apply_block (LongTransform transform, long value);",
);
assert(
  "address-bound source prototype preserves optimized-away block parameter",
  block?.args[0].name === "transform" &&
    block.args[0].type === "LongTransform" && block.ret === "long",
);
const method = "dbg.AddCapture::operator()(long) const";
const cpp = parse(
  method,
  `long ${method} (AddCapture const *this, long value);`,
);
assert(
  "C++ operator punctuation does not change prototype association",
  cpp?.args[0].type === "AddCapture const *" && cpp.args[1].name === "value",
);
const pointer = parse(
  "dbg.apply",
  "long dbg.apply (long (*transform)(long), long value);",
);
assert(
  "inline callback declarators retain their actual signature",
  pointer?.args[0].name === "transform" &&
    pointer.args[0].type === "long (*)(long)",
);
assert(
  "different address cannot borrow a signature",
  parse("dbg.apply", "long dbg.apply (long value);", { addr: 8192 }) ===
    undefined,
);
assert(
  "unrelated source name cannot borrow a signature",
  parse("dbg.other", "long dbg.apply (long value);") === undefined,
);
assert(
  "missing source provenance remains unknown",
  parse("dbg.apply", "long dbg.apply (long value);", { file: undefined }) ===
    undefined,
);
assert(
  "empty C parameter list remains unknown",
  parse("dbg.apply", "long dbg.apply ();") === undefined,
);
assert(
  "variadic and unsupported array declarators remain raw",
  parse("dbg.apply", "long dbg.apply (long value, ...);") === undefined &&
    parse("dbg.apply", "long dbg.apply (int values[4]);") === undefined,
);

const { nativePrototypeGprTypes } = await import(
  "../src/r2/NativePrototype.ts"
);
const aliases = new Map([["LongTransform", "BlockHeader *"], ["gint", "int"], [
  "gpointer",
  "void *",
]]);
const supported = (signature: string) => {
  const prototype = parse("dbg.apply", signature);
  return !!prototype &&
    nativePrototypeGprTypes(
      prototype,
      64,
      (name) => aliases.get(name),
      () => undefined,
    );
};
assert(
  "known block alias and integer parameters have native GPR slots",
  supported("long dbg.apply (LongTransform transform, long value);"),
);
assert(
  "Vala aliases retain distinct code/context integer ABI slots",
  supported(
    "gint dbg.apply (LongTransform transform, gpointer target, gint value);",
  ),
);
assert(
  "floating and aggregate signatures do not guess GPR placement",
  !supported("double dbg.apply (LongTransform transform, double value);") &&
    !supported("Record dbg.apply (Record value);"),
);
assert(
  "cyclic source typedefs remain unknown",
  (() => {
    aliases.set("Cycle", "Cycle");
    return !supported("long dbg.apply (Cycle value);");
  })(),
);
const trailing = parse(
  "dbg.apply",
  "long dbg.apply (long (*)(long) transform, long value);",
);
assert(
  "r2 callback names after declarators retain exact source signature",
  trailing?.args[0].name === "transform" &&
    trailing.args[0].type === "long (*)(long)",
);
assert(
  "nested callable returns do not claim an unsupported C return declarator",
  !nativePrototypeGprTypes(
    { name: "factory", ret: "long (*)(long)", args: [] },
    64,
    () => undefined,
    () => undefined,
  ),
);
