// Only auto-named ABI-width parameters are weak type facts. A user/debug
// signature such as `int64_t count` remains authoritative even in x0.

import { isAbiWidthFallbackParameter } from "../src/analysis/TypeProvenance.ts";
import { TypeInfo } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const registerBitWidth = (name: string): number => name === "x0" ? 64 : 32;

assert(
  "auto argN register-width type is weak",
  isAbiWidthFallbackParameter(
    { name: "arg1", type: TypeInfo.integer(64), ref: "x0" },
    registerBitWidth,
  ),
);
assert(
  "named register-width parameter remains authoritative",
  !isAbiWidthFallbackParameter(
    { name: "count", type: TypeInfo.integer(64), ref: "x0" },
    registerBitWidth,
  ),
);
