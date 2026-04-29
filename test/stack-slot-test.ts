// test/stack-slot-test.ts
// Focused tests for stack slot identity and store-slot recovery.

import {
  AssignExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import {
  stackSlotFromBaseOffset,
  StackSlotNameMap,
  stackStoreSlotFromInstruction,
} from "../src/structurer/StackSlot.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) {
    throw new Error(`FAIL ${name}`);
  }
  console.log(`PASS ${name}`);
}

const slots = new StackSlotNameMap();
const x29Slot = stackSlotFromBaseOffset("x29", -16);
const fpSlot = stackSlotFromBaseOffset("fp", -16);
assert("frame aliases canonicalize", !!x29Slot && !!fpSlot);
slots.setSlot(x29Slot!, "local_10h");
assert(
  "x29 slot resolves through fp alias",
  slots.getSlot(fpSlot!) === "local_10h",
);

const stackSlot = stackSlotFromBaseOffset("sp", 16);
const frameSlot = stackSlotFromBaseOffset("fp", -16);
assert(
  "opposite-sign stack/frame slots are distinct",
  !!stackSlot && !!frameSlot,
);
const distinct = new StackSlotNameMap();
distinct.setSlot(frameSlot!, "frame_local");
assert(
  "no absolute-offset aliasing",
  distinct.getSlot(stackSlot!) === undefined,
);

const x8 = new IRRegister("x8", 64);
const sp = new IRRegister("sp", 64);
const badExprSlot = new IRMemoryRef(x8, 0, undefined, 1, 64);
const realStoreSlot = new IRMemoryRef(sp, 0, undefined, 1, 64);
const strInst = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.Assign,
  [x8, realStoreSlot],
  new AssignExpression(
    new MemoryExpression(badExprSlot),
    new RegisterExpression(x8),
  ),
  undefined,
  "str",
);
const recovered = stackStoreSlotFromInstruction(strInst);
assert("arm str recovers memory operand slot", recovered?.base === "sp");
assert("arm str recovers memory operand offset", recovered?.offset === 0);

const bracketedStrInst = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Assign,
  [x8, new IRRegister("[sp]", 64)],
  new AssignExpression(
    new MemoryExpression(badExprSlot),
    new RegisterExpression(x8),
  ),
  undefined,
  "str",
);
const bracketed = stackStoreSlotFromInstruction(bracketedStrInst);
assert("arm str recovers bracketed stack register", bracketed?.base === "sp");
assert(
  "arm str bracketed stack offset defaults to zero",
  bracketed?.offset === 0,
);
