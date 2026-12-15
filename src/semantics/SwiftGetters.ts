import {
  AbiProjectionExpr,
  AssignmentNode,
  BlockNode,
  CallExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  IRInstruction,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";

const reg = (i: IRInstruction | undefined, k: number) => {
  const op = i?.operands[k];
  return op instanceof IRRegister ? op.name : undefined;
};
const imm = (i: IRInstruction | undefined, k: number) => {
  const op = i?.operands[k];
  return op instanceof IRConstant ? Number(op.value) : undefined;
};

// Optional integer getter followed by a zero default. The tag and payload
// may be saved separately before a cleanup call. Materialize one getter at
// its real address so the tag test cannot be moved ahead of the call.
export function recoverSwiftGetterPairs(
  block: IRBasicBlock,
  symbol: (addr: number) => string | undefined,
  relocation?: (slot: number) => string | undefined,
): void {
  const list = block.instructions;
  for (const [i, call] of list.entries()) {
    if (
      !call.isCall() || call.callTargetAddr === undefined ||
      call.sourceStatement || call.conditionalCall || call.tailCall
    ) continue;
    let j = i + 1;
    let payload = "x0";
    if (list[j]?.mnemonic === "mov" && reg(list[j], 1) === "x0") {
      payload = reg(list[j++], 0) ?? "";
    }
    const mask = list[j++], tag = reg(mask, 0);
    if (
      !tag || !/^w\d+$/.test(tag) || mask.mnemonic !== "and" ||
      reg(mask, 1) !== "w1" || imm(mask, 2) !== 255 ||
      !/^x\d+$/.test(payload) || tag.slice(1) === payload.slice(1)
    ) continue;
    // A stripped caller may retain the imported getter's exact signature
    // only in the slot a proven transparent thunk forwards through.
    const forward = call.callSummary?.forwardTarget;
    const target = forward?.slot !== undefined
      ? relocation?.(forward.slot)?.replace(/^reloc\./, "")
      : symbol(forward?.address ?? call.callTargetAddr);
    const info = swiftSymbolInfo(target);
    if (
      info?.kind !== "getter" || info.result !== "Int?" || info.params.length ||
      info.isAsync || info.throws || info.wrappers.length
    ) continue;
    while (j < i + 10 && j < list.length) {
      const next = list[j];
      if (next.unlifted?.length || instructionHasStateBarrier(next)) break;
      if (next.isCall()) {
        if (![payload, tag].every((r) => /^[xw](19|2[0-8])$/.test(r))) break;
      } else {
        const dst = reg(next, 0);
        if (
          !/^(mov|ldr|ldur)$/.test(next.mnemonic ?? "") || !dst ||
          [payload, tag].some((r) => r.slice(1) === dst.slice(1))
        ) break;
      }
      j++;
    }
    const cmp = list[j], select = list[j + 1], dst = reg(select, 0);
    if (
      cmp?.mnemonic !== "cmp" || reg(cmp, 0) !== tag || imm(cmp, 1) !== 1 ||
      !dst || select?.mnemonic !== "csel" || select.sourceStatement ||
      (select as any).condCode !== "eq" || reg(select, 1) !== "xzr" ||
      reg(select, 2) !== payload
    ) continue;
    const range: [number, number] = [call.addr, call.endAddr];
    const type = new TypeInfo(info.result, 72);
    const property = info.path.at(-2);
    const name =
      (property && /^[a-zA-Z_]\w*$/.test(property) ? property : "value") + "_" +
      call.addr.toString(16);
    const value = new CallExpr(range, info.path.join("."), [], type);
    value.targetAddr = call.callTargetAddr;
    const part = (word: number) =>
      new AbiProjectionExpr(
        range,
        new VarRefExpr(range, name, type),
        word,
        info.result!,
        undefined,
        "optional",
      );
    call.sourceStatement = new BlockNode(range, [
      new VariableDeclNode(range, name, type as any, value),
      new AssignmentNode(range, new VarRefExpr(range, "x0"), part(0)),
      new AssignmentNode(range, new VarRefExpr(range, "w1"), part(1)),
    ]);
    select.sourceStatement = new AssignmentNode(
      [select.addr, select.endAddr],
      new VarRefExpr(range, dst),
      part(0),
    );
  }
}
