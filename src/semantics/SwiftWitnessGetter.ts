import {
  CallExpr,
  type ExprNode,
  type FunctionNode,
  MemberAccessExpr,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRFunction, TypeInfo } from "../ir/IR.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";
import { swiftStructLayout } from "./SwiftDirect.ts";
import { swiftScalarTypeInfo, swiftStringTypeInfo } from "./SwiftTypes.ts";
import { swiftEnumGetterBody, swiftEnumReturns } from "./SwiftEnumGetter.ts";
import { swiftLiteralGetterValues } from "./SwiftLiteralGetter.ts";
import { swiftValueWitnessField } from "./SwiftRuntime.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { transparentThunkTarget } from "../analysis/Thunk.ts";
import { isAbiWidthFallbackParameter } from "../analysis/TypeProvenance.ts";

// Merged implementations can have another single-instruction wrapper in
// front of the actual getter. Never skip register shuffles, calls or tests.
function getterBody(r2: Radare2Interface, address: number, count = 3) {
  const seen = new Set<number>();
  while (seen.size < 5 && !seen.has(address)) {
    seen.add(address);
    const ops = r2.getOpsAt?.(address, count);
    if (
      !ops?.length ||
      ops.some((op, i) => op.size !== 4 || op.addr !== address + 4 * i)
    ) return;
    if (ops[0].mnemonic !== "b") return ops;
    const target = ops[0].jump;
    if (ops[0].type !== "jmp" || !target || target % 4) return;
    address = target;
  }
}

function retainsBridge(r2: Radare2Interface, end: InstructionInfo) {
  return end.mnemonic === "b" && end.type === "jmp" && end.jump &&
    /^(?:sym\.imp\.|imp\.)_?swift_bridgeObjectRetain$/.test(
      r2.getNameAt?.(end.jump) ?? "",
    );
}

// Verify the whole register transfer through the store. A String copy
// retains its second word after both words are already in the result.
function copySource(
  ops: InstructionInfo[],
  type: string,
  r2: Radare2Interface,
) {
  if (ops.length !== 3) return;
  const [load, store, end] = ops;
  if (type === "String") {
    const pair = load.opcode?.match(
      /^ldp (x\d+), x0, \[x20(?:, (0x[\da-f]+|\d+))?\]$/,
    );
    if (
      pair && pair[1] !== "x0" && pair[1] !== "x8" &&
      store.opcode === "stp " + pair[1] + ", x0, [x8]" &&
      retainsBridge(r2, end)
    ) {
      return { type, offset: Number(pair[2] ?? 0) };
    }
    return;
  }
  if (end.opcode !== "ret") return;
  const match = load.opcode?.match(
    /^ldr([bh]?) ([wxsd])(\d+), \[x20(?:, (0x[\da-f]+|\d+))?\]$/,
  );
  if (!match) return;
  const [, width, reg, index] = match;
  const offset = Number(match[4] ?? 0);
  const fp = reg === "s" || reg === "d";
  // Only a scratch register can be overwritten by this frameless getter.
  const n = Number(index);
  if (fp ? n > 31 || (n >= 8 && n <= 15) : n === 8 || n >= 18) return;
  if (
    !offset && type === "Int" && width === "b" && reg === "w" &&
    store.opcode === "str x" + index + ", [x8]"
  ) return { type: "UInt8", offset };
  if (store.opcode !== "str" + width + " " + reg + index + ", [x8]") return;
  if (!offset && type === "Self" && width === "b" && reg === "w") {
    return { type, offset };
  }
  const scalar = swiftScalarTypeInfo(type);
  if (!scalar || type === "Bool?") return;
  if (fp !== /^(Float|Double|CGFloat)$/.test(type)) return;
  const expected = scalar.size === 8 ? "b" : scalar.size === 16 ? "h" : "";
  const bank = fp
    ? (scalar.size === 64 ? "d" : "s")
    : (scalar.size === 64 ? "x" : "w");
  if (reg === bank && width === expected) return { type, offset };
}

