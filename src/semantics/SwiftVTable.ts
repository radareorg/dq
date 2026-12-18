import {
  BinaryExpr,
  CallExpr,
  ConstExpr,
  type ExprNode,
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  IRConstant,
  type IRFunction,
  IRMemoryRef,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator, type FunctionType } from "../ir/IRTypes.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import {
  classMethodsAt,
  type CPlusPlusClassFact,
  hasSwiftSlot,
} from "./CPlusPlusTypes.ts";
import { swiftBoxFrame } from "./SwiftBoxFrame.ts";
import { type SwiftSymbolInfo, swiftSymbolInfo } from "./SwiftDemangler.ts";

function word(type?: string) {
  return type && /^Swift\.U?Int(?:64)?$/.test(type);
}

// A merged body can still have a common scalar ABI. Match the multiset
// of owners to the slots before propagating types, never names or labels.
export function applySharedSwiftMethodTypes(
  sig: FunctionType,
  aliases: readonly string[],
  entries: ReturnType<typeof classMethodsAt>,
) {
  if (aliases.length < 2 || aliases.length !== entries.length) return;
  const methods = aliases.map(swiftSymbolInfo);
  const [first] = methods;
  if (
    !first?.result || !word(first.resultNominal?.name) ||
    first.params.length > 8 ||
    entries.some(({ method }) => !hasSwiftSlot(method) || method.isStatic) ||
    methods.some((m) =>
      m?.kind !== "function" || m.ownerKind !== "Class" || m.isStatic ||
      m.throws || m.isAsync || m.wrappers.length ||
      m.params.length !== first.params.length ||
      m.abiParams.length !== m.params.length ||
      m.resultNominal?.name !== first.resultNominal?.name ||
      m.params.some((_, i) =>
        !word(m.paramNominals?.[i]?.name) ||
        m.paramNominals?.[i]?.name !== first.paramNominals?.[i]?.name
      )
    )
  ) return;
  const owners = entries.map(({ cls }) => cls.name).sort();
  if (
    methods.map((m) => m?.owner).sort().some((name, i) => name !== owners[i])
  ) return;
  if (sig.returnTypeSource === "default") {
    sig.returnType = new TypeInfo(first.result, 64);
    sig.returnTypeSource = "swift-mangled";
  }
  for (const [i, type] of first.params.entries()) {
    const p = sig.parameters.find((p) => p.storage === "x" + i);
    if (p?.weakType) {
      p.type = new TypeInfo(type, 64);
      p.weakType = false;
    }
  }
}

