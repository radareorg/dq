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
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import {
  type ObjectiveCSignature,
  objectiveCSignature,
} from "./ObjectiveCSignature.ts";

export interface Arm64ObjectiveCDispatch {
  selector: string;
  signature?: ObjectiveCSignature;
  unresolved: boolean;
  floatConstants: Map<string, number>;
  superSetup?: number[];
}

type Runtime = Pick<
  Radare2Interface,
  | "getNameAt"
  | "getObjCMethodEncoding"
  | "getObjCSelectorAt"
  | "getObjCMethodAt"
  | "isObjCSuperRef"
  | "getMangledNames"
>;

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

/** objc_msgSendSuper2 takes &{ self, currentClass }. Only a local pair
 * store to the very slot passed in x0 proves both fields together. */
function superSetup(
  fn: IRFunction,
  before: number,
  r2: Runtime,
): number[] | undefined {
  const block = fn.entryBlock.instructions;
  const at = definition(block, before, "x0");
  if (at === undefined || at < 0) return;
  const reg = (op: unknown, name: string) =>
    op instanceof IRRegister && op.name === name;
  const address = block[at];
  if (
    address.mnemonic !== "mov" || !reg(address.operands[0], "x0") ||
    !reg(address.operands[1], "sp")
  ) return;
  let pair = before - 1;
  while (pair >= 0 && block[pair].mnemonic !== "stp") {
    const op = block[pair--];
    if (
      !/^(?:adrp|ldr|mov|fmov)$/.test(op.mnemonic ?? "") ||
      op.unlifted?.length ||
      instructionHasStateBarrier(op) || reg(op.operands[0], "sp") ||
      op.operands.length !== 2 || op.disasm?.includes("!")
    ) return;
  }
  if (pair < 0 || pair >= at) return;
  const store = block[pair];
  const [self, cls, mem] = store.operands;
  if (
    !(self instanceof IRRegister) || !(cls instanceof IRRegister) ||
    !/^x\d+$/.test(self.name) || !/^x\d+$/.test(cls.name) ||
    !(mem instanceof IRMemoryRef) || !reg(mem.base, "sp") || mem.index ||
    mem.offset ||
    store.operands.length !== 3 || store.unlifted?.length ||
    store.disasm?.includes("!")
  ) return;
  const owner = r2.getObjCMethodAt?.(fn.addr);
  if (!owner) return;
  const setup = [store.addr, address.addr];
  // Hide only the matched stack restoration after the final send. Other
  // stack users and unmatched adjustments retain their ordinary effects.
  const first = block[0], last = block.at(-2);
  const size = first.operands[2], restored = last?.operands[2];
  if (
    first.mnemonic === "sub" && last?.mnemonic === "add" &&
    block.at(-1)?.isReturn() &&
    [first, last].every((op) =>
      reg(op.operands[0], "sp") && reg(op.operands[1], "sp")
    ) &&
    size instanceof IRConstant && restored instanceof IRConstant &&
    size.value === restored.value &&
    Number(size.value) >= 16 &&
    block.slice(before + 1, -2).every((op) =>
      op.mnemonic === "ldp" && !op.disasm?.includes("!") &&
      op.operands.length === 3
    )
  ) {
    setup.push(last.addr);
  }
  let limit = pair;
  if (cls.name === "x0") {
    // Swift materializes the class through its metadata accessor. A shared
    // or indirect accessor does not identify a unique enclosing class.
    const accessor = block[--limit];
    if (
      !accessor?.isCall() || accessor.conditionalCall ||
      accessor.callTargetAddr === undefined ||
      !/^x(?:19|2[0-8])$/.test(self.name)
    ) return;
    const names = r2.getMangledNames?.(accessor.callTargetAddr);
    const symbol = names?.length === 1 ? swiftSymbolInfo(names[0]) : undefined;
    if (
      symbol?.kind !== "metadataAccessor" || symbol.wrappers.length ||
      symbol.path.slice(0, -1).join(".") !== owner.owner
    ) return;
    setup.push(accessor.addr);
  } else {
    const slot = loadedSlot(block, pair, cls.name);
    if (
      owner.lang !== "objc" || slot === undefined ||
      !r2.isObjCSuperRef?.(slot, owner.classAddress)
    ) return;
  }
  const source = owner.lang === "swift" ? "x20" : "x0";
  const copy = definition(block, limit, self.name);
  if (self.name === source) return copy === -1 ? setup : undefined;
  if (
    copy === undefined || copy < 0 || block[copy].mnemonic !== "mov" ||
    !reg(block[copy].operands[0], self.name) ||
    !reg(block[copy].operands[1], source) ||
    definition(block, copy, source) !== -1
  ) return;
  return setup;
}

/** Attach a message-specific ABI before propagation obscures the selector
 * load and the two independent argument banks. */
export function recoverArm64ObjectiveC(
  fn: IRFunction,
  r2: Runtime,
  exact: boolean,
  explicitResult?: string,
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
      if (!info || info.isStret) continue;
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
      if (info.isSuper) {
        if (
          entry && !info.embeddedSelector &&
          info.runtimeName === "objc_msgSendSuper2"
        ) {
          dispatch.superSetup = superSetup(fn, index, r2);
        }
        if (!dispatch.superSetup) dispatch.unresolved = true;
      }
      if (
        !info.isSuper && !exact && entry &&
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
      // Re-reading a saved float prototype supplies the type but afcrj
      // still reports the convention's integer default. Keep the matching
      // scalar bank unless an explicit register was supplied as well.
      const matchingFloat =
        (returnRegister === "s0" || returnRegister === "d0") &&
        fn.returnType?.name === result.name &&
        fn.callingConvention?.name === "arm64";
      if (
        !explicitResult && ((!exact && !fn.returnType) || matchingFloat) &&
        fn.basicBlocks.size === 1 &&
        (tail ||
          block.at(-1)?.isReturn() &&
            block.slice(index + 1, -1).every((op) =>
              /^(?:ldp (?:x29|fp), (?:x30|lr), \[|add sp, sp, |autibsp$)/.test(
                op.disasm ?? "",
              )
            ))
      ) {
        fn.returnType ??= result;
        fn.returnRegister = returnRegister;
      }
    }
  }
}