// An unanalyzed Mach-O stub may have no symbol or function yet. Prove the
// three instructions only load a relocation and branch through it.
function importedCall(r2: Radare2Interface, call: InstructionInfo) {
  const addr = call.jump;
  if (call.mnemonic !== "bl" || !addr) return;
  const ops = r2.getOpsAt?.(addr, 3);
  if (
    !ops || ops.length !== 3 ||
    ops.some((o, i) => o.addr !== addr + 4 * i || o.size !== 4)
  ) return;
  const target = transparentThunkTarget({
    blocks: [{ addr, ops, size: 12, succs: [] }],
  }, ArchModel.fromRadare2(r2));
  if (target && "slot" in target) {
    return r2.getRelocNameAt?.(target.slot)?.replace(/^(?:reloc\.)?_?/, "");
  }
}

// Match a complete balanced frame saving the result pointer across a
// call. The epilogue may return or tail-call a runtime witness.
function savedGetter(
  r2: Radare2Interface,
  at: number,
  count: number,
  end: string,
) {
  const ops = r2.getOpsAt?.(at, count);
  if (
    !ops || ops.length !== count ||
    ops.some((o, i) => o.addr !== at + i * 4 || o.size !== 4)
  ) return;
  if (
    ops[0].opcode !== "stp x20, x19, [sp, -0x20]!" ||
    ops[1].opcode !== "stp x29, x30, [sp, 0x10]" ||
    ops[2].opcode !== "add x29, sp, 0x10" ||
    ops[3].opcode !== "mov x19, x8" ||
    ops.at(-3)?.opcode !== "ldp x29, x30, [sp, 0x10]" ||
    ops.at(-2)?.opcode !== "ldp x20, x19, [sp], 0x20" ||
    ops.at(-1)?.opcode !== end
  ) return;
  return ops.slice(4, -3);
}

function copiesUUID(r2: Radare2Interface, at: number): boolean {
  const body = savedGetter(r2, at, 14, "br x3");
  if (!body) return false;
  const [request, accessor, metadata, table, method, destination, source] =
    body;
  const load = method.opcode?.match(/^ldr x3, \[x8, (0x[\da-f]+|\d+)\]$/);
  return !!load &&
    swiftValueWitnessField(Number(load[1])) === "initializeWithCopy" &&
    request.opcode === "mov x0, 0" && metadata.opcode === "mov x2, x0" &&
    table.opcode === "ldur x8, [x0, -8]" &&
    destination.opcode === "mov x0, x19" &&
    source.opcode === "mov x1, x20" &&
    importedCall(r2, accessor) === "$s10Foundation4UUIDVMa";
}

// The wrapper can pass either a one-byte enum tag or a String field.
// In both cases the helper must supply both words of the stored result.
function stringCallGetter(
  fn: FunctionNode,
  r2: Radare2Interface,
  at: number,
  owner: string,
  member: string,
  type: TypeInfo,
) {
  const ops = savedGetter(r2, at, 10, "ret");
  if (!ops || ops[2].opcode !== "stp x0, x1, [x19]") return;
  const [load, callOp] = ops;
  if (load.opcode === "ldrb w0, [x20]") {
    if (callOp.mnemonic !== "bl" || callOp.type !== "call" || !callOp.jump) {
      return;
    }
    const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
    if (!cases || cases.length < 2) return;
    return swiftEnumGetterBody(
      fn,
      type,
      cases,
      callOp.jump,
      r2,
      "stringHelper",
    );
  }
  if (load.opcode !== "ldp x0, x1, [x20]") return;
  const method = swiftSymbolInfo(importedCall(r2, callOp));
  const name = method?.path.at(-1);
  if (
    !method || method.owner !== "Swift.String" || method.kind !== "function" ||
    method.params.length || method.isAsync || method.throws ||
    method.isStatic ||
    method.wrappers.length || method.result !== "String" || !name ||
    !/^[a-zA-Z_]\w*$/.test(name)
  ) return;
  const fact = swiftStructLayout(r2.getClassFacts?.() ?? [], owner);
  const field = fact?.fields[0];
  if (
    field?.type !== "Swift.String" || field.offset !== 0 ||
    !/^[a-zA-Z_]\w*$/.test(field.name) ||
    field.name === member
  ) return;
  const range = fn.addrRange;
  const input = new MemberAccessExpr(
    range,
    new VarRefExpr(range, "self"),
    field.name,
    type,
  );
  const call = new CallExpr(range, name, [], type);
  call.callee = new MemberAccessExpr(range, input, name);
  call.targetAddr = callOp.jump;
  return new ReturnNode(range, call);
}

