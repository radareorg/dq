// C++ facts must survive the r2 instruction -> IR -> callsite boundary.

import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { IRInstruction, IROpcode } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const method = {
  addr: 0x2000,
  signature: "Rectangle::area(int) const",
  name: "area",
  qualifiedName: "Rectangle::area",
  owner: "Rectangle",
  parameterTypes: ["int"],
  flags: ["virtual", "const"],
  isConstructor: false,
  isDestructor: false,
  isConst: true,
  isStatic: false,
  isVirtual: true,
};
const r2: any = {
  getCPlusPlusFunctionAt: (addr: number) =>
    addr === 0x2000 ? method : undefined,
  getNameAt: (addr: number) =>
    addr === 0x2000 ? "sym.Rectangle.area" : undefined,
};
const builder = new IRBuilder(r2, "cpp") as any;

const current = new IRInstruction(0x1000, 0x1004, IROpcode.Call, []);
builder.attachCallTarget(current, { jump: 0x2000 });
assert(
  "current agfj jump targets retain exact C++ callees",
  current.callTargetAddr === 0x2000 &&
    current.callTarget === "Rectangle::area",
);

const legacy = new IRInstruction(0x1100, 0x1104, IROpcode.Call, []);
builder.attachCallTarget(legacy, {
  refs: [{ type: "CALL", addr: 0x2000 }],
});
assert(
  "older r2 CALL refs remain supported",
  legacy.callTargetAddr === 0x2000 && legacy.callTarget === "Rectangle::area",
);

const indirect = new IRInstruction(0x1200, 0x1204, IROpcode.Call, []);
builder.attachCallTarget(indirect, {});
assert(
  "indirect calls are not assigned a guessed direct target",
  indirect.callTargetAddr === undefined && indirect.callTarget === undefined,
);

console.log("cplusplus-ir: all assertions passed");
