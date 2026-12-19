import type { ArchModel } from "../arch/ArchUtils.ts";
import type {
  AnalyzedSignature,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import type { FunctionNode } from "../ast/HighLevelAST.ts";
import type { FunctionType } from "../ir/IRTypes.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";
import { type classMethodsAt, hasSwiftSlot } from "./CPlusPlusTypes.ts";
import { swiftCallableType } from "./SwiftFunctionTypes.ts";
import { swiftParameterParts, type SwiftScalarBank } from "./SwiftABI.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import { applySharedSwiftMethodTypes } from "./SwiftVTable.ts";
import { swiftScalarTypeInfo, swiftStringTypeInfo } from "./SwiftTypes.ts";
import {
  decodeFunctionSignature,
  isSwiftVoidClosureMangledName,
} from "./SwiftMangling.ts";

// A calling convention can reorder integer arguments. Only use the
// Swift ARM64 spelling fallback when no explicit role identifies a slot.
function argumentSlot(
  ref: unknown,
  arch: ArchModel,
): { bank: SwiftScalarBank; index: number } | undefined {
  if (typeof ref !== "string") return;
  const index = arch.argumentIndex(ref);
  if (index >= 0) return { bank: "gpr", index };
  // Both scalar argument banks end at slot 7. Other registers can hold
  // explicit context, indirect result or error parameters.
  const match = /^([xwdsvqhb])([0-7])$/i.exec(ref);
  if (match) {
    return {
      bank: /^[xw]$/i.test(match[1]) ? "gpr" : "fpr",
      index: Number(match[2]),
    };
  }
}

/**
 * The demangled Swift signature is authoritative for which argument
 * registers carry source parameters. afv only lists registers the body
 * reads, so a value forwarded untouched to a callee (x0/x1 of a String
 * passed straight on) goes missing; add those registers in order.
 */
export function completeSwiftArgs(
  fn: IRFunction,
  mangled: string | undefined,
  signature: AnalyzedSignature | null,
  arch: ArchModel,
  r2: Radare2Interface,
): void {
  const info = swiftSymbolInfo(mangled);
  const error = fn.callingConvention?.error;
  // The Swift error result is separate from the source parameter list.
  // Preserve explicit prototypes and never assign a resume the entry ABI.
  const explicitError = signature?.reflowNativeSourceSignature ||
    signature?.args?.some((arg) =>
      error && arg.cc &&
      arch.sameRegister(arg.cc, error)
    );
  if (
    !explicitError && info?.throws &&
    info.kind === "function" && !info.wrappers.length &&
    fn.callingConvention?.name === "swift" &&
    (info.isAsync ? fn.isAsync : error === "x21") &&
    (r2.getMangledNames?.(fn.addr)?.length ?? 0) <= 1
  ) {
    const type = info.throwsType;
    fn.swiftThrows = type && /^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)+$/.test(type)
      ? type.startsWith(info.path[0] + ".")
        ? type.slice(info.path[0].length + 1)
        : type
      : true;
  }
  const access = r2.getEsilFunctionAccess?.(fn.addr);
  const contains = (regs: unknown, reg: string) =>
    Array.isArray(regs) &&
    regs.some((r) => typeof r === "string" && arch.sameRegister(r, reg));
  fn.args = fn.args.filter((arg) => {
    if (typeof arg.ref !== "string") return true;
    if (
      error && !explicitError && (!info?.throws || fn.swiftThrows) &&
      arch.sameRegister(arg.ref, error) &&
      arg.name === "error"
    ) return false;
    // Drop only guessed scratch FP registers. Demangled parameters,
    // including forwarded arguments, are restored below.
    return !/^arg\d+$/.test(arg.name) || !/^[ds]\d+$/.test(arg.ref) ||
      !access?.I?.length || !contains(access.W, arg.ref) ||
      contains(access.I, arg.ref);
  });
  if (!info || info.kind === "closure") return;
  const parts = swiftParameterParts(info.params, info.abiParams);
  const gprs = arch.getArgumentRegisters();
  const wanted: Array<{ reg: string; bits: number; float: boolean }> = [];
  parts.gpr.forEach((part, i) => {
    // A typed multiword argument (DWARF thick closure, 128-bit String)
    // already stands for all registers of its value.
    const span = gprs.slice(i - part.part, i - part.part + part.parts);
    const whole = part.parts > 1 &&
      fn.args.some(({ ref, type }) =>
        typeof ref === "string" &&
        span.some((reg) => arch.sameRegister(ref, reg)) &&
        (type.size > 64 || ("callable" in type && type.callable) ||
          swiftCallableType(type.name, 64))
      );
    if (gprs[i] && !whole) {
      wanted.push({ reg: gprs[i], bits: 64, float: false });
    }
  });
  if (!arch.isRegister("d0")) parts.fpr.length = 0;
  parts.fpr.forEach((part, i) => {
    const float = info.params[part.param] === "Float";
    wanted.push({
      reg: `${float ? "s" : "d"}${i}`,
      bits: float ? 32 : 64,
      float: true,
    });
  });
  const has = (reg: string) => {
    const expected = argumentSlot(reg, arch);
    return fn.args.some(({ ref }) => {
      if (typeof ref !== "string") return false;
      if (arch.sameRegister(ref, reg)) return true;
      const actual = argumentSlot(ref, arch);
      return expected && actual?.bank === expected.bank &&
        actual.index === expected.index;
    });
  };
  const names = new Set(fn.args.map((arg) => arg.name));
  for (const want of wanted) {
    if (has(want.reg)) continue;
    let name = `arg${fn.args.length + 1}`;
    for (let n = fn.args.length + 1; names.has(name); n++) name = `arg${n}`;
    names.add(name);
    fn.args.push({
      name,
      type: want.float
        ? new TypeInfo(want.bits === 32 ? "float" : "double", want.bits)
        : TypeInfo.integer(want.bits),
      ref: want.reg,
    });
  }
  // With every source parameter placed, a free or static function has no
  // further register arguments (instance methods may pass self after them).
  const placed = new Set([...parts.gpr, ...parts.fpr].map((p) => p.param));
  if (
    (!info.owner || info.isStatic) &&
    info.abiParams.length === info.params.length &&
    info.abiParams.every((p) => placed.has(p))
  ) {
    fn.args = fn.args.filter((arg) => {
      const slot = argumentSlot(arg.ref, arch);
      return !slot || slot.index < parts[slot.bank].length;
    });
  }
  fn.args.sort((a, b) => {
    const left = argumentSlot(a.ref, arch), right = argumentSlot(b.ref, arch);
    if (!left || !right) return Number(!!right) - Number(!!left);
    if (left.bank !== right.bank) return left.bank === "gpr" ? -1 : 1;
    return left.index - right.index;
  });
  // afv may list one register twice; keep its first variable.
  fn.args = fn.args.filter(({ ref }, i) =>
    typeof ref !== "string" ||
    !fn.args.slice(0, i).some((prev) =>
      typeof prev.ref === "string" &&
      arch.sameRegister(prev.ref, ref)
    )
  );
  // Number positional names by their final order.
  const positional = (name: string) => /^arg\d+$/.test(name);
  const taken = new Set(
    fn.args.map((arg) => arg.name).filter((n) => !positional(n)),
  );
  fn.args.forEach((arg, i) => {
    if (positional(arg.name) && !taken.has(`arg${i + 1}`)) {
      arg.name = `arg${i + 1}`;
    }
  });
}