// An override can end with a tail branch to its immediate superclass.
// Check both slot records and the entire transfer, including any arithmetic
// on the forwarded argument. A jump to a shared helper is insufficient.
export function recoverSwiftSuperCall(
  ast: FunctionNode,
  ir: IRFunction,
  caller: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
  r2: Pick<Radare2Interface, "getMangledNames" | "getFunctionSignature">,
): boolean {
  const ops = ir.entryBlock?.instructions;
  const branch = ops?.at(-1);
  const target = branch?.jump;
  const cc = ir.callingConvention;
  if (
    !caller.owner || caller.ownerKind !== "Class" ||
    caller.kind !== "function" ||
    caller.isStatic || caller.throws || caller.isAsync ||
    caller.wrappers.length ||
    !word(caller.resultNominal?.name) || !caller.result ||
    caller.params.length !== 1 || !word(caller.paramNominals?.[0]?.name) ||
    caller.abiParams.length !== 1 || ir.receiver?.owner !== caller.owner ||
    cc?.name !== "swift" || cc.self !== "x20" || cc.args[0] !== "x0" ||
    cc.ret !== "x0" || ir.attributes.variadic || ir.attributes.interrupt ||
    ir.exceptionHandlers.length || ir.basicBlocks.size !== 1 ||
    ir.entryBlock.successors.size || !branch?.isJump() ||
    branch.mnemonic !== "b" ||
    branch.fail !== undefined || !target || target === ir.addr ||
    ops.length > 2 ||
    ops.some((op, i) =>
      op.addr !== ir.addr + 4 * i || op.endAddr !== op.addr + 4 ||
      op.unlifted?.length || op.sourceReturn || op.sourceStatement
    )
  ) return false;
  const source = classMethodsAt(facts, ir.addr);
  const bases = classMethodsAt(facts, target);
  if (source.length !== 1 || bases.length !== 1) return false;
  const { cls, method } = source[0];
  const base = bases[0];
  const names = r2.getMangledNames?.(target);
  if (
    cls.name !== caller.owner || cls.swiftSuperclass !== base.cls.name ||
    !hasSwiftSlot(method) || method.swiftSlot !== base.method.swiftSlot ||
    method.swiftRelativeSlot !== base.method.swiftRelativeSlot ||
    (method.swiftRelativeSlot !== undefined && base.method.swiftOverride) ||
    method.swiftOverride !== base.cls.name || method.isStatic ||
    base.method.isStatic ||
    names?.length !== 1 || r2.getMangledNames?.(ir.addr)?.length !== 1 ||
    r2.getFunctionSignature?.(target)?.reflowExactSignature
  ) return false;
  const parent = swiftSymbolInfo(names[0]);
  const member = parent?.path.at(-1);
  if (
    !parent || parent.kind !== "function" || parent.ownerKind !== "Class" ||
    parent.owner !== base.cls.name || parent.throws || parent.isAsync ||
    parent.isStatic || parent.wrappers.length || !member ||
    !/^[a-zA-Z_]\w*$/.test(member) ||
    member !== caller.path.at(-1) || parent.params.length !== 1 ||
    parent.labels[0] !== caller.labels[0] ||
    parent.paramNominals?.[0]?.name !== caller.paramNominals?.[0]?.name ||
    parent.resultNominal?.name !== caller.resultNominal?.name
  ) return false;
  const args = ast.signature.parameters.filter((p) => p.storage !== "x20");
  if (args.length !== 1 || args[0].storage !== "x0") return false;
  const type = new TypeInfo(caller.params[0], 64);
  let value: ExprNode = new VarRefExpr(ast.addrRange, args[0].name, type);
  if (ops.length === 2) {
    const op = ops[0], [dst, src, imm] = op.operands;
    if (
      (op.mnemonic !== "add" && op.mnemonic !== "sub") ||
      op.operands.length !== 3 ||
      !(dst instanceof IRRegister && dst.name === "x0") ||
      !(src instanceof IRRegister && src.name === "x0") ||
      !(imm instanceof IRConstant) ||
      !op.bytes || !/^[a-f\d]{4}[0-3][a-f\d](91|d1)$/i.test(op.bytes) ||
      Number(imm.value) < 0 || Number(imm.value) > 4095
    ) return false;
    const range: [number, number] = [op.addr, op.endAddr];
    const adjusted = new BinaryExpr(
      range,
      op.mnemonic === "add" ? BinaryOperator.Add : BinaryOperator.Sub,
      value,
      new ConstExpr(range, imm.value, type),
      type,
    );
    adjusted.wrapsInteger = true;
    value = adjusted;
  }
  const result = new TypeInfo(caller.result, 64);
  const invoke = new CallExpr(
    [branch.addr, branch.endAddr],
    member,
    [value],
    result,
  );
  invoke.callKind = "swift-instance";
  invoke.receiver = new VarRefExpr(ast.addrRange, "super");
  invoke.targetAddr = target;
  invoke.argumentLabels = parent.labels.map((l) => l ?? "_");
  args[0].type = type;
  args[0].weakType = false;
  ast.signature.returnType = result;
  ast.body.statements = [new ReturnNode(ast.addrRange, invoke)];
  return true;
}

// The first word of the class's stored bounds holds the runtime offset
// of its immediate members. Verify the reference, not the initial zero
// contents of that word in the image.
function matchesSwiftBounds(
  cls: CPlusPlusClassFact,
  at: number,
  slot: number,
  r2: Pick<Radare2Interface, "readReadOnlyBytes">,
): boolean {
  const desc = cls.swiftDescriptor;
  if (
    !desc || desc % 4 || !cls.swiftSuperclass || !Number.isSafeInteger(at) ||
    at <= 0 || at % 8
  ) return false;
  const bytes = r2.readReadOnlyBytes?.(desc, 36);
  if (bytes?.length !== 36) return false;
  const view = new DataView(Uint8Array.from(bytes).buffer);
  const rel = view.getInt32(24, true);
  const flags = view.getUint32(0, true);
  return ((flags & 0xa000001f) >>> 0) === 0xa0000010 &&
    !!rel && desc + 24 + rel === at && slot < view.getUint32(32, true);
}

