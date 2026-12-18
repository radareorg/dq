// Decode Objective-C runtime dispatch calls into a language-neutral message.
// Renderers can share the ABI/name recognition while choosing their own
// spelling (`[receiver selector:arg]`, `receiver.selector(arg)`, ...).

import {
  AstKind,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  instructionHasStateBarrier,
  IRInstruction,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { normalizeObjectiveCRuntimeName } from "./ObjectiveCRuntime.ts";
import { normalizeRuntimeSymbolName } from "./RuntimeSymbol.ts";

export { normalizeObjectiveCRuntimeName } from "./ObjectiveCRuntime.ts";

const MESSAGE_SEND_NAMES = new Set([
  "objc_msgSend",
  "objc_msgSend_fpret",
  "objc_msgSend_fp2ret",
  "objc_msgSend_noarg",
  "objc_msgSendSuper",
  "objc_msgSendSuper2",
  "objc_msgSend_stret",
  "objc_msgSendSuper_stret",
  "objc_msgSendSuper2_stret",
  "objc_msgSend_fixup",
  "objc_msgSend_fpret_fixup",
  "objc_msgSendSuper_fixup",
  "objc_msgSendSuper2_fixup",
  "objc_msgSend_stret_fixup",
  "objc_msgSendSuper_stret_fixup",
  "objc_msgSendSuper2_stret_fixup",
]);

export interface ObjectiveCMessage {
  runtimeName: string;
  receiver: ExprNode;
  selector: string;
  selectorParts: string[];
  args: ExprNode[];
  isSuper: boolean;
  complete: boolean;
  /** ABI call-argument count needed to spell every selector component. */
  requiredCallArgs: number;
}

export interface ObjectiveCMessageSendInfo {
  runtimeName: string;
  embeddedSelector?: string;
  isSuper: boolean;
  isStret: boolean;
}

export function isObjectiveCMessageSend(name: string): boolean {
  return objectiveCMessageSendInfo(name) !== undefined;
}

/**
 * Recognize classic runtime functions and modern Apple selector stubs such as
 * `_objc_msgSend$setObject:forKey:` (r2 commonly spells `$` as `_`).
 */
export function objectiveCMessageSendInfo(
  name: string,
): ObjectiveCMessageSendInfo | undefined {
  const normalized = normalizeObjectiveCRuntimeName(name);
  if (MESSAGE_SEND_NAMES.has(normalized)) {
    return {
      runtimeName: normalized,
      isSuper: normalized.includes("Super"),
      isStret: normalized.includes("_stret"),
    };
  }

  for (
    const base of ["objc_msgSendSuper2", "objc_msgSendSuper", "objc_msgSend"]
  ) {
    for (const separator of ["$", "_"]) {
      const prefix = base + separator;
      if (!normalized.startsWith(prefix)) continue;
      const selector = validSelector(normalized.slice(prefix.length));
      if (!selector) continue;
      return {
        runtimeName: base,
        embeddedSelector: selector,
        isSuper: base.includes("Super"),
        isStret: false,
      };
    }
  }
  return undefined;
}

/**
 * Number of leading ABI arguments needed to discover the selector. Struct-
 * return variants on some ABIs put a hidden result pointer before receiver.
 */
export function objectiveCMessageProbeArgumentCount(name: string): number {
  const info = objectiveCMessageSendInfo(name);
  if (info?.embeddedSelector) return 1;
  return info?.isStret ? 3 : 2;
}

/**
 * Decode objc_msgSend-family arguments. For stret, try the hidden-result
 * layout first and fall back to the normal layout used by ABIs without a
 * leading return buffer. Extra recovered registers are deliberately ignored:
 * reaching-definition state may retain stale caller-saved values, while the
 * selector gives the authoritative fixed argument count.
 */
export function decodeObjectiveCMessage(
  call: CallExpr,
): ObjectiveCMessage | undefined {
  if (call.unresolvedObjectiveC) return;
  const info = objectiveCMessageSendInfo(call.func);
  if (!info) return undefined;
  if (info.embeddedSelector) {
    const receiver = call.args[0];
    if (!receiver) return undefined;
    const arity = countSelectorArguments(info.embeddedSelector);
    const args = call.args.slice(1, 1 + arity);
    return {
      runtimeName: info.runtimeName,
      receiver,
      selector: info.embeddedSelector,
      selectorParts: info.embeddedSelector.split(":").slice(0, arity || 1),
      args,
      isSuper: info.isSuper,
      complete: args.length === arity,
      requiredCallArgs: 1 + arity,
    };
  }

  const layouts = info.isStret
    ? [
      { receiver: 1, selector: 2, args: 3 },
      { receiver: 0, selector: 1, args: 2 },
    ]
    : [{ receiver: 0, selector: 1, args: 2 }];

  for (const layout of layouts) {
    const receiver = call.args[layout.receiver];
    const selector = objectiveCSelectorName(call.args[layout.selector]);
    if (!receiver || !selector) continue;

    const arity = countSelectorArguments(selector);
    const args = call.args.slice(layout.args, layout.args + arity);
    return {
      runtimeName: info.runtimeName,
      receiver,
      selector,
      selectorParts: selector.split(":").slice(0, arity || 1),
      args,
      isSuper: info.isSuper,
      complete: args.length === arity,
      requiredCallArgs: layout.args + arity,
    };
  }
  return undefined;
}

/** Recover a selector from a string, selector flag, or sel_registerName call. */
export function objectiveCSelectorName(
  expr: ExprNode | undefined,
): string | undefined {
  if (!expr) return undefined;
  if (expr.kind === AstKind.Const) {
    const value = (expr as ConstExpr).value;
    return typeof value === "string" ? validSelector(value) : undefined;
  }
  if (expr.kind === AstKind.VarRef) {
    return selectorFromFlag((expr as VarRefExpr).name);
  }
  if (expr.kind === AstKind.Unary) {
    return objectiveCSelectorName((expr as UnaryExpr).operand);
  }
  if (expr.kind === AstKind.Deref) {
    return objectiveCSelectorName((expr as MemExpr).expr);
  }
  if (expr.kind === AstKind.Cast) {
    return objectiveCSelectorName((expr as CastExpr).expr);
  }
  if (expr.kind === AstKind.Call) {
    const call = expr as CallExpr;
    const name = normalizeObjectiveCRuntimeName(call.func);
    if (name === "sel_registerName" || name === "sel_getUid") {
      return objectiveCSelectorName(call.args[0]);
    }
  }
  return undefined;
}

/** Class-reference expressions can be printed as the source-level class. */
export function objectiveCClassName(
  expr: ExprNode | undefined,
): string | undefined {
  if (!expr) return undefined;
  if (expr.kind === AstKind.Unary) {
    return objectiveCClassName((expr as UnaryExpr).operand);
  }
  if (expr.kind === AstKind.Deref) {
    return objectiveCClassName((expr as MemExpr).expr);
  }
  if (expr.kind === AstKind.Cast) {
    return objectiveCClassName((expr as CastExpr).expr);
  }
  if (expr.kind !== AstKind.VarRef) return undefined;

  let name = normalizeRuntimeSymbolName((expr as VarRefExpr).name);
  const runtimeClass = name.match(
    /^OBJC_(?:META)?CLASS_\$_([A-Za-z_][A-Za-z0-9_.$]*)$/,
  );
  if (runtimeClass) return runtimeClass[1];

  name = name.replace(/^objc\./, "");
  const flaggedClass = name.match(
    /^(?:class|classref|classrefs)\.([A-Za-z_][A-Za-z0-9_.$]*)$/,
  );
  return flaggedClass?.[1];
}

function selectorFromFlag(raw: string): string | undefined {
  let name = normalizeRuntimeSymbolName(raw);
  let recognized = false;

  const runtime = name.match(
    /^(?:OBJC_SELECTOR_REFERENCES?|objc_(?:selrefs?|methname))_+(.+)$/i,
  );
  if (runtime) {
    name = runtime[1];
    recognized = true;
  }

  if (/^method\./.test(name)) {
    name = name.slice(name.lastIndexOf(".") + 1);
    recognized = true;
  } else {
    const stripped = name.replace(
      /^(?:str\.(?:cstr\.)?|sel(?:ector|ref)?\.)/,
      "",
    );
    recognized = recognized || stripped !== name;
    name = stripped;
  }
  return recognized ? validSelector(name) : undefined;
}

function validSelector(value: string): string | undefined {
  // Every keyword (including an anonymous one) ends in a colon.
  return /^[A-Za-z_][A-Za-z0-9_]*(?::(?:(?:[A-Za-z_][A-Za-z0-9_]*)?:)*)?$/.test(
      value,
    )
    ? value
    : undefined;
}

function countSelectorArguments(selector: string): number {
  return (selector.match(/:/g) || []).length;
}

/** Typed UserDefaults setters use v0 in addition to the receiver and key.
 * Accept a register copy only when the scalar source survives to the call.
 */
export function objectiveCFloatSetterArgument(
  selector: string,
  block: readonly IRInstruction[],
  call: IRInstruction,
): VarRefExpr | undefined {
  const match = /^set(Double|Float):forKey:$/.exec(selector);
  if (!match) return;
  const bits = match[1] === "Double" ? 64 : 32;
  const prefix = bits === 64 ? "d" : "s";
  const index = block.indexOf(call);
  for (let i = index - 1; i >= Math.max(0, index - 6); i--) {
    const inst = block[i];
    if (
      instructionHasStateBarrier(inst) || inst.unlifted?.length ||
      !/^(?:f?mov|mov\.16b)$/.test(inst.mnemonic ?? "")
    ) return;
    const [dst, src] = inst.operands;
    if (!(dst instanceof IRRegister)) return;
    if (/^[wx]\d+$/.test(dst.name)) continue;
    if (
      !(src instanceof IRRegister) ||
      (dst.name !== "v0" && dst.name !== prefix + "0") ||
      src.name[0] !== dst.name[0] || !/^\d+$/.test(src.name.slice(1))
    ) return;
    return new VarRefExpr(
      [inst.addr, inst.endAddr],
      prefix + src.name.slice(1),
      TypeInfo.float(bits),
    );
  }
}