export function applySwiftSignature(
  sig: FunctionType,
  irf: IRFunction,
  swift: boolean,
  arch: ArchModel,
  r2?: Radare2Interface,
) {
  // Swift symbols encode real types in the mangled name that r2's demangler
  // drops (`...SbSSF`). Recover the return type — a single register, so it
  // maps cleanly — and parameter types when the decoded arity matches the
  // recovered args (a Swift String spans two registers, so a mismatch is
  // left alone rather than rendered wrong). Only for the Swift backend.
  if (swift && !irf.swiftResume) {
    if (irf.swiftThrows) sig.swiftThrows = irf.swiftThrows;
    const mangled = irf.sharedSwiftMethod
      ? undefined
      : r2?.getMangledName?.(irf.addr);
    if (!applySwiftSymbolSignature(sig, mangled, irf, arch)) {
      const decoded = decodeFunctionSignature(mangled);
      if (decoded) {
        sig.returnType = decoded.ret;
        sig.returnTypeSource = "swift-mangled";
        const params = sig.parameters.filter((p) =>
          p.storage !== irf.receiver?.storage
        );
        if (decoded.params.length === params.length) {
          const typed = params.map((p, i) => ({
            ...p,
            type: decoded.params[i],
            weakType: false,
          }));
          sig.parameters = [
            ...typed,
            ...sig.parameters.filter((p) =>
              p.storage === irf.receiver?.storage
            ),
          ];
        }
      } else if (isSwiftVoidClosureMangledName(mangled)) {
        // A thin `() -> ()` closure returns Void, not the w0-width default.
        sig.returnType = new TypeInfo("Void", 0);
        sig.returnTypeSource = "swift-mangled";
      }
    }
  }

  // DWARF implementation-function types carry authoritative thick callable
  // signatures even when the enclosing mangled function is not modelled.
  sig.parameters = sig.parameters.map((parameter) => {
    const callable = swiftCallableType(
      parameter.type?.name,
      arch.stackSlotSize() * 8,
    );
    return callable
      ? { ...parameter, type: callable, weakType: false }
      : parameter;
  });
}