// Prove a one-call wrapper from the receiver's class metadata to the
// function pointer. Keep dispatch virtual even when the class has an
// implementation at a known address, since the argument may be a subclass.
export function recoverSwiftVTableCall(
  ast: FunctionNode,
  ir: IRFunction,
  caller: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
  r2: Pick<
    Radare2Interface,
    "getMangledNames" | "getFunctionSignature" | "readReadOnlyBytes"
  >,
): boolean {
  const receiver = caller.paramNominals?.[0];
  const params = ast.signature.parameters;
  const ops = ir.entryBlock?.instructions;
  if (
    receiver?.kind !== "Class" || caller.owner || caller.kind !== "function" ||
    caller.wrappers.length || caller.throws || caller.isAsync ||
    !word(caller.resultNominal?.name) || !caller.result ||
    caller.params.length > 8 || caller.params.length !== params.length ||
    caller.abiParams.length !== params.length ||
    params.some((p, i) =>
      p.storage !== "x" + i ||
      (i > 0 && !word(caller.paramNominals?.[i]?.name))
    ) ||
    ir.basicBlocks.size !== 1 || ir.entryBlock.successors.size ||
    ir.attributes.interrupt || ir.attributes.variadic ||
    ir.exceptionHandlers.length ||
    ir.callingConvention?.name !== "swift" ||
    ir.callingConvention.self !== "x20" || ir.callingConvention.ret !== "x0" ||
    params.some((_, j) => ir.callingConvention?.args[j] !== "x" + j) ||
    !ops?.at(-1)?.isReturn() || ops.at(-1)?.mnemonic !== "ret" ||
    ops.at(-1)?.operands.length || ops.length > 32 ||
    ops.some((op, i) =>
      op.addr !== ir.addr + i * 4 || op.endAddr !== op.addr + 4 ||
      op.unlifted?.length || op.sourceStatement || op.sourceReturn
    ) ||
    r2.getMangledNames?.(ir.addr)?.length !== 1
  ) return false;
  const frame = swiftBoxFrame(ops);
  if (!frame?.saved.has("x20")) return false;
  const values = new Map<
    string,
    number | "metadata" | "method" | "page" | "bounds" | "immediate"
  >();
  params.forEach((_, i) => values.set("x" + i, i));
  let slot: number | undefined;
  let loadedMetadata = false;
  let page: number | undefined, bounds: number | undefined;
  let relative = false;
  let i = frame.start;
  for (; i < ops.length - 1 && !ops[i].isCall(); i++) {
    const op = ops[i];
    const [dst, src, rhs] = op.operands;
    if (
      !(dst instanceof IRRegister) ||
      !/^x(?:[0-9]|1[0-7]|20)$/.test(dst.name)
    ) return false;
    if (op.mnemonic === "add") {
      if (
        relative || slot !== undefined || op.operands.length !== 3 ||
        !(src instanceof IRRegister && rhs instanceof IRRegister) ||
        values.get(src.name) !== "metadata" ||
        values.get(rhs.name) !== "bounds" ||
        !op.bytes || !/^[a-f\d]{2}0[0-3][01][a-f\d]8b$/i.test(op.bytes)
      ) return false;
      values.set(dst.name, "immediate");
      relative = true;
      continue;
    }
    if (op.operands.length !== 2) return false;
    if (op.mnemonic === "adrp" && src instanceof IRConstant) {
      if (page !== undefined || slot !== undefined) return false;
      page = Number(src.value);
      if (!Number.isSafeInteger(page) || page < 0 || page % 4096) return false;
      values.set(dst.name, "page");
      continue;
    }
    if (op.mnemonic === "mov" && src instanceof IRRegister) {
      const source = values.get(src.name);
      if (source === undefined) return false;
      values.set(dst.name, source);
      continue;
    }
    // Only the unsigned immediate LDR form has no writeback here.
    if (
      op.mnemonic !== "ldr" || !(src instanceof IRMemoryRef) || src.index ||
      !src.base || !op.bytes || !/^[a-f\d]{4}[4-7][a-f\d]f9$/i.test(op.bytes)
    ) {
      return false;
    }
    const base = values.get(src.base.name);
    if (base === 0 && src.offset === 0 && !loadedMetadata) {
      loadedMetadata = true;
      values.set(dst.name, "metadata");
    } else if (
      base === "page" && page !== undefined && bounds === undefined &&
      src.offset >= 0 && src.offset < 4096 && src.offset % 8 === 0
    ) {
      bounds = page + src.offset;
      values.set(dst.name, "bounds");
    } else if (
      base === (relative ? "immediate" : "metadata") && slot === undefined &&
      src.offset >= (relative ? 0 : 8) && src.offset % 8 === 0
    ) {
      slot = src.offset / 8;
      values.set(dst.name, "method");
    } else return false;
  }
  const call = ops[i++];
  const target = call.operands[0];
  if (
    slot === undefined || relative !== (page !== undefined) ||
    !call.isCall() || call.mnemonic !== "blr" ||
    call.conditionalCall ||
    !(target instanceof IRRegister) || values.get(target.name) !== "method" ||
    values.get("x20") !== 0
  ) return false;
  for (; i < ops.length - 1; i++) if (!frame.restore(ops[i])) return false;
  if (frame.saved.size) return false;

  const classes = facts.filter((c) =>
    c.lang === "swift" && c.name === receiver.name
  );
  if (classes.length !== 1 || classes[0].swiftKind) return false;
  if (
    relative && (bounds === undefined ||
      !matchesSwiftBounds(classes[0], bounds, slot, r2))
  ) return false;
  const methods = classes[0].methods.filter((m) =>
    relative
      ? m.swiftRelativeSlot === slot && !m.swiftOverride
      : m.swiftSlot === slot
  );
  if (methods.length !== 1 || methods[0].isStatic) return false;
  const entry = methods[0];
  const aliases = r2.getMangledNames?.(entry.addr);
  if (
    aliases?.length !== 1 || classMethodsAt(facts, entry.addr).length !== 1 ||
    r2.getFunctionSignature?.(entry.addr)?.reflowExactSignature
  ) return false;
  const method = swiftSymbolInfo(aliases[0]);
  const name = method?.path.at(-1);
  if (
    !method || method.owner !== receiver.name || method.ownerKind !== "Class" ||
    method.kind !== "function" || method.isStatic || method.isAsync ||
    method.throws || method.wrappers.length || !name ||
    !/^[a-zA-Z_]\w*$/.test(name) ||
    method.params.length !== method.abiParams.length ||
    method.params.length > 8 ||
    method.resultNominal?.name !== caller.resultNominal?.name
  ) return false;
  const range = ast.addrRange;
  const types = caller.params.map((type, j) =>
    new TypeInfo(j ? type : receiver.name, 64)
  );
  const args: VarRefExpr[] = [];
  for (let j = 0; j < method.params.length; j++) {
    const index = values.get("x" + j);
    if (
      typeof index !== "number" || index === 0 ||
      method.paramNominals?.[j]?.name !== caller.paramNominals?.[index]?.name
    ) return false;
    args.push(new VarRefExpr(range, params[index].name, types[index]));
  }
  const result = new TypeInfo(caller.result, 64);
  const invoke = new CallExpr([call.addr, call.endAddr], name, args, result);
  invoke.callKind = "swift-instance";
  invoke.receiver = new VarRefExpr(range, params[0].name, types[0]);
  invoke.argumentLabels = method.labels.map((l) => l ?? "_");
  params.forEach((p, j) => {
    p.type = types[j];
    p.weakType = false;
  });
  ast.signature.returnType = result;
  ast.body.statements = [new ReturnNode(range, invoke)];
  return true;
}
