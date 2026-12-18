import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  type ExprNode,
  ExprStmtNode,
  type FunctionNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  TryNode,
  VariableDeclNode,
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
  let allocation = 0;
  if (ops[0]?.mnemonic === "sub") {
    const imm = ops[0].operands[2];
    if (!(imm instanceof IRConstant)) return;
    allocation = Number(imm.value);
    if (
      allocation <= 0 ||
      !matches(ops.shift(), "sub", "sp", "sp", allocation) ||
      !matches(ops.pop(), "add", "sp", "sp", allocation)
    ) return;
  }
  const frame = swiftBoxFrame(ops, false, allocation);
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
    info.params.length <= 8 && info.abiParams.length === info.params.length &&
    info.abiParams.every((index, i) =>
      index === i && info.paramNominals?.[i]?.name === "Swift.Int"
    );
}

function sourceCall(
  op: IRInstruction | undefined,
  args: ExprNode[],
  module: string,
  r2: Host,
) {
  const target = op?.callTargetAddr;
  if (!op?.isCall() || op.mnemonic !== "bl" || !target || target !== op.jump) {
    return;
  }
  const names = r2.getMangledNames?.(target);
  const info = names?.length === 1 && swiftSymbolInfo(names[0]);
  if (
    !info || !scalarFunction(info) || info.path[0] !== module ||
    info.params.length !== args.length
  ) return;
  const storage = args.map((_, i) => "x" + i);
  const sig = r2.getFunctionSignature?.(target);
  const fn = r2.getFunctionAt?.(target);
  if (
    (fn && (fn.addr !== target || fn.callconv !== "swift" ||
      fn.attributes?.noreturn || fn.attributes?.variadic ||
      fn.attributes?.interrupt)) ||
    sig?.reflowAsync || (sig?.args?.length ?? 0) > args.length ||
    sig?.reflowExactSignature || sig?.reflowNativeSourceSignature ||
    sig?.args?.some((a, i) => a.cc && a.cc !== storage[i])
  ) return;
  const call = new CallExpr(
    [op.addr, op.endAddr],
    info.path[1],
    args,
    info.result === "()" ? new TypeInfo("Void", 0) : new TypeInfo("Int", 64),
  );
  call.argumentLabels = info.labels.map((l) => l ?? "_");
  call.argumentStorage = storage;
  call.targetAddr = target;
  if (info.result !== "()") call.returnStorage = "x0";
  if (info.throws) {
    const error = op.swiftErrorResult;
    if (error?.storage !== "x21" || error.type !== info.throwsType) return;
    call.swiftError = { storage: error.storage, mode: "try" };
  }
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

type CallBody = NonNullable<ReturnType<typeof callBody>>;

function literal(op: IRInstruction | undefined, reg = "x0") {
  const imm = op?.operands[1];
  if (!op || !(imm instanceof IRConstant)) return;
  const n = Number(imm.value);
  if (
    !Number.isSafeInteger(n) || !(
      matches(op, "mov", reg, n) ||
      matches(op, "mov", "w" + reg.slice(1), n) && n >= 0 && n <= 0xffffffff
    )
  ) return;
  return new ConstExpr([op.addr, op.endAddr], n, new TypeInfo("Int", 64));
}

function cleanup(ops: IRInstruction[], module: string, r2: Host) {
  const arg = literal(ops[0]);
  if (ops.length !== 2 || !arg) return;
  const site = sourceCall(ops[1], [arg], module, r2);
  if (!site || site.info.throws || site.info.result !== "()") return;
  return site.call;
}

// For defer, both the ordinary value and the pending error have to survive
// the same nonthrowing call. A success-only action saves just the value.
function preservingCleanup(
  ops: IRInstruction[],
  saved: Set<string>,
  preserveError: boolean,
  module: string,
  r2: Host,
) {
  const live = preserveError ? ["x0", "x21"] : ["x0"];
  const count = live.length;
  if (ops.length !== 2 * count + 2) return;
  const copies = new Set<string>();
  for (const src of live) {
    const dst = ops.slice(0, count).find((op) => {
      const reg = op.operands[0];
      return reg instanceof IRRegister && matches(op, "mov", reg.name, src);
    })?.operands[0];
    if (
      !(dst instanceof IRRegister) || !/^x(?:19|2[0-8])$/.test(dst.name) ||
      dst.name === "x21" || copies.has(dst.name) || !saved.has(dst.name) ||
      !ops.slice(-count).some((op) => matches(op, "mov", src, dst.name))
    ) return;
    copies.add(dst.name);
  }
  return cleanup(ops.slice(count, -count), module, r2);
}

// The two arms must partition the entire region between the test and the
// matched epilogue. Never fold a fall-through into the other arm's cleanup.
function errorArms(ops: IRInstruction[], exit: number) {
  const branch = errorEdges(ops[2]);
  if (!branch) return;
  const split = ops[2].jump!;
  if (split <= ops[2].endAddr || split > exit) return;
  const first = ops.slice(3).filter((op) => op.addr < split);
  const second = ops.slice(3 + first.length);
  if (second.length) {
    const skip = first.pop();
    if (
      !skip?.isJump() || skip.jump !== exit || skip.fail !== undefined ||
      !matches(skip, "b", exit)
    ) return;
  }
  return branch.error === split
    ? { failure: second, success: first }
    : { failure: first, success: second };
}

// Optimized defer can also have one call in each arm. The error survives
// both paths in a saved register, while only success needs to preserve x0.
function deferredCleanup(body: CallBody, module: string, r2: Host) {
  const { ops, saved } = body;
  if (!errorEdges(ops[2])) {
    return preservingCleanup(ops.slice(1), saved, true, module, r2);
  }
  const error = ops[1].operands[0];
  const restore = ops.at(-1)!;
  if (
    !(error instanceof IRRegister) || !saved.has(error.name) ||
    !/^x(?:19|2[0-8])$/.test(error.name) ||
    !matches(ops[1], "mov", error.name, "x21") ||
    !matches(restore, "mov", "x21", error.name)
  ) return;
  const arms = errorArms(ops.slice(0, -1), restore.addr);
  if (!arms) return;
  const available = new Set(saved);
  available.delete(error.name);
  const success = preservingCleanup(arms.success, available, false, module, r2);
  const failure = cleanup(arms.failure, module, r2);
  if (
    !success || !failure || success.targetAddr !== failure.targetAddr ||
    !(success.args[0] instanceof ConstExpr) ||
    !(failure.args[0] instanceof ConstExpr) ||
    success.args[0].value !== failure.args[0].value
  ) return;
  return success;
}

function releasesError(move: IRInstruction, call: IRInstruction, r2: Host) {
  if (
    !matches(move, "mov", "x0", "x21") || !call?.isCall() ||
    call.mnemonic !== "bl" || !call.jump || call.jump !== call.callTargetAddr ||
    call.callTarget !== "swift_errorRelease"
  ) return false;
  const target = r2.getFunctionAt?.(call.jump);
  return target?.addr === call.jump &&
    target.name === "sym.imp.swift_errorRelease";
}

function returnOptional(ast: FunctionNode, call: CallExpr) {
  call.swiftError!.mode = "try?";
  ast.signature.returnType = new TypeInfo("Int?", 72);
  ast.signature.returnTypeSource = "swift-mangled";
  call.typeInfo = ast.signature.returnType;
  ast.body.statements = [new ReturnNode(ast.addrRange, call)];
  return true;
}

// The failure payload of a small typed error shares x0 with the success
// result. Only use its ordinal inside catch, after checking the final
// x21 select preserves the full success word.
function typedHandler(
  ast: FunctionNode,
  call: CallExpr,
  ops: IRInstruction[],
  tags: string[],
  optional: boolean,
) {
  const range = ast.addrRange;
  const [test, result, flag] = ops;
  if (optional) {
    if (
      ops.length !== 3 || !matches(test, "cmp", "x21", 0) ||
      !matches(result, "csel", "x0", "xzr", "x0") || result.condCode !== "ne" ||
      !matches(flag, "cset", "w1") || flag.condCode !== "ne"
    ) return false;
    return returnOptional(ast, call);
  }
  const done = new BlockNode(range, [new ReturnNode(range, call)]);
  const caught = new BlockNode(range);
  if (
    ops.length === 2 && matches(test, "cmp", "x21", 0) &&
    matches(result, "csinv", "x0", "x0", "xzr") && result.condCode === "eq"
  ) {
    caught.statements.push(new ReturnNode(range, new ConstExpr(range, -1)));
  } else {
    // A two-way switch whose constants differ by one can use cinc.
    if (ops.length !== 6 || tags.length !== 2) return false;
    const [mask, cmp, move, inc, check, select] = ops;
    const reg = mask.operands[0];
    if (!(reg instanceof IRRegister) || !/^x(?:[89]|1[0-5])$/.test(reg.name)) {
      return false;
    }
    const tmp = reg.name;
    const base = literal(move, tmp);
    const tag = matches(cmp, "cmp", tmp, 0) ? 0 : 1;
    if (
      !base || !Number.isSafeInteger(Number(base.value) + 1) ||
      !matches(mask, "and", tmp, "x0", 255) || !matches(cmp, "cmp", tmp, tag) ||
      !matches(inc, "cinc", tmp, tmp) ||
      (inc.condCode !== "ne" && inc.condCode !== "eq") ||
      !matches(check, "cmp", "x21", 0) ||
      !matches(select, "csel", "x0", "x0", tmp) ||
      select.condCode !== "eq"
    ) return false;
    const cases = tags.map((name, i) => {
      const increment = (i === tag) === (inc.condCode === "eq");
      const value = new ConstExpr(
        range,
        Number(base.value) + Number(increment),
      );
      const arm = new SwitchCase(
        range,
        "." + name,
        new BlockNode(range, [new ReturnNode(range, value)]),
      );
      arm.tagValue = i;
      return arm;
    });
    const dispatch = new SwitchNode(
      range,
      new VarRefExpr(range, "error"),
      cases,
    );
    dispatch.exhaustive = true;
    caught.statements.push(dispatch);
  }
  ast.body.statements = [new TryNode(range, done, undefined, caught)];
  return true;
}

function handleError(
  ast: FunctionNode,
  body: CallBody,
  caller: SwiftSymbolInfo,
  args: ExprNode[],
  facts: readonly CPlusPlusClassFact[],
  r2: Host,
) {
  if (!matches(body.ops[0], "mov", "x21", 0) || !body.saved.has("x21")) {
    return false;
  }
  const module = caller.path[0];
  const site = sourceCall(body.ops[1], args, module, r2);
  if (
    !site?.info.throws ||
    site.info.resultNominal?.name !== "Swift.Int"
  ) return false;
  const { call } = site;
  const optional = caller.resultNominal?.name === "Swift.Int?";
  if (site.info.throwsType) {
    const tags = swiftEnumCases(facts, site.info.throwsType);
    return !!tags && typedHandler(ast, call, body.ops.slice(2), tags, optional);
  }
  const arms = errorArms(body.ops, body.exit);
  if (!arms) return false;
  const { success, failure } = arms;
  const range = ast.addrRange;
  if (optional) {
    if (
      failure.length !== 4 || success.length !== 1 ||
      !releasesError(failure[0], failure[1], r2) ||
      !matches(failure[2], "mov", "x0", 0) ||
      !matches(failure[3], "mov", "w1", 1) ||
      !matches(success[0], "mov", "w1", 0)
    ) return false;
    return returnOptional(ast, call);
  }
  const done = new BlockNode(range), caught = new BlockNode(range);
  if (failure.length > 3) {
    const action = cleanup(failure.splice(0, 2), module, r2);
    if (!action) return false;
    caught.statements.push(new ExprStmtNode(action.addrRange, action));
  }
  const fallback = literal(failure[2]);
  if (
    failure.length !== 3 || !fallback ||
    !releasesError(failure[0], failure[1], r2)
  ) return false;
  caught.statements.push(new ReturnNode(fallback.addrRange, fallback));
  if (success.length) {
    const action = preservingCleanup(success, body.saved, false, module, r2);
    if (!action) return false;
    const used = [
      ...ast.signature.parameters.map((p) => p.name),
      call.func,
      action.func,
    ];
    let name = "result";
    for (let i = 1; used.includes(name); i++) name = "result" + i;
    const value = new VariableDeclNode(
      call.addrRange,
      name,
      new TypeInfo("Int", 64),
      call,
    );
    value.immutable = true;
    done.statements.push(
      value,
      new ExprStmtNode(action.addrRange, action),
      new ReturnNode(range, new VarRefExpr(range, name)),
    );
  } else {
    done.statements.push(new ReturnNode(range, call));
  }
  ast.body.statements = [new TryNode(range, done, undefined, caught)];
  return true;
}

export function recoverSwiftErrors(
  ir: IRFunction,
  caller: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
  r2: Host,
) {
  const cc = ir.callingConvention;
  const optional = !caller.throws &&
    caller.resultNominal?.name === "Swift.Int?" &&
    cc?.rets?.[1] === "x1";
  const noResult = caller.throws && caller.result === "()";
  if (
    !scalarFunction(caller) || caller.throws !== !!ir.swiftThrows ||
    (!noResult && !optional && caller.resultNominal?.name !== "Swift.Int") ||
    cc?.name !== "swift" || cc.args[0] !== "x0" || cc.ret !== "x0" ||
    caller.params.some((_, i) => cc.args[i] !== "x" + i) ||
    cc.error !== "x21" || ir.attributes.variadic || ir.attributes.interrupt ||
    ir.attributes.noreturn || ir.isAsync || ir.summary?.doesNotReturn ||
    ir.exceptionHandlers.length ||
    r2.getMangledNames?.(ir.addr)?.length !== 1 ||
    r2.getFunctionSignature?.(ir.addr)?.reflowNativeSourceSignature
  ) return;
  const body = callBody(ir);
  if (!body || caller.throws === body.saved.has("x21")) return;
  return (ast: FunctionNode) => {
    const params = ast.signature.parameters;
    if (
      params.length !== caller.params.length ||
      params.some((param, i) => param.storage !== cc.args[i]) ||
      optional && ast.signature.returnTypeSource === "r2"
    ) return false;
    const args = params.map((p) =>
      new VarRefExpr(ast.addrRange, p.name, p.type)
    );
    return caller.throws
      ? propagateError(ast, body, caller, args, facts, r2)
      : handleError(ast, body, caller, args, facts, r2);
  };
}

function propagateError(
  ast: FunctionNode,
  body: CallBody,
  caller: SwiftSymbolInfo,
  args: ExprNode[],
  facts: readonly CPlusPlusClassFact[],
  r2: Host,
) {
  const { ops, exit } = body;
  let value: ExprNode | undefined;
  for (let i = 0; i < ops.length;) {
    // Only the first call receives the entry arguments. On later success
    // edges x0 is the preceding result and all other arguments are dead.
    const site = sourceCall(
      ops[i++],
      value ? [value] : args,
      caller.path[0],
      r2,
    );
    if (
      !site?.info.throws || site.info.throwsType !== caller.throwsType
    ) return false;
    if (caller.result === "()") {
      if (ops.length !== 1 || site.info.result !== "()") return false;
      ast.body.statements = [new ExprStmtNode(site.call.addrRange, site.call)];
      return true;
    }
    if (site.info.resultNominal?.name !== "Swift.Int") return false;
    value = site.call;
    if (i === ops.length) break;
    const branch = errorEdges(ops[i]);
    if (branch) {
      if (branch.error !== exit || branch.success !== ops[i].endAddr) {
        return false;
      }
      i++;
    } else if (i === 1 && ops[i].mnemonic === "mov" && !caller.throwsType) {
      const action = deferredCleanup(body, caller.path[0], r2);
      if (!action) return false;
      const range = ast.addrRange;
      const done = new BlockNode(range, [new ReturnNode(range, value)]);
      const deferred = new BlockNode(action.addrRange, [
        new ExprStmtNode(action.addrRange, action),
      ]);
      ast.body.statements = [
        new TryNode(range, done, undefined, undefined, deferred),
      ];
      return true;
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
