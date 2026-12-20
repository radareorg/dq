// Swift ABI value semantics shared by IR/AST recovery. This module describes
// how Swift values occupy machine words; it does not decide when the Swift
// language backend is active or how recovered expressions are rendered.

import {
  AstKind,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
} from "../ast/HighLevelAST.ts";
import {
  ConstantExpression,
  instructionExprs,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { walkAst } from "../ast/AstTraversal.ts";
import { transparentTransfer } from "../arch/Instructions.ts";
import { isAbiWidthFallbackParameter } from "../analysis/TypeProvenance.ts";
import { swiftNameFromMangled } from "./SwiftMangling.ts";
import type {
  AnalyzedSignature,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftDirectValue } from "./SwiftDirect.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";

const WORD_BITS = 64;
const WORD_MASK = (1n << BigInt(WORD_BITS)) - 1n;

/** Unshifted ARM64 add/sub on the first integer argument or return word. */
export function swiftAdjustedWord(op: IRInstruction, value: ExprNode) {
  const [dst, src, imm] = op.operands;
  if (
    (op.mnemonic !== "add" && op.mnemonic !== "sub") ||
    op.operands.length !== 3 ||
    !(dst instanceof IRRegister && dst.name === "x0") ||
    !(src instanceof IRRegister && src.name === "x0") ||
    !(imm instanceof IRConstant) ||
    !op.bytes || !/^[a-f\d]{4}[0-3][a-f\d](91|d1)$/i.test(op.bytes) ||
    Number(imm.value) < 0 || Number(imm.value) > 4095
  ) return;
  const range: [number, number] = [op.addr, op.endAddr];
  const result = new BinaryExpr(
    range,
    op.mnemonic === "add" ? BinaryOperator.Add : BinaryOperator.Sub,
    value,
    new ConstExpr(range, imm.value, value.typeInfo),
    value.typeInfo,
  );
  result.wrapsInteger = true;
  return result;
}

type SwiftCallHost = Pick<
  Radare2Interface,
  | "getMangledNames"
  | "getFunctionSignature"
  | "getFunctionAt"
  | "getCallConventionRegs"
>;

/** Match both throwing calls and their nonthrowing cleanup helpers against
 * the same direct-call and prototype evidence. */
export function swiftDirectCallee(
  op: IRInstruction,
  host: SwiftCallHost,
  throwing: boolean,
) {
  const target = op.callTargetAddr;
  if (
    !op.isCall() || op.mnemonic !== "bl" || op.conditionalCall || op.tailCall ||
    !target || target !== op.jump || op.callSummary?.doesNotReturn
  ) return;
  const names = host.getMangledNames?.(target);
  const info = names?.length === 1 && swiftSymbolInfo(names[0]);
  if (
    !info || info.kind !== "function" || info.throws !== throwing ||
    info.isAsync || info.wrappers.length
  ) return;
  const fn = host.getFunctionAt?.(target);
  const sig = host.getFunctionSignature?.(target);
  const cc = host.getCallConventionRegs?.(target);
  if (
    (fn && (fn.addr !== target || fn.callconv !== "swift" ||
      fn.attributes?.noreturn || fn.attributes?.variadic ||
      fn.attributes?.interrupt)) ||
    cc?.error !== "x21" || sig?.reflowAsync ||
    sig?.reflowExactSignature || sig?.reflowNativeSourceSignature ||
    sig?.args?.some((a) => a.cc === cc.error || a.cc === "w21")
  ) return;
  return { target, info, sig, cc, error: cc.error };
}

/** The convention reserves an error register even for nonthrowing functions. */
export function swiftCallErrorResult(
  op: IRInstruction,
  host: SwiftCallHost,
): IRInstruction["swiftErrorResult"] {
  const callee = swiftDirectCallee(op, host, true);
  if (!callee) return;
  return { storage: callee.error, type: callee.info.throwsType };
}

/** Decode the inline, little-endian representation of a Swift small String. */
export function decodeSwiftSmallString(
  data: number | bigint,
  discriminator: number | bigint,
): string | undefined {
  const dataWord = unsignedWord(data);
  const discriminatorWord = unsignedWord(discriminator);
  if (dataWord === undefined || discriminatorWord === undefined) {
    return undefined;
  }

  const tag = Number(discriminatorWord >> 56n);
  // Native small strings use 0xA* (UTF-8) or 0xE* (known ASCII). The low
  // nibble counts bytes, not Unicode scalars or UTF-16 code units.
  if ((tag & 0xb0) !== 0xa0) return undefined;
  const length = tag & 0x0f;
  const payload = dataWord | ((discriminatorWord & ((1n << 56n) - 1n)) << 64n);
  let encoded = "";
  for (let index = 0; index < 15; index++) {
    const byte = Number((payload >> BigInt(index * 8)) & 0xffn);
    if (index >= length) {
      if (byte !== 0) return undefined;
      continue;
    }
    if ((tag & 0x40) !== 0 && byte >= 0x80) return undefined;
    encoded += `%${byte.toString(16).padStart(2, "0")}`;
  }
  try {
    // Decode both words together: a UTF-8 scalar may straddle their boundary.
    // decodeURIComponent rejects malformed, overlong and surrogate encodings,
    // and is available in the plugin runtime without a TextDecoder polyfill.
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

/**
 * Zip the two word-wide expressions of a Swift String into one source value.
 * Matching csel/ternary trees become a single conditional tree whose leaves
 * are String literals. A partial or mismatched pair is left untouched.
 */
export function lowerSwiftSmallStringValue(
  data: ExprNode,
  discriminator: ExprNode,
  sameCondition: (left: ExprNode, right: ExprNode) => boolean =
    equivalentCondition,
): ExprNode | undefined {
  if (
    data.kind === AstKind.Conditional &&
    discriminator.kind === AstKind.Conditional
  ) {
    const dataChoice = data as ConditionalExpr;
    const discriminatorChoice = discriminator as ConditionalExpr;
    if (!sameCondition(dataChoice.condition, discriminatorChoice.condition)) {
      return undefined;
    }
    const whenTrue = lowerSwiftSmallStringValue(
      dataChoice.whenTrue,
      discriminatorChoice.whenTrue,
      sameCondition,
    );
    const whenFalse = lowerSwiftSmallStringValue(
      dataChoice.whenFalse,
      discriminatorChoice.whenFalse,
      sameCondition,
    );
    if (!whenTrue || !whenFalse) return undefined;
    return new ConditionalExpr(
      span(data, discriminator),
      dataChoice.condition,
      whenTrue,
      whenFalse,
      swiftStringTypeInfo(),
    );
  }

  if (data.kind === AstKind.Conditional) {
    const choice = data as ConditionalExpr;
    const whenTrue = lowerSwiftSmallStringValue(
      choice.whenTrue,
      discriminator,
      sameCondition,
    );
    const whenFalse = lowerSwiftSmallStringValue(
      choice.whenFalse,
      discriminator,
      sameCondition,
    );
    if (!whenTrue || !whenFalse) return undefined;
    return new ConditionalExpr(
      span(data, discriminator),
      choice.condition,
      whenTrue,
      whenFalse,
      swiftStringTypeInfo(),
    );
  }

  if (discriminator.kind === AstKind.Conditional) {
    const choice = discriminator as ConditionalExpr;
    const whenTrue = lowerSwiftSmallStringValue(
      data,
      choice.whenTrue,
      sameCondition,
    );
    const whenFalse = lowerSwiftSmallStringValue(
      data,
      choice.whenFalse,
      sameCondition,
    );
    if (!whenTrue || !whenFalse) return undefined;
    return new ConditionalExpr(
      span(data, discriminator),
      choice.condition,
      whenTrue,
      whenFalse,
      swiftStringTypeInfo(),
    );
  }

  if (data.kind !== AstKind.Const || discriminator.kind !== AstKind.Const) {
    return undefined;
  }
  const text = decodeSwiftSmallString(
    (data as ConstExpr).value as number,
    (discriminator as ConstExpr).value as number,
  );
  return text === undefined
    ? undefined
    : new ConstExpr(span(data, discriminator), text, swiftStringTypeInfo());
}

/** Combine the `(data, discriminator)` words returned for a Swift String. */
export function combineSwiftSmallStringReturn(
  parts: readonly ExprNode[],
  sameCondition?: (left: ExprNode, right: ExprNode) => boolean,
): ExprNode | undefined {
  return parts.length === 2
    ? lowerSwiftSmallStringValue(parts[0], parts[1], sameCondition)
    : undefined;
}

/**
 * The register through which a Swift callee receives the address of an
 * indirect (memory) result. arm64 reserves x8 for it; other targets are not
 * modelled and yield undefined.
 */
export function swiftIndirectResultRegister(
  arch: Pick<ArchModel, "isRegister" | "isLinkRegister">,
): string | undefined {
  return arch.isRegister("x8") && arch.isLinkRegister("x30") ? "x8" : undefined;
}

/** Which word of a two-word Swift String an expression denotes. */
export type SwiftStringWord = "lo" | "hi";

/**
 * Fold the inlined word-wise `String == "literal"` check back into one
 * comparison. Equality against a small-string literal compiles to
 * `cmp lo, K1; ccmp hi, K2, 0, eq` and recovers as
 * `(lo == K1) && (hi == K2)` (either order, either operand order). When
 * `wordOf` identifies both words of one value and `constantOf` resolves both
 * literal halves, the halves decode to the literal and the result is
 * `value == "literal"`; any other shape yields undefined.
 */
export function foldSwiftStringEquality(
  condition: ExprNode,
  wordOf: (expr: ExprNode) => SwiftStringWord | undefined,
  constantOf: (expr: ExprNode) => ConstExpr | undefined,
  value: () => ExprNode,
): ExprNode | undefined {
  if (condition.kind !== AstKind.Binary) return undefined;
  const conjunction = condition as BinaryExpr;
  if (conjunction.op !== BinaryOperator.LogAnd) return undefined;
  const halves = new Map<SwiftStringWord, ConstExpr>();
  for (const side of [conjunction.left, conjunction.right]) {
    if (side.kind !== AstKind.Binary) return undefined;
    const equality = side as BinaryExpr;
    if (equality.op !== BinaryOperator.Eq) return undefined;
    const operands = [equality.left, equality.right];
    const word = operands.map(wordOf).findIndex((w) => w !== undefined);
    if (word < 0) return undefined;
    const literal = constantOf(operands[1 - word]);
    if (!literal) return undefined;
    halves.set(wordOf(operands[word])!, literal);
  }
  const data = halves.get("lo");
  const discriminator = halves.get("hi");
  if (!data || !discriminator) return undefined;
  if (
    typeof data.value === "string" || typeof discriminator.value === "string"
  ) {
    return undefined;
  }
  const text = decodeSwiftSmallString(data.value, discriminator.value);
  if (text === undefined) return undefined;
  return new BinaryExpr(
    condition.addrRange,
    BinaryOperator.Eq,
    value(),
    new ConstExpr(condition.addrRange, text, swiftStringTypeInfo()),
  );
}

/** Number of scalar ABI words occupied by a direct Swift return value. */
export function swiftABIReturnWordCount(
  type: Pick<TypeInfo, "name" | "size"> | undefined,
  wordBits = WORD_BITS,
): number | undefined {
  if (!type) return undefined;
  if (type.name === "Void" || type.name === "void") return 0;
  if (type.name !== "String") {
    const layout = wordBits === 64 && swiftDirectValue(type.name);
    return layout ? layout.fields.length + Number(!!layout.tag) : 1;
  }
  if (!Number.isInteger(wordBits) || wordBits <= 0) return undefined;
  return Math.ceil(type.size / wordBits);
}

function unsignedWord(value: number | bigint): bigint | undefined {
  if (typeof value !== "number" && typeof value !== "bigint") return undefined;
  if (typeof value === "number" && !Number.isSafeInteger(value)) {
    return undefined;
  }
  const integer = BigInt(value);
  if (integer < -(1n << 63n) || integer > WORD_MASK) return undefined;
  return integer & WORD_MASK;
}

function equivalentCondition(left: ExprNode, right: ExprNode): boolean {
  if (left === right) return true;
  return left.kind === right.kind &&
    left.addrRange[0] === right.addrRange[0] &&
    left.addrRange[1] === right.addrRange[1] &&
    left.toString() === right.toString();
}

function span(left: ExprNode, right: ExprNode): [number, number] {
  return [
    Math.min(left.addrRange[0], right.addrRange[0]),
    Math.max(left.addrRange[1], right.addrRange[1]),
  ];
}

/** Register bank of one scalar in a lowered Swift value. */
export type SwiftScalarBank = "gpr" | "fpr";

const SWIFT_INTEGER_TYPES = new Set([
  "Int",
  "UInt",
  "Int8",
  "Int16",
  "Int32",
  "Int64",
  "UInt8",
  "UInt16",
  "UInt32",
  "UInt64",
  "Bool",
  "OpaquePointer",
]);

const SWIFT_FLOAT_TYPES = new Set([
  "Double",
  "Float",
  "CGFloat",
]);

// Non-frozen value types of resilient SDK modules: their size is unknown at
// compile time, so the Swift convention passes them by address.
const SWIFT_RESILIENT_TYPES = new Set([
  "Date",
  "URL",
  "UUID",
  "Calendar",
  "DateComponents",
  "Locale",
  "TimeZone",
  "Notification",
  "IndexPath",
  "URLRequest",
  "Duration",
]);

/** True when a type is passed indirectly (by address) as a parameter. */
export function isSwiftIndirectParameter(type: string): boolean {
  return SWIFT_RESILIENT_TYPES.has(type.trim());
}

/**
 * Scalar lowering of a Swift value type spelled in simplified demangler
 * syntax, as the Swift calling convention passes it in registers. Only
 * layouts that do not depend on unseen type metadata are modelled; other
 * types yield undefined.
 */
export function swiftScalarLowering(
  type: string,
): SwiftScalarBank[] | undefined {
  const t = type.trim();
  if (SWIFT_INTEGER_TYPES.has(t)) return ["gpr"];
  if (SWIFT_RESILIENT_TYPES.has(t)) return ["gpr"];
  if (SWIFT_FLOAT_TYPES.has(t)) return ["fpr"];
  if (t === "String" || t === "Character") return ["gpr", "gpr"];
  if (t === "Substring") return ["gpr", "gpr", "gpr", "gpr"];
  // Array, Dictionary, Set and unsafe pointers are one reference word.
  if (
    /^\[.*\]$/.test(t) ||
    /^(?:Set|Array|Dictionary|ContiguousArray)<.*>$/.test(t)
  ) {
    return ["gpr"];
  }
  if (/^Unsafe(?:Mutable)?(?:Raw)?Pointer(?:<.*>)?$/.test(t)) return ["gpr"];
  if (t.startsWith("inout ")) return ["gpr"];
  // A thick closure: function pointer and context.
  if (/^(?:@\w+ )*\(.*\)(?: async)?(?: throws)? -> /.test(t)) {
    return ["gpr", "gpr"];
  }
  if (t.startsWith("(")) {
    const layout = swiftDirectValue(t);
    if (layout) {
      const banks = layout.fields.map((f): SwiftScalarBank =>
        f.register.startsWith("d") ? "fpr" : "gpr"
      );
      if (layout.tag) banks.push("gpr");
      return banks;
    }
  }
  const optional = t.match(/^(.*)\?$/);
  if (optional) {
    const inner = optional[1].replace(/^\((.*)\)$/, "$1");
    // Bool? uses the spare values 2 (nil) of its byte.
    if (inner === "Bool") return ["gpr"];
    // References and strings have spare bits: no extra tag word.
    if (
      inner === "String" || /^\[.*\]$/.test(inner) ||
      /^(?:Set|Array|Dictionary)<.*>$/.test(inner)
    ) return swiftScalarLowering(inner);
    // Trivial single-payload enums lower to integers plus a tag byte.
    const payload = swiftScalarLowering(inner);
    if (
      payload && payload.length === 1 &&
      (SWIFT_INTEGER_TYPES.has(inner) || SWIFT_FLOAT_TYPES.has(inner))
    ) {
      return ["gpr", "gpr"];
    }
    return undefined;
  }
  return undefined;
}

/** One register-sized part of a source parameter. */
export interface SwiftParameterPart {
  /** Index in the source parameter list. */
  param: number;
  /** Which scalar of the lowered value (0 = first). */
  part: number;
  parts: number;
  bank: SwiftScalarBank;
}

/**
 * Assign the lowered scalars of `params` (indices into `types`) to the
 * integer and floating-point argument register sequences. Assignment stops
 * at the first type whose layout is unknown, so every returned part is at
 * its true position.
 */
export function swiftParameterParts(
  types: readonly string[],
  params: readonly number[],
  gprCount = 8,
  fprCount = 8,
): { gpr: SwiftParameterPart[]; fpr: SwiftParameterPart[] } {
  const gpr: SwiftParameterPart[] = [];
  const fpr: SwiftParameterPart[] = [];
  for (const param of params) {
    const lowering = swiftScalarLowering(types[param] ?? "");
    // Swift passes values of more than four scalars indirectly.
    if (!lowering || lowering.length > 4) break;
    const need = (bank: SwiftScalarBank) =>
      lowering.filter((b) => b === bank).length;
    if (
      gpr.length + need("gpr") > gprCount || fpr.length + need("fpr") > fprCount
    ) break;
    lowering.forEach((bank, part) => {
      (bank === "gpr" ? gpr : fpr).push({
        param,
        part,
        parts: lowering.length,
        bank,
      });
    });
  }
  return { gpr, fpr };
}

const C_SCALARS: Record<string, string> = {
  Int: "int64_t",
  UInt: "uint64_t",
  Int64: "int64_t",
  UInt64: "uint64_t",
  Int32: "int32_t",
  UInt32: "uint32_t",
  Int16: "int16_t",
  UInt16: "uint16_t",
  Int8: "int8_t",
  UInt8: "uint8_t",
  Bool: "bool",
};

/**
 * Callee signature (r2 `afcfj` shape) for a Swift function whose parameters
 * all lower to integer registers: one argument per register, so call sites
 * recover the values a caller forwards. Instance methods of value types
 * pass self after the parameters and are left alone, as are signatures with
 * floating-point or unknown-layout parameters.
 */
export function swiftCallableSignature(
  name: string,
  mangled: string | undefined,
):
  | {
    name: string;
    args: Array<{ name: string; type: string }>;
    return: string;
  }
  | undefined {
  const info = swiftSymbolInfo(mangled);
  if (!info || info.kind === "closure") return undefined;
  if (info.abiParams.length !== info.params.length) return undefined;
  if (
    info.owner && !info.isStatic && info.ownerKind !== "Class"
  ) return undefined;
  const parts = swiftParameterParts(info.params, info.abiParams);
  const placed = new Set(parts.gpr.map((p) => p.param));
  if (parts.fpr.length || !info.abiParams.every((p) => placed.has(p))) {
    return undefined;
  }
  const args = parts.gpr.map((part, i) => {
    const label = info.labels[part.param];
    const base = label && /^[A-Za-z_][A-Za-z0-9_]*$/.test(label)
      ? label
      : `arg${part.param + 1}`;
    return {
      name: part.part > 0 ? `${base}_${part.part}` : base,
      type: part.parts === 1
        ? C_SCALARS[info.params[part.param]] ?? "int64_t"
        : "int64_t",
      index: i,
    };
  }).map(({ name, type }) => ({ name, type }));
  const ret = info.result === "()" ? "void" : C_SCALARS[info.result ?? ""] ??
    (info.result === "Bool?" ? "uint8_t" : "int64_t");
  return { name, args, return: ret };
}

/**
 * Swift's unspecialized Equatable witness takes two indirect operands.
 * Only a transparent branch preserves those slots without any lowering.
 * Require agreement across the whole entry point, including symbol aliases.
 */
export function recoverSwiftEqualityThunk(
  fn: IRFunction,
  signature: AnalyzedSignature | null,
  arch: ArchModel,
  r2: Radare2Interface,
): boolean {
  const target = fn.summary?.forwardTarget;
  const last = fn.entryBlock.instructions[0];
  const cc = fn.callingConvention;
  if (
    cc?.name !== "swift" ||
    arch.registerBitWidth("x0") !== 64 ||
    cc.args[0] !== "x0" || cc.args[1] !== "x1" ||
    fn.returnRegister !== "x0" ||
    fn.attributes.interrupt || fn.attributes.variadic ||
    fn.summary?.doesNotReturn ||
    fn.receiver || fn.returnType || signature?.return ||
    signature?.reflowNativeSourceSignature ||
    (signature?.argc ?? 0) > fn.args.length ||
    (signature?.args?.length ?? 0) > fn.args.length ||
    fn.basicBlocks.size !== 1 || fn.entryBlock.instructions.length !== 1 ||
    last?.opcode !== IROpcode.Jmp || last.unlifted?.length ||
    target?.address === undefined || target.address === fn.addr ||
    last.jump !== (target.chain[1] ?? target.address)
  ) return false;
  const destination = transparentTransfer(instructionExprs(last), arch);
  if (
    !(destination instanceof ConstantExpression) ||
    Number(destination.constant.value) !== last.jump
  ) return false;
  const witnesses = r2.getSwiftWitnesses?.(fn.addr);
  if (
    !witnesses?.length ||
    !witnesses.every(({ requirement: r, member, conditional }) =>
      !conditional && r.owner === "Swift.Equatable" && member === "==" &&
      r.isStatic && r.result === "Bool" && r.params.length === 2
    )
  ) return false;
  const aliases = r2.getMangledNames?.(fn.addr);
  if (aliases?.some((name) => !name.endsWith("SQ2eeoiySbx_xtFZTW"))) {
    return false;
  }
  // Analyzing the destination first can copy its inferred parameters
  // onto the wrapper. Keep explicit names, types and non-argument slots.
  for (const [i, arg] of fn.args.entries()) {
    if (
      typeof arg.ref !== "string" || arg.ref !== cc.args[i] ||
      arg.name !== "arg" + (i + 1) || !isAbiWidthFallbackParameter(
        { ...arg, ref: arg.ref },
        (reg) => arch.registerBitWidth(reg),
      )
    ) return false;
  }
  if (fn.args.length > 2) {
    // Drop excess placeholders only when the resolved body actually
    // overwrites those registers before use.
    const access = r2.getEsilFunctionAccess?.(target.address);
    if (
      !access?.I || !access.W ||
      !arch.includesRegister(access.I, "x0") ||
      !arch.includesRegister(access.I, "x1") ||
      cc.args.slice(2, fn.args.length).some((reg) =>
        arch.includesRegister(access.I, reg) ||
        !arch.includesRegister(access.W, reg)
      )
    ) return false;
  }
  fn.args = ["lhs", "rhs"].map((name, i) => ({
    name,
    ref: cc.args[i],
    type: new TypeInfo("UnsafeRawPointer", 64),
  }));
  fn.returnType = TypeInfo.boolean();
  // A folded destination has no unique source owner.
  const names = r2.getMangledNames?.(target.address) ?? [];
  let name = target.name;
  if (
    names.length > 1 || /^(?:sym\.)?(?:func|fcn)\.(?:0x)?[0-9a-f]+$/i.test(name)
  ) {
    name = "func_" + target.address.toString(16);
  } else if (name.startsWith("sym.")) {
    name = swiftNameFromMangled(names[0]) ?? name;
  }
  if (fn.summary && name !== target.name) {
    fn.summary = { ...fn.summary, forwardTarget: { ...target, name } };
  }
  return true;
}

/**
 * Fold a Swift small-string argument pair `(payload, discriminator)` in call
 * sites into a single string literal: `Text.Storage(19279, -2161…)` becomes
 * `Text.Storage("OK")`. The discriminator's top byte is `0xE0|len`; the
 * preceding payload constant decodes to that many printable bytes.
 */
export function foldSwiftSmallStringArgs(stmts: AstNode[]): void {
  walkAst(stmts, (node) => {
    if (!(node instanceof CallExpr)) return;
    const args = node.args;
    for (let i = 0; i + 1 < args.length; i++) {
      const data = args[i];
      const discriminator = args[i + 1];
      if (
        !(data instanceof ConstExpr) || !(discriminator instanceof ConstExpr)
      ) {
        continue;
      }
      const payload = data.value;
      const tag = discriminator.value;
      if (typeof payload === "string" || typeof tag === "string") continue;
      const text = decodeSwiftSmallString(payload, tag);
      if (text === undefined) continue;
      data.asciiComment = text; // the raw value stays for provenance
      args.splice(i + 1, 1); // drop the discriminator half
    }
  });
}
