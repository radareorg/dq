import { fortifiedCall } from "../src/semantics/Fortify.ts";

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

assert(
  "fortified wrappers become the plain call without their extra slots",
  JSON.stringify(fortifiedCall("sym.imp.__memcpy_chk", [1, 2, 3, 4])) ===
    JSON.stringify({ name: "memcpy", args: [1, 2, 3] }),
);
let ok = true;
for (const name of ["method.Foo.toString", "constructor", "valueOf", "hasOwnProperty"]) {
  try {
    ok &&= fortifiedCall(name, [1]) === undefined;
  } catch {
    ok = false;
  }
}
assert("methods named like Object.prototype members are left alone", ok);