function valueFunction(
  fn: FunctionNode,
  address: number,
  input: TypeInfo,
  result: TypeInfo,
  expr: ExprNode,
) {
  const sig = fn.signature;
  sig.parameters = [{ name: "value", type: input, storage: "x20" }];
  sig.returnType = result;
  sig.returnTypeSource = "swift-mangled";
  sig.memberOf = undefined;
  fn.name = sig.name = "func_" + address.toString(16);
  fn.receiver = undefined;
  fn.body.statements = [new ReturnNode(fn.addrRange, expr)];
  return true;
}

// A saved x20 alone is not evidence of a receiver. Look past the frame
// and an optional metadata request to the first actual use of self.
function readsReceiver(r2: Radare2Interface, target: number) {
  const ops = r2.getOpsAt?.(target, 8);
  if (
    !ops || ops.length !== 8 ||
    ops.some((o, i) => o.size !== 4 || o.addr !== target + 4 * i)
  ) return false;
  const [stack, saved, frame, fp, first, call, copy, use] = ops;
  if (
    !stack.opcode?.startsWith("sub sp, sp, ") ||
    !saved.opcode?.startsWith("stp x20, x19, [sp, ") ||
    !frame.opcode?.startsWith("stp x29, x30, [sp, ") ||
    !fp.opcode?.startsWith("add x29, sp, ")
  ) return false;
  return /^ldrb w\d+, \[x20\]$/.test(first.opcode ?? "") ||
    (first.opcode === "mov x0, 0" && call.mnemonic === "bl" &&
      copy.opcode === "mov x1, x0" && use.opcode === "mov x0, x20");
}

// An indirect witness can forward its receiver untouched to a concrete
// getter. ESIL sees x0,x1 first read by the store after bl. These are
// the two words of the returned String, not two incoming arguments.
function forwardedString(
  fn: FunctionNode,
  ir: IRFunction,
  r2: Radare2Interface,
  owner: string,
  member: string,
  result: TypeInfo,
): boolean {
  const ops = savedGetter(r2, ir.addr, 9, "ret");
  const call = ops?.[0], target = call?.jump;
  if (
    !target || target % 4 || target === ir.addr || call?.mnemonic !== "bl" ||
    call.type !== "call" || ops?.[1].opcode !== "stp x0, x1, [x19]" ||
    !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(owner)
  ) return false;
  const vars = r2.getFunctionVars?.(ir.addr);
  if (
    !Array.isArray(vars) ||
    vars.some((v) => typeof v?.ref === "string" && /^[xw][01]$/.test(v.ref))
  ) {
    return false;
  }
  const sig = r2.getFunctionSignature?.(target);
  if (
    sig?.reflowExactSignature || sig?.reflowNativeSourceSignature ||
    sig?.reflowDisplayName || sig?.reflowReturnRegister ||
    sig?.args?.length || sig?.argc || sig?.ret || sig?.return
  ) return false;
  const names = r2.getMangledNames?.(target) ?? [];
  for (const name of names) {
    const info = swiftSymbolInfo(name);
    if (
      info?.kind !== "getter" || info.owner !== owner ||
      info.path.at(-2) !== member || info.result !== "String" ||
      info.isStatic || info.isAsync || info.throws || info.params.length ||
      info.wrappers.length
    ) return false;
  }
  if (!names.length) {
    // In a stripped image keep the actual destination. Require a Swift
    // implementation using the incoming x20 before naming its receiver.
    const cc = r2.getCallConventionRegs?.(target);
    if (
      !sig || cc?.self !== "x20" || cc.ret !== "x0" ||
      !readsReceiver(r2, target)
    ) return false;
  }
  // Keep the witness separate from the implementation. A property body
  // returning self.id would recursively invoke itself.
  const range = fn.addrRange;
  const input = new TypeInfo(owner, 0);
  const value = new VarRefExpr(range, "value", input);
  let expr: ExprNode;
  if (names.length) {
    expr = new MemberAccessExpr(range, value, member, result);
  } else {
    const invoke = new CallExpr(
      range,
      "func_" + target.toString(16),
      [value],
      result,
    );
    invoke.targetAddr = target;
    expr = invoke;
  }
  return valueFunction(fn, ir.addr, input, result, expr);
}