/**
 * Type and name parameters from the demangled Swift signature: each source
 * parameter is lowered to its register scalars (the Swift convention
 * passes `Int`/`Bool` in one GPR, `Double` in one FPR, `String` in two
 * GPRs) and recovered register arguments take the source label and type.
 * Returns false when the symbol does not demangle to a callable.
 */
function applySwiftSymbolSignature(
  sig: FunctionType,
  mangled: string | undefined,
  irf: IRFunction,
  arch: ArchModel,
): boolean {
  const info = swiftSymbolInfo(mangled);
  if (!info || info.kind === "closure") return false;
  const parts = swiftParameterParts(info.params, info.abiParams);
  const used = new Set(sig.parameters.map((p) => p.name));
  let changed = false;
  sig.parameters = sig.parameters.map((p) => {
    if (p.storage === irf.receiver?.storage) return p;
    const slot = argumentSlot(p.storage, arch);
    const part = slot && parts[slot.bank][slot.index];
    if (!part) return p;
    const label = info.labels[part.param];
    const base = label && /^[A-Za-z_][A-Za-z0-9_]*$/.test(label) &&
        !["self", "error"].includes(label)
      ? label
      : undefined;
    const name = base && !SWIFT_KEYWORDS.has(base)
      ? part.part > 0 ? `${base}_${part.part}` : base
      : undefined;
    const out = { ...p };
    if (label && part.part === 0) out.label = label;
    if (name && !used.has(name)) {
      used.add(name);
      out.name = name;
    }
    if (part.parts === 1) {
      const type = swiftScalarTypeInfo(info.params[part.param]);
      if (type) {
        out.type = type;
        out.weakType = false;
      }
    }
    changed = true;
    return out;
  });
  const ret = info.result === undefined
    ? undefined
    : info.result === "()"
    ? new TypeInfo("Void", 0)
    : info.result === "String"
    ? swiftStringTypeInfo()
    : swiftScalarTypeInfo(info.result);
  if (ret) {
    sig.returnType = ret;
    sig.returnTypeSource = "swift-mangled";
    changed = true;
  }
  if (info.isStatic) sig.isStaticMember = true;
  if (info.owner) sig.memberOf = info.owner;
  return changed;
}

