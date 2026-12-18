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
  type IRInstruction,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import { swiftBoxFrame } from "./SwiftBoxFrame.ts";
import { type SwiftSymbolInfo, swiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";

type Host = Pick<
  Radare2Interface,
  "getMangledNames" | "getFunctionSignature" | "getFunctionAt"
>;

function matches(
  op: IRInstruction | undefined,
  mnemonic: string,
  ...args: (string | number)[]
) {
  return op?.mnemonic === mnemonic && op.operands.length === args.length &&
    args.every((v, i) => {
      const arg = op.operands[i];
      return typeof v === "number"
        ? arg instanceof IRConstant && Number(arg.value) === v
        : arg instanceof IRRegister && arg.name === v;
    });
}

// A branch belongs to the immediately preceding call only when both of its
// destinations agree with the CFG. No intervening write to the error is safe.
function errorEdges(op: IRInstruction | undefined) {
  if (
    !op?.isJump() || op.jump === undefined || op.fail !== op.endAddr ||
    (op.mnemonic !== "cbnz" && op.mnemonic !== "cbz") ||
    !matches(op, op.mnemonic, "x21", op.jump)
  ) return;
  return op.mnemonic === "cbnz"
    ? { error: op.jump, success: op.fail }
    : { error: op.fail, success: op.jump };
}

function callBody(ir: IRFunction) {
  if (ir.basicBlocks.size > 12) return;
  const blocks = [...ir.basicBlocks.values()].sort((a, b) => a.addr - b.addr);
  const ops: IRInstruction[] = [];
  for (const b of blocks) {
    const last = b.instructions.at(-1);
    if (!last || b.switchOp || b.addr !== ir.addr + 4 * ops.length) return;
    for (const op of b.instructions) {
      if (
        op.addr !== ir.addr + 4 * ops.length || op.endAddr !== op.addr + 4 ||
        op.sourceReturn || op.sourceStatement || op.sourceCondition ||
        op.unlifted?.length || ops.length >= 64 ||
        (op !== last && (op.isJump() || op.isReturn()))
      ) return;
      ops.push(op);
    }
    const edges = errorEdges(last);
    const targets = new Set(
      edges
        ? [edges.error, edges.success]
        : last.isReturn()
        ? []
        : [last.isJump() ? last.jump : last.endAddr],
    );
    if (
      targets.size !== b.successors.size ||
      [...b.successors].some((s) =>
        !targets.has(s.addr) || ir.basicBlocks.get(s.addr) !== s
      )
    ) return;
  }
  const ret = ops.pop();
  if (!ret?.isReturn() || !matches(ret, "ret")) return;
  const frame = swiftBoxFrame(ops);
  if (!frame) return;
  const saved = new Set(frame.saved);
  const end = ops.length - saved.size / 2;
  for (const op of ops.slice(end)) if (!frame.restore(op)) return;
  if (frame.saved.size || end <= frame.start) return;
  return { saved, ops: ops.slice(frame.start, end), exit: ops[end].addr };
}

function scalarFunction(info: SwiftSymbolInfo) {
  return info.kind === "function" && !info.owner && info.path.length === 2 &&
    /^[a-zA-Z_]\w*$/.test(info.path[1]) && !info.isAsync &&
    !info.wrappers.length &&
    info.params.length === 1 && info.abiParams.length === 1 &&
    info.paramNominals?.[0]?.name === "Swift.Int";
}

function sourceCall(
  op: IRInstruction,
  argument: ExprNode,
  module: string,
  r2: Host,
) {
  const target = op.callTargetAddr;
  if (!op.isCall() || op.mnemonic !== "bl" || !target || target !== op.jump) {
    return;
  }
  const names = r2.getMangledNames?.(target);
  const info = names?.length === 1 && swiftSymbolInfo(names[0]);
  if (!info || !scalarFunction(info) || info.path[0] !== module) return;
  const sig = r2.getFunctionSignature?.(target);
  const fn = r2.getFunctionAt?.(target);
  if (
    (fn && (fn.addr !== target || fn.callconv !== "swift" ||
      fn.attributes?.noreturn || fn.attributes?.variadic ||
      fn.attributes?.interrupt)) ||
    sig?.reflowAsync || (sig?.args?.length ?? 0) > 1 ||
    sig?.reflowExactSignature || sig?.reflowNativeSourceSignature ||
    sig?.args?.some((a) => a.cc && a.cc !== "x0")
  ) return;
  const call = new CallExpr(
    [op.addr, op.endAddr],
    info.path[1],
    [argument],
    new TypeInfo("Int", 64),
  );
  call.argumentLabels = info.labels.map((l) => l ?? "_");
  call.argumentStorage = ["x0"];
  call.targetAddr = target;
  call.returnStorage = "x0";
  if (info.throws) call.swiftError = { storage: "x21", mode: "try" };
  return { info, call };
}

// A small typed error is passed in the low byte of x0 on failure. Both
// selects must use the same test and preserve the ordinary result on success.
function normalizesTypedError(
  ops: IRInstruction[],
  type: string,
  facts: readonly CPlusPlusClassFact[],
) {
  const [flag, mask, test, result, error] = ops;
  return ops.length === 5 && matches(flag, "mov", "w8", 1) &&
    matches(mask, "and", "x9", "x0", 255) &&
    matches(test, "cmp", "x21", 0) &&
    matches(result, "csel", "x0", "x9", "x0") && result.condCode === "ne" &&
    matches(error, "csel", "x21", "x8", "x21") && error.condCode === "ne" &&
    !!swiftEnumCases(facts, type);
}

function adjust(op: IRInstruction, value: ExprNode) {
  const imm = op.operands[2];
  if (
    (op.mnemonic !== "add" && op.mnemonic !== "sub") ||
    !(imm instanceof IRConstant) ||
    !matches(op, op.mnemonic, "x0", "x0", Number(imm.value)) ||
    !op.bytes || !/^[a-f\d]{4}[0-3][a-f\d](91|d1)$/i.test(op.bytes) ||
    Number(imm.value) < 0 || Number(imm.value) > 4095
  ) return;
  const result = new BinaryExpr(
    [op.addr, op.endAddr],
    op.mnemonic === "add" ? BinaryOperator.Add : BinaryOperator.Sub,
    value,
    new ConstExpr([op.addr, op.endAddr], imm.value, value.typeInfo),
    value.typeInfo,
  );
  result.wrapsInteger = true;
  return result;
}

export function recoverSwiftErrors(
  ast: FunctionNode,
  ir: IRFunction,
  caller: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
  r2: Host,
): boolean {
  const cc = ir.callingConvention;
  const [param] = ast.signature.parameters;
  if (
    !caller.throws || !ir.swiftThrows || !scalarFunction(caller) ||
    caller.resultNominal?.name !== "Swift.Int" ||
    ast.signature.parameters.length !== 1 || param.storage !== "x0" ||
    cc?.name !== "swift" || cc.args[0] !== "x0" || cc.ret !== "x0" ||
    cc.error !== "x21" || ir.attributes.variadic || ir.attributes.interrupt ||
    ir.attributes.noreturn || ir.isAsync || ir.summary?.doesNotReturn ||
    ir.exceptionHandlers.length ||
    r2.getMangledNames?.(ir.addr)?.length !== 1
  ) return false;
  const body = callBody(ir);
  if (!body || body.saved.has("x21")) return false;
  const { ops, exit } = body;
  let value: ExprNode = new VarRefExpr(ast.addrRange, param.name, param.type);
  for (let i = 0; i < ops.length;) {
    const site = sourceCall(ops[i++], value, caller.path[0], r2);
    if (
      !site?.info.throws || site.info.resultNominal?.name !== "Swift.Int" ||
      site.info.throwsType !== caller.throwsType
    ) return false;
    value = site.call;
    if (i === ops.length) break;
    const branch = errorEdges(ops[i]);
    if (branch) {
      if (branch.error !== exit || branch.success !== ops[i].endAddr) {
        return false;
      }
      i++;
    } else if (caller.throwsType) {
      if (!normalizesTypedError(ops.slice(i), caller.throwsType, facts)) {
        return false;
      }
      break;
    } else {
      const adjusted = adjust(ops[i], value);
      if (!adjusted || i + 1 !== ops.length) return false;
      value = adjusted;
      break;
    }
  }
  ast.body.statements = [new ReturnNode(ast.addrRange, value)];
  return true;
}