function storedFieldGetter(
  fn: FunctionNode,
  address: number,
  owner: string,
  name: string,
  result: TypeInfo,
) {
  const input = new TypeInfo(owner, 0);
  const value = new VarRefExpr(fn.addrRange, "value", input);
  const field = new MemberAccessExpr(fn.addrRange, value, name, result);
  valueFunction(fn, address, input, result, field);
  fn.signature.returnTypeSource = "r2";
  return true;
}

// A tagged optional is copied as raw bits even when the payload is a
// floating value. Both transfers must reach x8 without clobbering either
// register. A one-byte payload and its tag can share a halfword transfer.
function taggedCopy(
  r2: Radare2Interface,
  address: number,
  type: string,
) {
  const payload = type.match(/^(U?Int(?:8|16|32|64)?|Float|Double)\?$/)?.[1];
  const scalar = payload && swiftScalarTypeInfo(payload);
  if (!scalar) return;
  const bytes = scalar.size / 8;
  const count = bytes === 1 ? 3 : 5;
  const ops = getterBody(r2, address, count);
  if (ops?.length !== count || ops[count - 1].opcode !== "ret") return;
  const load = ops[0].opcode?.match(
    /^ldr(h?) ([wx])(\d+), \[x20(?:, (0x[\da-f]+|\d+))?\]$/,
  );
  if (!load || Number(load[3]) >= 18 || load[3] === "8") return;
  const offset = Number(load[4] ?? 0);
  const dest = load[1] + " " + load[2] + load[3];
  if (
    load[1] !== (bytes <= 2 ? "h" : "") ||
    load[2] !== (bytes === 8 ? "x" : "w") ||
    ops[count === 3 ? 1 : 2].opcode !== "str" + dest + ", [x8]"
  ) return;
  if (bytes > 1) {
    const tag = ops[1].opcode?.match(
      /^ldrb w(\d+), \[x20, (0x[\da-f]+|\d+)\]$/,
    );
    const store = ops[3].opcode?.match(
      /^strb w(\d+), \[x8, (0x[\da-f]+|\d+)\]$/,
    );
    if (
      !tag || !store || tag[1] === "8" || Number(tag[1]) >= 18 ||
      tag[1] === load[3] || store[1] !== tag[1] ||
      Number(tag[2]) !== offset + bytes || Number(store[2]) !== bytes
    ) return;
  }
  return { offset, result: new TypeInfo(type, scalar.size + 8) };
}

// The retained word must come from the same field as the result. For an
// optional String this is the second word of a full 16-byte vector copy.
function retainedCopy(
  r2: Radare2Interface,
  address: number,
  type: string,
) {
  const string = type === "String?";
  const element = type.match(/^\[(\w+)\]$/)?.[1];
  if (
    !string && (!element ||
      (element !== "String" && !swiftScalarTypeInfo(element)))
  ) return;
  const count = string ? 4 : 3;
  const ops = getterBody(r2, address, count);
  if (ops?.length !== count || !retainsBridge(r2, ops[count - 1])) return;
  const word = ops[0].opcode?.match(/^ldr x0, \[x20(?:, (0x[\da-f]+|\d+))?\]$/);
  if (!word) return;
  const offset = Number(word[1] ?? 0);
  if (string) {
    const pair = ops[1].opcode?.match(
      /^ldu?r q0, \[x20(?:, (0x[\da-f]+|\d+))?\]$/,
    );
    if (
      !pair || Number(pair[1] ?? 0) + 8 !== offset ||
      ops[2].opcode !== "str q0, [x8]"
    ) return;
    return { offset: offset - 8, result: new TypeInfo(type, 128) };
  }
  if (ops[1].opcode !== "str x0, [x8]") return;
  return { offset, result: new TypeInfo(type, 64) };
}