export function applySwiftDispatch(
  fnNode: FunctionNode,
  irf: IRFunction,
  methods: ReturnType<typeof classMethodsAt>,
  r2?: Radare2Interface,
) {
  const sig = fnNode.signature;
  if (irf.sharedSwiftMethod) {
    applySharedSwiftMethodTypes(
      sig,
      r2?.getMangledNames?.(irf.addr) ?? [],
      methods,
    );
  }
  const unnamed = irf.sharedSwiftMethod || !r2?.getMangledName?.(irf.addr);
  const generatedName = /^(?:sym\.)?(?:func|fcn)\.(?:0x)?[0-9a-f]+$/i.test(
    irf.name,
  );
  const vtable = unnamed
    ? methods.map((m) => m.method).filter(hasSwiftSlot)
    : [];
  // A loader-generated method flag may describe just one of several
  // roles. Use a valid address-based identifier and retain every slot.
  const generatedMethod = vtable.length > 0 &&
    (generatedName ||
      vtable.some((m) =>
        m.flagName === irf.name &&
        (irf.sharedSwiftMethod ||
          /^(?:func\.[a-f\d]+|\w+\.\d+)$/i.test(m.name))
      ));
  if (generatedMethod) {
    sig.name = "func_" + irf.addr.toString(16);
    if (!irf.sharedSwiftMethod && vtable[0].isStatic && vtable[0].owner) {
      sig.memberOf = vtable[0].owner;
      sig.name = sig.memberOf + "." + sig.name;
      sig.isStaticMember = true;
    }
  }
  // An imported requirement can identify a stripped implementation.
  // Keep user names and existing Swift symbols authoritative.
  const stripped = unnamed && !vtable.length && generatedName;
  const witnesses = stripped ? r2?.getSwiftWitnesses?.(irf.addr) ?? [] : [];
  const slots = stripped ? r2?.getSwiftProtocolSlots?.(irf.addr) ?? [] : [];
  const conditional = witnesses.some((w) => w.conditional);
  if (witnesses.length === 1 && !conditional) {
    const { owner, member, requirement } = witnesses[0];
    sig.name = owner + "." + member;
    sig.memberOf = owner;
    sig.isStaticMember = requirement.isStatic;
  } else if (witnesses.length || slots.length) {
    // Match the identifier used by forwarding calls to a shared target.
    sig.name = "func_" + irf.addr.toString(16);
  }
  const result = witnesses[0]?.requirement.result;
  if (
    !conditional && sig.returnTypeSource === "default" && result &&
    witnesses.every((w) => w.requirement.result === result)
  ) {
    const ret = result === "()"
      ? new TypeInfo("Void", 0)
      : swiftScalarTypeInfo(result);
    if (ret) {
      sig.returnType = ret;
      sig.returnTypeSource = "swift-mangled";
    }
  }
  fnNode.name = sig.name;
  if (generatedMethod) {
    fnNode.swiftVTableSlots = vtable.map((m) =>
      m.owner + "[" + (m.swiftSlot ?? "relative " + m.swiftRelativeSlot) +
      "]" +
      (m.swiftOverride ? " overrides " + m.swiftOverride : "")
    ).sort();
  }
  const names = r2?.getMangledNames?.(irf.addr);
  if (names && names.length > 1) fnNode.symbolAliases = names;
  if (witnesses.length) {
    fnNode.swiftWitnesses = witnesses.map((w) =>
      w.owner + " : " + w.requirement.path.join(".") +
      (w.conditional ? " [conditional]" : "") +
      (w.retroactive ? " [retroactive]" : "")
    );
  } else if (slots.length) {
    fnNode.swiftWitnesses = slots.map((s) =>
      s.owner + " : " + s.protocol + " [slot " + s.slot + ", " +
      (s.instance ? "instance " : "static ") + (s.async ? "async " : "") +
      s.kind + "]" + (s.conditional ? " [conditional]" : "") +
      (s.retroactive ? " [retroactive]" : "")
    );
  }
}

// Labels that cannot double as parameter names in Swift source.
const SWIFT_KEYWORDS = new Set([
  "for",
  "in",
  "is",
  "as",
  "if",
  "else",
  "while",
  "repeat",
  "return",
  "var",
  "let",
  "func",
  "class",
  "struct",
  "enum",
  "protocol",
  "extension",
  "import",
  "default",
  "case",
  "switch",
  "where",
  "break",
  "continue",
  "throw",
  "throws",
  "try",
  "catch",
  "do",
  "defer",
  "guard",
  "init",
  "deinit",
  "subscript",
  "operator",
  "static",
  "private",
  "public",
  "internal",
  "true",
  "false",
  "nil",
  "super",
  "self",
  "Self",
  "inout",
  "Any",
  "associatedtype",
  "typealias",
  "fallthrough",
  "rethrows",
]);
