import {
  CallExpr,
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  type IRFunction,
  IRMemoryRef,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { classMethodsAt, type CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import { swiftBoxFrame } from "./SwiftBoxFrame.ts";
import { type SwiftSymbolInfo, swiftSymbolInfo } from "./SwiftDemangler.ts";

function word(type?: string) {
  return type && /^Swift\.U?Int(?:64)?$/.test(type);
}

// Prove a one-call wrapper from the receiver's class metadata to the
// function pointer. Keep dispatch virtual even when the class has an
// implementation at a known address, since the argument may be a subclass.
export function recoverSwiftVTableCall(
  ast: FunctionNode,
  ir: IRFunction,
  caller: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
  r2: Pick<Radare2Interface, "getMangledNames" | "getFunctionSignature">,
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
  const values = new Map<string, number | "metadata" | "method">();
  params.forEach((_, i) => values.set("x" + i, i));
  let slot: number | undefined;
  let loadedMetadata = false;
  let i = frame.start;
  for (; i < ops.length - 1 && !ops[i].isCall(); i++) {
    const op = ops[i];
    const [dst, src] = op.operands;
    if (
      op.operands.length !== 2 || !(dst instanceof IRRegister) ||
      !/^x(?:[0-9]|1[0-7]|20)$/.test(dst.name)
    ) return false;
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
      base === "metadata" && slot === undefined &&
      src.offset > 0 && src.offset % 8 === 0
    ) {
      slot = src.offset / 8;
      values.set(dst.name, "method");
    } else return false;
  }
  const call = ops[i++];
  const target = call.operands[0];
  if (
    !slot || !call.isCall() || call.mnemonic !== "blr" ||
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
  const methods = classes[0].methods.filter((m) => m.swiftSlot === slot);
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
