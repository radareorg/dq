import { splitTopLevel } from "../src/utils/DelimitedText.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

assert(
  "top-level splitting ignores nested language delimiters",
  splitTopLevel(
    "Map<Key, List<Value>>, void (*)(int, int), Array[Tuple<A, B>]",
  ).join("|") ===
    "Map<Key, List<Value>>|void (*)(int, int)|Array[Tuple<A, B>]",
);
assert(
  "top-level splitting preserves Dalvik register lists",
  splitTopLevel("{v0, v1, v2}, Lexample/Foo;.method.run(I)V").join("|") ===
    "{v0, v1, v2}|Lexample/Foo;.method.run(I)V",
);
assert(
  "top-level splitting trims and drops empty fields",
  splitTopLevel(" first, , second, ").join("|") === "first|second",
);