// A local getter has no requirement name or result signature. Preserve the
// address-based function and express exactly the scalar field it returns.
export function recoverSwiftSlotGetter(
  fn: FunctionNode,
  ir: IRFunction,
  r2: Radare2Interface,
): boolean {
  const cc = ir.callingConvention;
  if (
    fn.swiftWitnesses?.length !== 1 || fn.receiver ||
    fn.symbolAliases?.length ||
    cc?.name !== "swift" || cc.self !== "x20" || cc.ret !== "x0" ||
    ir.basicBlocks.size !== 1 || ir.entryBlock.endAddr !== ir.addr + 8 ||
    ir.entryBlock.successors.size || ir.attributes.variadic ||
    ir.attributes.interrupt || ir.summary?.doesNotReturn || ir.isAsync ||
    ir.exceptionHandlers.length ||
    ir.args.some((arg) => arg.ref !== "x20" || arg.name !== "self")
  ) return false;
  const slots = r2.getSwiftProtocolSlots?.(ir.addr);
  if (
    slots?.length !== 1 || slots[0].kind !== "getter" ||
    !slots[0].instance || slots[0].async || slots[0].generic ||
    slots[0].conditional ||
    r2.getMangledNames?.(ir.addr)?.length
  ) return false;
  const sig = r2.getFunctionSignature?.(ir.addr);
  if (
    sig?.reflowExactSignature || sig?.reflowNativeSourceSignature ||
    sig?.reflowReturnRegister || sig?.reflowDisplayName || sig?.ret ||
    sig?.return || sig?.args?.length || sig?.argc
  ) return false;
  const ops = r2.getOpsAt?.(ir.addr, 2);
  if (
    ops?.length !== 2 || ops[1].opcode !== "ret" ||
    ops.some((op, i) => op.addr !== ir.addr + i * 4 || op.size !== 4)
  ) return false;
  const load = ops[0].opcode?.match(
    /^ldr([bh]?) ([wx])0, \[x20(?:, (0x[\da-f]+|\d+))?\]$/,
  );
  if (!load || (load[1] && load[2] !== "w")) return false;
  const offset = Number(load[3] ?? 0);
  const width = load[1] === "b"
    ? 8
    : load[1] === "h"
    ? 16
    : load[2] === "w"
    ? 32
    : 64;
  const owner = slots[0].owner;
  const layout = swiftStructLayout(r2.getClassFacts?.() ?? [], owner);
  const fields = layout?.fields.filter((f) => f.offset === offset);
  if (fields?.length !== 1 || !/^[a-zA-Z_]\w*$/.test(fields[0].name)) {
    return false;
  }
  const type = fields[0].type?.match(/^Swift\.(U?Int(8|16|32|64)?)$/);
  if (!type || Number(type[2] ?? 64) !== width) return false;
  const result = new TypeInfo(type[1], width);
  return storedFieldGetter(fn, ir.addr, owner, fields[0].name, result);
}

