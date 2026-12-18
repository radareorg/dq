import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { objectiveCMessageSendInfo } from "./ObjectiveCMessage.ts";
import {
  type ObjectiveCSignature,
  objectiveCSignature,
} from "./ObjectiveCSignature.ts";

export interface Arm64ObjectiveCDispatch {
  selector: string;
  signature?: ObjectiveCSignature;
  unresolved: boolean;
  floatConstants: Map<string, number>;
}

function overlaps(reg: string, other: string) {
  if (reg === other) return true;
  if (/^[xw]\d+$/.test(reg)) {
    return /^[xw]\d+$/.test(other) && reg.slice(1) === other.slice(1);
  }
  return /^[ds]\d+$/.test(reg) && /^[vqdsbh]\d+[hl]?$/.test(other) &&
    reg.slice(1) === other.slice(1).replace(/[hl]$/, "");
}

/** Last local definition, -1 for block input, undefined across a barrier. */
function definition(block: IRInstruction[], before: number, reg: string) {
  for (let i = before - 1; i >= 0; i--) {
    const inst = block[i];
    if (
      inst.isCall() || inst.isJump() || inst.isReturn() ||
      inst.unlifted?.length || instructionHasStateBarrier(inst)
    ) return;
    if (
      instructionExprs(inst).some((e) =>
        e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
        overlaps(reg, e.dst.register.name)
      )
    ) return i;
    const dest = inst.operands[0];
    if (
      dest instanceof IRRegister && overlaps(reg, dest.name) &&
      !/^(?:st|cmp|tst)/.test(inst.mnemonic ?? "")
    ) return i;
  }
  return -1;
}

function loadedSlot(
  block: IRInstruction[],
  before: number,
  reg: string,
): number | undefined {
  const pos = definition(block, before, reg);
  if (pos === undefined || pos < 0) return;
  const load = block[pos];
  const [dest, mem] = load.operands;
  if (
    load.mnemonic !== "ldr" || !(dest instanceof IRRegister) ||
    dest.name !== reg ||
    !(mem instanceof IRMemoryRef) || !mem.base || mem.index ||
    load.operands.length !== 2
  ) return;
  const page = definition(block, pos, mem.base.name);
  if (page === undefined || page < 0) return;
  const adr = block[page];
  const [base, address] = adr.operands;
  if (
    adr.mnemonic !== "adrp" || !(base instanceof IRRegister) ||
    base.name !== mem.base.name ||
    !(address instanceof IRConstant)
  ) return;
  return Number(address.value) + (mem.offset ?? 0);
}

/** Attach a message-specific ABI before propagation obscures the selector
 * load and the two independent argument banks. */
export function recoverArm64ObjectiveC(
  fn: IRFunction,
  r2: Pick<
    Radare2Interface,
    "getNameAt" | "getObjCMethodEncoding" | "getObjCSelectorAt"
  >,
  exact: boolean,
) {
  for (const bb of fn.basicBlocks.values()) {
    const block = bb.instructions;
    for (const [index, inst] of block.entries()) {
      const tail = inst.opcode === IROpcode.Jmp && inst.mnemonic === "b" &&
        inst.jump !== undefined &&
        !fn.basicBlocks.has(inst.jump);
      if (!inst.isCall() && !tail) continue;
      const target = inst.callTarget ??
        (tail ? r2.getNameAt?.(inst.jump!) : undefined);
      if (!target?.includes("msgSend")) continue;
      const info = objectiveCMessageSendInfo(target);
      if (!info || info.isStret || info.isSuper) continue;
      if (tail) {
        inst.tailCall = true;
        inst.callTarget = target;
        inst.callTargetAddr = inst.jump;
      }
      const slot = info.embeddedSelector
        ? undefined
        : loadedSlot(block, index, "x1");
      const selector = info.embeddedSelector ??
        (slot !== undefined ? r2.getObjCSelectorAt?.(slot) : undefined);
      if (!selector) continue;
      const encoding = r2.getObjCMethodEncoding?.(selector);
      const signature = encoding
        ? objectiveCSignature(selector, encoding)
        : undefined;
      const floatConstants = new Map<string, number>();
      const dispatch: Arm64ObjectiveCDispatch = {
        selector,
        signature,
        floatConstants,
        unresolved: encoding !== undefined && !signature,
      };
      inst.objcDispatch = dispatch;
      const entry = bb === fn.entryBlock && !bb.predecessors.size;
      if (
        !exact && entry &&
        !fn.receiver && definition(block, index, "x0") === -1 &&
        fn.args.every((a) =>
          typeof a.ref === "string" && !overlaps("x0", a.ref) &&
          a.name !== "receiver"
        )
      ) {
        fn.args.unshift({
          name: "receiver",
          type: new TypeInfo(
            "void *",
            64,
            true,
            false,
            undefined,
            new TypeInfo("void", 0),
          ),
          ref: "x0",
        });
      }
      if (!signature) continue;
      const { parameters, result } = signature;
      for (const { register, type } of parameters) {
        if (register.startsWith("x")) continue;
        const pos = definition(block, index, register);
        if (pos === -1 && entry) {
          if (fn.args.some((a) => a.ref === register)) continue;
          // A typed tail send consumes an unchanged scalar lane even though
          // no preceding instruction reads it as a source operand.
          const name = "scalar" + register.slice(1);
          if (
            tail && !exact &&
            fn.args.every((a) =>
              typeof a.ref === "string" && !overlaps(register, a.ref) &&
              a.name !== name
            )
          ) {
            fn.args.push({ name, ref: register, type });
            continue;
          }
        }
        const move = pos !== undefined && pos >= 0 ? block[pos] : undefined;
        const [dst, src] = move?.operands ?? [];
        if (
          move?.mnemonic === "fmov" && dst instanceof IRRegister &&
          dst.name === register &&
          src instanceof IRConstant && Number.isFinite(src.value)
        ) {
          floatConstants.set(register, Number(src.value));
        } else if (
          !(move?.mnemonic === "fmov" && dst instanceof IRRegister &&
            dst.name === register &&
            src instanceof IRRegister && src.name[0] === register[0] &&
            definition(block, index, src.name) === -1)
        ) {
          dispatch.unresolved = true;
        }
      }
      const returnRegister = result.name === "void"
        ? undefined
        : result.name === "double"
        ? "d0"
        : result.name === "float"
        ? "s0"
        : "x0";
      inst.callStorage = {
        ...inst.callStorage,
        argumentRegisters: [
          "x0",
          ...(info.embeddedSelector ? [] : ["x1"]),
          ...parameters.map((p) => p.register),
        ],
        returnRegister,
      };
      if (
        !exact && !fn.returnType && fn.basicBlocks.size === 1 &&
        (tail ||
          block.at(-1)?.isReturn() &&
            block.slice(index + 1, -1).every((op) =>
              /^(?:ldp (?:x29|fp), (?:x30|lr), \[|add sp, sp, |autibsp$)/.test(
                op.disasm ?? "",
              )
            ))
      ) {
        fn.returnType = result;
        fn.returnRegister = returnRegister;
      }
    }
  }
}
