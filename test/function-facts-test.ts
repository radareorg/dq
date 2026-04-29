// test/function-facts-test.ts
// Focused tests for radare2 variable metadata import.

import {
  buildLocalVarFacts,
  typeInfoFromR2,
} from "../src/analysis/FunctionFacts.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { LocalVarMapper } from "../src/structurer/LocalVarMapper.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const vars = [
  { name: "argc", kind: "reg", type: "signed int", ref: "x0" },
  { name: "argv", kind: "reg", type: "char **", ref: "x1" },
  {
    name: "var_0h",
    kind: "var",
    type: "int64_t",
    ref: { base: "sp", offset: 0 },
  },
  {
    name: "saved_arg",
    kind: "arg",
    type: "char *",
    ref: { base: "bp", offset: 8 },
  },
];

const facts = buildLocalVarFacts(vars);
assert("imports all afvj variables", facts.length === 4);

const argc = facts.find((fact) => fact.name === "argc");
assert("reg kind becomes argument fact", argc?.kind === "arg");
assert(
  "register argument storage is preserved",
  argc?.storage.kind === "register" && argc.storage.register === "x0",
);

const local = facts.find((fact) => fact.name === "var_0h");
assert("stack local storage is preserved", local?.storage.kind === "stack");
assert(
  "stack local uses canonical stack role",
  local?.storage.kind === "stack" && local.storage.baseRole === "stack",
);

const savedArg = facts.find((fact) => fact.name === "saved_arg");
assert(
  "frame arg storage is canonicalized",
  savedArg?.storage.kind === "stack" &&
    savedArg.storage.base === "rbp" &&
    savedArg.storage.baseRole === "frame",
);

const charPtrPtr = typeInfoFromR2("char **");
assert("pointer type is parsed", charPtrPtr?.isPointer === true);
assert(
  "nested pointer type is parsed",
  charPtrPtr?.underlyingType?.isPointer === true,
);

const fn = new IRFunction("f", 0x1000, TypeInfo.integer(32));
fn.localVarFacts = facts;
const localMap = new LocalVarMapper().buildLocalVarMap(fn);
assert(
  "local var mapper uses imported stack local",
  localMap.get("stack:sp:0") === "var_0h",
);
assert(
  "local var mapper uses imported stack argument",
  localMap.get("frame:rbp:8") === "saved_arg",
);