/** Lift complete ARM64 getter bodies only after proving the indirect result. */
export function recoverSwiftWitnessGetter(
  fn: FunctionNode,
  ir: IRFunction,
  r2: Radare2Interface,
): boolean {
  const cc = ir.callingConvention;
  if (
    cc?.name !== "swift" || cc.self !== "x20" || cc.ret !== "x0" ||
    ir.basicBlocks.size !== 1 || ir.attributes.variadic ||
    ir.attributes.interrupt ||
    ir.summary?.doesNotReturn || ir.isAsync || ir.exceptionHandlers.length
  ) return false;
  const extra = ir.args.filter((a) => a.ref !== "x20" || a.name !== "self");
  if (
    extra.length &&
    (extra.length !== 2 ||
      extra.some((a, i) =>
        a.ref !== "x" + i || a.name !== "arg" + (i + 1) ||
        !isAbiWidthFallbackParameter({ ...a, ref: "x" + i }, () => 64)
      ))
  ) return false;
  const aliases = r2.getMangledNames?.(ir.addr) ?? [];
  if (!aliases.length && !fn.swiftWitnesses?.length) return false;
  const signature = r2.getFunctionSignature?.(ir.addr);
  if (
    signature?.reflowExactSignature || signature?.reflowNativeSourceSignature ||
    signature?.reflowReturnRegister || signature?.reflowDisplayName ||
    signature?.args?.length || signature?.argc
  ) return false;
  const witnesses = r2.getSwiftWitnesses?.(ir.addr);
  const type = witnesses?.[0]?.associatedResult;
  const iterator = witnesses?.length === 1 &&
    witnesses[0].requirement.owner === "Swift.IteratorProtocol" &&
    witnesses[0].requirement.kind === "function" &&
    witnesses[0].member === "next" &&
    witnesses[0].requirement.result === "A.Element?";
  // afsj can already report the concrete return type of a Swift witness.
  // A matching type confirms the metadata, but never overrides a prototype.
  if (
    !witnesses || !type ||
    (signature?.ret && signature.ret !== type) ||
    (signature?.return && signature.return !== type) ||
    witnesses.some((w) =>
      w.conditional || w.associatedResult !== type ||
      w.requirement.isStatic || w.requirement.isAsync || w.requirement.throws ||
      w.requirement.params.length ||
      (!iterator && (w.requirement.kind !== "getter" ||
        !/^A\.[a-zA-Z_]\w*$/.test(w.requirement.result ?? "") ||
        !/^[a-zA-Z_]\w*\.getter$/.test(w.member) ||
        w.requirement.path.slice(-2).join(".") !== w.member))
    )
  ) return false;
  for (const alias of aliases) {
    if (!/(?:vg|yF)TW(?:Tm)?$/.test(alias)) return false;
    const symbol = swiftSymbolInfo(alias);
    if (
      symbol?.kind !== (iterator ? "function" : "getter") ||
      symbol.isStatic || symbol.isAsync ||
      symbol.throws || symbol.params.length ||
      !witnesses.some((w) =>
        w.owner === symbol.owner && w.requirement.result === symbol.result &&
        w.member === symbol.path.slice(iterator ? -1 : -2).join(".")
      )
    ) return false;
  }

  const owner = witnesses[0].owner;
  if (iterator || type.endsWith("?") || type.startsWith("[")) {
    if (extra.length || witnesses.length !== 1) return false;
    const copy = taggedCopy(r2, ir.addr, type) ??
      retainedCopy(r2, ir.addr, type);
    if (!copy) return false;
    const layout = swiftStructLayout(r2.getClassFacts?.() ?? [], owner);
    const fields = layout?.fields.filter((f) => f.offset === copy.offset);
    const reflected = type.startsWith("[")
      ? "[Swift." + type.slice(1)
      : "Swift." + type;
    if (
      fields?.length !== 1 || fields[0].type !== reflected ||
      !/^[a-zA-Z_]\w*$/.test(fields[0].name)
    ) return false;
    return storedFieldGetter(fn, ir.addr, owner, fields[0].name, copy.result);
  }
  const ops = getterBody(r2, ir.addr);
  if (!ops) return false;
  const copy =
    type === "UUID" && ops[0].mnemonic === "stp" && copiesUUID(r2, ops[0].addr)
      ? { type, offset: 0 }
      : copySource(ops, type, r2);
  const source = copy?.type;
  const identity = source === "Self";
  const result = identity
    ? new TypeInfo("T", 8)
    : type === "String"
    ? swiftStringTypeInfo()
    : type === "UUID"
    ? new TypeInfo(type, 0)
    : swiftScalarTypeInfo(type);
  if (!result) return false;
  // Enum id and rawValue can share a body. Other shared getters
  // cannot establish a unique property declaration.
  const raw = witnesses.some((w) =>
    w.requirement.owner === "Swift.RawRepresentable" &&
    w.member === "rawValue.getter"
  );
  const member = raw ? "rawValue" : witnesses[0].member.split(".")[0];
  if (
    type === "String" && witnesses.length === 1 && ops[0].addr === ir.addr &&
    ops[0].mnemonic === "stp" &&
    forwardedString(fn, ir, r2, owner, member, result)
  ) return true;
  if (extra.length) return false;
  // A single reflected struct can name a verified copy directly. Emitting
  // self.id inside id would recurse when the protocol uses a stored property.
  const layout = witnesses.length === 1 && source === type && type !== "Self"
    ? swiftStructLayout(r2.getClassFacts?.() ?? [], owner)
    : undefined;
  const fields = layout?.fields.filter((f) => f.offset === copy?.offset);
  const field = fields?.length === 1 ? fields[0] : undefined;
  const direct = field?.type === "Swift." + type &&
    /^[a-zA-Z_]\w*$/.test(field.name);
  // The pointer fallback below dereferences the start of the receiver.
  // It cannot represent a displacement without a verified field.
  if (copy?.offset && !direct) return false;
  if (direct && field.name === member) {
    return storedFieldGetter(fn, ir.addr, owner, member, result);
  }
  if (!source || direct) {
    if (
      (!direct && type !== "String" && type !== "CGFloat") ||
      witnesses.some((w) =>
        w.owner !== owner ||
        (w.member !== member + ".getter" &&
          !(raw && w.requirement.owner === "Swift.Identifiable" &&
            w.member === "id.getter"))
      )
    ) return false;
    let body;
    if (direct) {
      const range = fn.addrRange;
      body = new ReturnNode(
        range,
        new MemberAccessExpr(
          range,
          new VarRefExpr(range, "self"),
          field.name,
          result,
        ),
      );
    } else if (
      type === "String" && ops[0].mnemonic === "stp" && witnesses.length === 1
    ) {
      body = stringCallGetter(fn, r2, ops[0].addr, owner, member, result);
    } else if (
      type === "String" && ops[0].mnemonic === "sub" && witnesses.length === 1
    ) {
      const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
      if (!cases) return false;
      const values = swiftLiteralGetterValues(
        r2,
        ops[0].addr,
        cases.length,
        importedCall,
      );
      if (values) body = swiftEnumReturns(fn, result, cases, values);
    } else if (/^(?:ldrb|mov|adrp)$/.test(ops[0].mnemonic ?? "")) {
      const cases = swiftEnumCases(r2.getClassFacts?.() ?? [], owner);
      if (cases) body = swiftEnumGetterBody(fn, result, cases, ops[0].addr, r2);
    }
    if (!body) return false;
    fn.name = fn.signature.name = owner + "." + member;
    fn.receiver = { name: "self", storage: "x20", owner };
    fn.signature.memberOf = owner;
    fn.signature.returnType = result;
    fn.signature.returnTypeSource = "swift-mangled";
    fn.signature.parameters = [];
    fn.swiftProperty = member;
    fn.body.statements = [body];
    return true;
  }
  if (identity) {
    const facts = r2.getClassFacts?.() ?? [];
    if (
      !witnesses.every((w) => (swiftEnumCases(facts, w.owner)?.length ?? 0) > 1)
    ) return false;
  }
  // With several conformers no member name or struct layout is unique.
  // Describe just the stored value. The generic identity is valid when
  // every associated type is its own receiver and the tag is copied whole.
  const range = fn.addrRange;
  const input = new TypeInfo(
    identity ? "T" : "UnsafePointer<" + source + ">",
    identity ? 8 : 64,
  );
  const value = new VarRefExpr(range, "value", input);
  let expr: ExprNode = identity
    ? value
    : new MemberAccessExpr(range, value, "pointee");
  if (type !== source) expr = new CallExpr(range, type, [expr], result);
  if (identity) fn.signature.swiftTypeParameters = ["T"];
  return valueFunction(fn, ir.addr, input, result, expr);
}
