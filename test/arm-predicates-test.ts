import { captureArmComparisons } from "../src/semantics/ArmPredicates.ts";
import {
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
function sample(
  mnemonic: string,
  code: string,
  intervening: string,
  right = false,
) {
  const b = new IRBasicBlock(0);
  const compare = new IRInstruction(
    0,
    4,
    IROpcode.Cmp,
    [
      new IRRegister(right ? "w8" : "w9", 32),
      right
        ? new IRRegister("w9", 32)
        : new IRConstant(mnemonic === "cmn" ? 900 : 0, 32),
    ],
    undefined,
    undefined,
    mnemonic,
  );
  b.addInstruction(compare);
  b.addInstruction(
    new IRInstruction(
      4,
      8,
      IROpcode.Mov,
      [new IRRegister("x9", 64)],
      undefined,
      undefined,
      intervening,
    ),
  );
  const use = new IRInstruction(
    8,
    12,
    IROpcode.Cmov,
    [],
    undefined,
    undefined,
    "cinc",
  );
  (use as any).condCode = code;
  b.addInstruction(use);
  captureArmComparisons(b);
  if (Boolean(compare.sourceStatement) !== Boolean(use.sourceCondition)) {
    throw Error("unpaired predicate");
  }
  return compare.sourceStatement?.toString();
}
if (!sample("cmp", "ne", "mov")?.includes("w9 != 0")) {
  throw Error("clobbered alias");
}
if (!sample("cmn", "lo", "ldr")?.includes("4294966396")) {
  throw Error("carry threshold");
}
if (sample("cmp", "ne", "adds") || sample("cmp", "ge", "mov")) {
  throw Error("unsupported predicate");
}

if (!sample("cmp", "lo", "mov", true)?.includes("w9")) {
  throw Error("clobbered right operand");
}
