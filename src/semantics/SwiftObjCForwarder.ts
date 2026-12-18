import {
  CallExpr,
  type ExprNode,
  type FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRFunction, IRRegister, TypeInfo } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { normalizeObjectiveCRuntimeName } from "./ObjectiveCRuntime.ts";
import { objectiveCSignature } from "./ObjectiveCSignature.ts";
import { swiftBoxFrame } from "./SwiftBoxFrame.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import { transferSwiftRegisters } from "./SwiftDirectResults.ts";
import { swiftSourceType } from "./SwiftTypes.ts";

// The bridge receives self in x0, _cmd in x1, and Swift expects self in
// x20. Names alone cannot distinguish the bridge from an inlined method.
export function recoverSwiftObjCForwarder(
  ast: FunctionNode,
  fn: IRFunction,
  r2: Pick<
    Radare2Interface,
    | "getObjCMethodAt"
    | "getObjCMethodEncoding"
    | "getMangledNames"
    | "getFunctionSignature"
  >,
): boolean {
  const ops = fn.entryBlock?.instructions;
  if (
    fn.basicBlocks.size !== 1 || !ops?.at(-1)?.isReturn() ||
    ops.at(-1)?.mnemonic !== "ret" || ops.at(-1)?.operands.length ||
    ops.some((i) => i.unlifted?.length || i.sourceStatement || i.sourceReturn)
  ) return false;
  const calls = ops.filter((i) => i.isCall());
  if (
    calls.length !== 3 ||
    calls.some((i) =>
      i.conditionalCall || i.mnemonic !== "bl" || i.callTargetAddr === undefined
    ) ||
    normalizeObjectiveCRuntimeName(calls[0].callTarget ?? "") !==
      "objc_retain" ||
    normalizeObjectiveCRuntimeName(calls[2].callTarget ?? "") !== "objc_release"
  ) return false;
  const frame = swiftBoxFrame(ops, true);
  if (!frame?.saved.has("x20")) return false;
  const method = r2.getObjCMethodAt?.(fn.addr);
  const target = calls[1].callTargetAddr!;
  if (
    method?.lang !== "objc" || target === fn.addr ||
    r2.getFunctionSignature?.(fn.addr)?.reflowExactSignature ||
    r2.getFunctionSignature?.(target)?.reflowExactSignature
  ) return false;
  const names = r2.getMangledNames?.(target);
  const aliases = r2.getMangledNames?.(fn.addr);
  if (
    names?.length !== 1 || !aliases || aliases.length > 1 ||
    aliases.length && aliases[0] !== names[0] + "To"
  ) return false;
  const info = swiftSymbolInfo(names[0]);
  const encoding = r2.getObjCMethodEncoding?.(method.name);
  const signature = encoding && objectiveCSignature(method.name, encoding);
  if (
    !signature || info?.kind !== "function" || info.ownerKind !== "Class" ||
    info.owner !== method.owner || info.isStatic || info.isAsync ||
    info.throws ||
    info.wrappers.length || !info.result ||
    info.params.length !== signature.parameters.length ||
    info.abiParams.length !== info.params.length
  ) return false;
  const member = info.path.at(-1)!;
  const selector = member + (info.params.length ? ":" : "") +
    info.labels.slice(1).map((label) => (label ?? "") + ":").join("");
  if (selector !== method.name || !/^[A-Za-z_]\w*$/.test(member)) return false;
  const matches = (type: TypeInfo, name: string, nominal?: string) =>
    nominal === "Swift." + name &&
    /^(?:U?Int(?:64)?|Double)$/.test(name) &&
    swiftSourceType(type.name) ===
      (name === "Int" || name === "UInt" ? name + "64" : name);
  if (
    !matches(signature.result, info.result, info.resultNominal?.name) ||
    signature.parameters.some((p, i) =>
      !matches(p.type, info.params[i], info.paramNominals?.[i]?.name)
    )
  ) return false;

  const range = ast.body.addrRange;
  const receiver = new VarRefExpr(
    range,
    "receiver",
    new TypeInfo(method.owner, 64),
  );
  const args = info.params.map((type, i) =>
    new VarRefExpr(range, "arg" + (i + 1), new TypeInfo(type, 64))
  );
  const values = new Map<string, ExprNode>([["x0", receiver]]);
  signature.parameters.forEach((p, i) => values.set(p.register, args[i]));
  const result = new CallExpr(
    [calls[1].addr, calls[1].endAddr],
    member,
    args,
    new TypeInfo(info.result, 64),
  );
  result.targetAddr = target;
  result.callKind = "swift-instance";
  result.receiver = receiver;
  result.argumentLabels = info.labels.map((l) => l ?? "_");
  result.returnStorage = info.result === "Double" ? "d0" : "x0";
  let i = frame.start;
  for (const call of calls) {
    // All copies must be full width. Only saved registers may carry a
    // value across a call. No other effects are part of this bridge.
    while (i < ops.length && ops[i] !== call) {
      const op = ops[i++];
      const dst = op.operands[0];
      if (
        !(dst instanceof IRRegister) ||
        !/^(?:f?mov)$/.test(op.mnemonic ?? "") ||
        (!/^[xvd][0-7]$/.test(dst.name) &&
          !frame.saved.has(dst.name.replace(/^v/, "d"))) ||
        !transferSwiftRegisters(values, [op])
      ) return false;
    }
    if (ops[i++] !== call) return false;
    if (call === calls[1]) {
      if (
        values.get("x20") !== receiver ||
        signature.parameters.some(({ register }, j) => {
          const slot = register.startsWith("x")
            ? "x" + (Number(register.slice(1)) - 2)
            : register;
          return values.get(slot) !== args[j];
        })
      ) return false;
    } else if (values.get("x0") !== receiver) return false;
    for (const reg of values.keys()) {
      if (!frame.saved.has(reg)) values.delete(reg);
    }
    if (call === calls[0]) values.set("x0", receiver);
    if (call === calls[1]) values.set(result.returnStorage, result);
  }
  const restore = ops[i++];
  if (
    restore?.mnemonic !== "mov" || !transferSwiftRegisters(values, [restore]) ||
    values.get(result.returnStorage) !== result
  ) return false;
  for (; i < ops.length - 1; i++) if (!frame.restore(ops[i])) return false;
  if (frame.saved.size) return false;

  // Present the wrapper separately, avoiding a recursive self-call.
  ast.name = "objc_" + member;
  ast.objcBridgeSelector = method.name;
  ast.signature.name = ast.name;
  ast.receiver = undefined;
  ast.signature.memberOf = undefined;
  ast.signature.isStaticMember = false;
  ast.signature.parameters = [
    { name: receiver.name, storage: "x0", type: receiver.typeInfo! },
    ...args.map((arg, j) => ({
      name: arg.name,
      label: info.labels[j],
      storage: signature.parameters[j].register,
      type: arg.typeInfo!,
    })),
  ];
  ast.signature.returnType = result.typeInfo!;
  ast.body.statements = [new ReturnNode(range, result)];
  return true;
}
