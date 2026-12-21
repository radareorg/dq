import { NO_FUNCTION_ATTRIBUTES } from "../src/analysis/FunctionAttributes.ts";
import {
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IROpcode,
  IRRegister,
} from "../src/ir/IR.ts";
import { recoverSwiftGetterPairs } from "../src/semantics/SwiftGetters.ts";
const reg = (name: string) => new IRRegister(name, name[0] === "w" ? 32 : 64),
  imm = (value: number) => new IRConstant(value, 32);
function recover(saved: string, tag: string, cleanup: boolean, slot?: number) {
  const b = new IRBasicBlock(0);
  const call = new IRInstruction(0, 4, IROpcode.Call);
  call.callTargetAddr = 0x1000;
  if (slot !== undefined) {
    call.callSummary = {
      address: 0x1000,
      name: "stub",
      attributes: NO_FUNCTION_ATTRIBUTES,
      variadic: false,
      doesNotReturn: false,
      forwardTarget: { name: "hour.getter", slot, chain: [0x1000] },
    };
  }
  b.addInstruction(call);
  if (saved !== "x0") {
    b.addInstruction(
      new IRInstruction(
        4,
        8,
        IROpcode.Assign,
        [reg(saved), reg("x0")],
        undefined,
        undefined,
        "mov",
      ),
    );
  }
  b.addInstruction(
    new IRInstruction(
      8,
      12,
      IROpcode.Assign,
      [reg(tag), reg("w1"), imm(255)],
      undefined,
      undefined,
      "and",
    ),
  );
  if (cleanup) b.addInstruction(new IRInstruction(12, 16, IROpcode.Call));
  b.addInstruction(
    new IRInstruction(
      16,
      20,
      IROpcode.Cmp,
      [reg(tag), imm(1)],
      undefined,
      undefined,
      "cmp",
    ),
  );
  const select = new IRInstruction(
    20,
    24,
    IROpcode.Cmov,
    [reg("x8"), reg("xzr"), reg(saved)],
    undefined,
    undefined,
    "csel",
  );
  (select as any).condCode = "eq";
  b.addInstruction(select);
  recoverSwiftGetterPairs(
    b,
    () =>
      slot === undefined
        ? "$s10Foundation14DateComponentsV4hourSiSgvg"
        : undefined,
    (address) =>
      address === 0x2000
        ? "reloc.$s10Foundation14DateComponentsV4hourSiSgvg"
        : undefined,
  );
  if (!!call.sourceStatement !== !!select.sourceStatement) {
    throw Error("unpaired result");
  }
  return call.sourceStatement?.toString();
}
if (
  !recover("x0", "w8", false)?.includes("hour.getter()") ||
  !recover("x20", "w22", true)
) throw Error("getter did not reach select");
if (recover("x0", "w22", true) || recover("x20", "w8", true)) {
  throw Error("clobbered pair crossed a call");
}
if (!recover("x0", "w8", false, 0x2000) || recover("x0", "w8", false, 0x2008)) {
  throw Error("a thunk needs the getter signature at its exact slot");
}
