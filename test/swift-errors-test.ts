import {
  BlockNode,
  CallExpr,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftErrors } from "../src/semantics/SwiftErrors.ts";
import { swiftCallErrorResult } from "../src/semantics/SwiftABI.ts";

const relay = "_$s5Cases5relayyS2iKF";
const checked = "_$s5Cases7checkedyS2iKF";
const plain = "_$s5Cases5otheryS2iF";
const typed = "_$s5Cases5typedyS2iAA7FailureOYKF";
const failure = {
  name: "Cases.Failure",
  swiftKind: "enum" as const,
  fields: [{ name: "negative" }, { name: "empty" }],
  methods: [],
  bases: [],
  vtables: [],
};
const reg = (name: string) => new IRRegister(name, 64);
const stack = (offset: number) => new IRMemoryRef(reg("sp"), offset);
function op(mnemonic: string, ...args: (number | string | IRMemoryRef)[]) {
  const code = mnemonic === "bl"
    ? IROpcode.Call
    : mnemonic === "ret"
    ? IROpcode.Ret
    : mnemonic === "b"
    ? IROpcode.Jmp
    : mnemonic.startsWith("cb")
    ? IROpcode.CJmp
    : IROpcode.Assign;
  const i = new IRInstruction(
    0,
    4,
    code,
    args.map((a) =>
      typeof a === "string"
        ? reg(a)
        : typeof a === "number"
        ? new IRConstant(a, 64)
        : a
    ),
    undefined,
    undefined,
    mnemonic,
  );
  if (i.isJump() || i.isCall()) i.jump = Number(args.at(-1));
  if (i.isCall()) i.callTargetAddr = i.jump;
  if (mnemonic === "csel") i.condCode = "ne";
  return i;
}
const call = () => op("bl", 0x2000);
function compact(...body: IRInstruction[]) {
  return [
    Object.assign(op("stp", "fp", "lr", stack(-16)), { bytes: "fd7bbfa9" }),
    op("mov", "fp", "sp"),
    ...body,
    Object.assign(op("ldp", "fp", "lr", stack(0), 16), { bytes: "fd7bc1a8" }),
    op("ret"),
  ];
}
function recover(ops: IRInstruction[], {
  symbol = relay,
  targets = [checked],
  exact = false,
  facts = [failure],
  wrongEdge = false,
  helper = "_$s5Cases4noteyySiF",
  release = "sym.imp.swift_errorRelease",
  inputs = ["x0"],
  error = "x21",
  targetArgs = ["x0", "x1"],
  targetReturn = "x0",
} = {}) {
  const type = new TypeInfo("Int", 64);
  const ir = new IRFunction("wrapper", 0x1000, type);
  const info = swiftSymbolInfo(symbol)!;
  ir.swiftThrows = info.throws ? info.throwsType ? "Failure" : true : undefined;
  ir.callingConvention = {
    name: "swift",
    args: ["x0", "x1"],
    ret: "x0",
    error: "x21",
    rets: ["x0", "x1"],
  };
  const starts = new Set([ir.addr]);
  ops.forEach((op, i) => {
    op.addr = ir.addr + i * 4;
    op.endAddr = op.addr + 4;
    if (op.isJump()) {
      starts.add(op.jump!);
      starts.add(op.endAddr);
      if (op.mnemonic !== "b") op.fail = op.endAddr;
    }
  });
  let b = ir.createBlock(ir.addr);
  for (const i of ops) {
    if (starts.has(i.addr)) b = ir.createBlock(i.addr);
    b.addInstruction(i);
  }
  for (const block of ir.basicBlocks.values()) {
    const last = block.instructions.at(-1)!;
    if (last.isJump()) block.addSuccessor(ir.basicBlocks.get(last.jump!)!);
    if (!last.isReturn() && last.mnemonic !== "b") {
      block.addSuccessor(ir.basicBlocks.get(last.endAddr)!);
    }
  }
  if (wrongEdge) ir.entryBlock.successors.clear();
  const body = new BlockNode([ir.addr, b.endAddr]);
  const ast = new FunctionNode(body.addrRange, ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    swiftThrows: ir.swiftThrows,
    parameters: inputs.map((storage, i) => ({
      name: i ? "y" : "x",
      storage,
      type,
    })),
    returnType: type,
  }, body);
  const host = {
    getCallConventionRegs: () => ({
      args: targetArgs,
      ret: targetReturn,
      error,
    }),
    getMangledNames: (a: number) =>
      a === ir.addr ? [symbol] : a === 0x3000 ? [helper] : targets,
    getFunctionAt: (addr: number) =>
      addr === 0x4000
        ? { addr, name: release, size: 12, callconv: "swift" }
        : undefined,
    getFunctionSignature: () => ({ reflowExactSignature: exact }),
  };
  for (const i of ops) i.swiftErrorResult = swiftCallErrorResult(i, host);
  const apply = recoverSwiftErrors(ir, info, facts, host);
  const ok = apply?.(ast);
  if (!ok && body.statements.length) throw Error("changed rejected body");
  return { ok, ast, code: new SwiftCodeGenerator().generateFunction(ast) };
}
const twice = () =>
  compact(call(), op("cbnz", "x21", 0x1018), call(), op("cbz", "x21", 0x1018));
const chain = recover(twice());
const outer = (chain.ast.body.statements[0] as ReturnNode)?.expr;
if (
  !chain.code.includes("return try checked(try checked(x))") ||
  !(outer instanceof CallExpr) || outer.addrRange[0] !== 0x1010 ||
  outer.swiftError?.storage !== "x21" || !(outer.args[0] instanceof CallExpr) ||
  outer.args[0].addrRange[0] !== 0x1008 ||
  outer.args[0].swiftError?.storage !== "x21"
) {
  throw Error(chain.code);
}
const add = Object.assign(op("add", "x0", "x0", 1), { bytes: "00040091" });
if (!recover(compact(call(), add)).code.includes("(try checked(x) &+ 1)")) {
  throw Error("adjust");
}
const typedOps = () =>
  compact(
    call(),
    op("mov", "w8", 1),
    op("and", "x9", "x0", 255),
    op("cmp", "x21", 0),
    op("csel", "x0", "x9", "x0"),
    op("csel", "x21", "x8", "x21"),
  );
const typedCall = {
  symbol: "_$s5Cases10typedRelayyS2iAA7FailureOYKF",
  targets: [typed],
};
const result = recover(typedOps(), typedCall);
if (
  !result.code.includes("throws(Failure) -> Int") ||
  !result.code.includes("return try typed(x)")
) throw Error(result.code);
const flipped = typedOps();
flipped[7].condCode = "eq";
for (
  const rejected of [
    recover(compact(call()), { targets: [plain] }),
    recover(compact(call()), { targets: [typed] }),
    recover(compact(call()), { targets: [checked, plain] }),
    recover(compact(call()), { targets: ["_$s5Cases7checkedyS2iYaKF"] }),
    recover(compact(call()), { exact: true }),
    recover(compact(call()), { error: "x20" }),
    recover(compact(call()), { targetArgs: ["x1"] }),
    recover(compact(call()), { targetReturn: "x1" }),
    recover(compact(call(), op("mov", "x21", 0))),
    recover(compact(call(), call())),
    recover(compact(call(), op("cbz", "x21", 0x1014), call())),
    recover(compact(call(), op("cbnz", "x20", 0x1014), call())),
    recover(twice(), { wrongEdge: true }),
    recover(flipped, typedCall),
    recover(typedOps(), { ...typedCall, facts: [] }),
  ]
) if (rejected.ok) throw Error(rejected.code);

const note = () => op("bl", 0x3000);
function tidy() {
  return [
    Object.assign(op("stp", "x20", "x19", stack(-32)), { bytes: "f44fbea9" }),
    Object.assign(op("stp", "fp", "lr", stack(16)), { bytes: "fd7b01a9" }),
    op("add", "fp", "sp", 16),
    call(),
    op("mov", "x19", "x0"),
    op("mov", "x20", "x21"),
    op("mov", "w0", 11),
    note(),
    op("mov", "x0", "x19"),
    op("mov", "x21", "x20"),
    Object.assign(op("ldp", "fp", "lr", stack(16)), { bytes: "fd7b41a9" }),
    Object.assign(op("ldp", "x20", "x19", stack(0), 32), { bytes: "f44fc2a8" }),
    op("ret"),
  ];
}
const deferred = recover(tidy());
if (
  !deferred.code.includes(
    "defer {\n        note(11)\n    }\n    return try checked(x)",
  )
) throw Error(deferred.code);

function handler(optional = false) {
  const success = optional ? [op("mov", "w1", 0)] : [
    op("mov", "x19", "x0"),
    op("mov", "w0", 1),
    note(),
    op("mov", "x0", "x19"),
  ];
  const release = Object.assign(op("bl", 0x4000), {
    callTarget: "swift_errorRelease",
  });
  const failure = [
    ...(optional ? [] : [op("mov", "w0", 2), note()]),
    op("mov", "x0", "x21"),
    release,
    ...(optional
      ? [op("mov", "x0", 0), op("mov", "w1", 1)]
      : [op("mov", "w0", 42)]),
  ];
  const split = 0x1000 + (9 + failure.length) * 4;
  return [
    op("sub", "sp", "sp", 64),
    Object.assign(op("stp", "x22", "x21", stack(16)), { bytes: "f65701a9" }),
    Object.assign(op("stp", "x20", "x19", stack(32)), { bytes: "f44f02a9" }),
    Object.assign(op("stp", "fp", "lr", stack(48)), { bytes: "fd7b03a9" }),
    op("add", "fp", "sp", 48),
    op("mov", "x21", 0),
    call(),
    op("cbz", "x21", split),
    ...failure,
    op("b", split + success.length * 4),
    ...success,
    Object.assign(op("ldp", "fp", "lr", stack(48)), { bytes: "fd7b43a9" }),
    Object.assign(op("ldp", "x20", "x19", stack(32)), { bytes: "f44f42a9" }),
    Object.assign(op("ldp", "x22", "x21", stack(16)), { bytes: "f65741a9" }),
    op("add", "sp", "sp", 64),
    op("ret"),
  ];
}
const caught = { symbol: plain };
const optional = { symbol: "_$s5Cases8optionalySiSgSiF" };
const handled = recover(handler(), caught);
if (
  !handled.code.includes(
    "do {\n        let result: Int = try checked(x)\n        note(1)\n        return result\n    } catch {\n        note(2)\n        return 42",
  ) ||
  handled.code.split("checked(").length !== 2
) throw Error(handled.code);
const maybe = recover(handler(true), optional);
if (!maybe.code.includes("-> Int? {\n    return try? checked(x)")) {
  throw Error(maybe.code);
}
function replace(
  ops: IRInstruction[],
  index: number,
  replacement: IRInstruction,
) {
  ops[index] = replacement;
  return ops;
}
for (
  const rejected of [
    recover(tidy(), { helper: checked }),
    recover(replace(tidy(), 9, op("mov", "x21", "x19"))),
    recover(replace(tidy(), 5, op("mov", "x19", "x21"))),
    recover(handler(), { ...caught, release: "sym.swift_errorRelease" }),
    recover(handler(), { ...caught, targets: [plain] }),
    recover(replace(handler(), 5, op("mov", "x20", 0)), caught),
    recover(replace(handler(), 10, op("mov", "x0", "x20")), caught),
    recover(replace(handler(), 11, note()), caught),
    recover(replace(handler(), 13, op("b", 0x1038)), caught),
    recover(replace(handler(), 17, op("mov", "x0", "x20")), caught),
    recover(replace(handler(), 21, op("add", "sp", "sp", 32)), caught),
    recover(replace(handler(true), 11, op("mov", "w1", 0)), optional),
  ]
) if (rejected.ok) throw Error(rejected.code);

// The optimizer may duplicate the same defer on both arms.
function splitDefer() {
  const ops = tidy();
  return [
    ...ops.slice(0, 4),
    op("mov", "x19", "x21"),
    op("cbz", "x21", 0x1024),
    op("mov", "w0", 11),
    note(),
    op("b", 0x1034),
    op("mov", "x20", "x0"),
    op("mov", "w0", 11),
    note(),
    op("mov", "x0", "x20"),
    op("mov", "x21", "x19"),
    ...ops.slice(10),
  ];
}
const split = recover(splitDefer());
if (!split.ok || split.code !== deferred.code) throw Error(split.code);
const reused = splitDefer();
reused[9] = op("mov", "x19", "x0");
reused[12] = op("mov", "x0", "x19");
for (
  const rejected of [
    reused,
    replace(splitDefer(), 6, op("mov", "w0", 12)),
    replace(splitDefer(), 7, op("bl", 0x3004)),
    replace(splitDefer(), 13, op("mov", "x21", "x20")),
  ]
) if (recover(rejected).ok) throw Error("unsafe split cleanup");

// Typed errors use a tag in x0 and need no object release. Changing the
// ordinal order must change which case increments the fallback.
function reason() {
  const ops = handler();
  return [
    ...ops.slice(0, 7),
    op("and", "x8", "x0", 255),
    op("cmp", "x8", 1),
    op("mov", "x8", -6),
    Object.assign(op("cinc", "x8", "x8"), { condCode: "ne" }),
    op("cmp", "x21", 0),
    Object.assign(op("csel", "x0", "x0", "x8"), { condCode: "eq" }),
    ...ops.slice(-5),
  ];
}
const catching = { symbol: plain, targets: [typed] };
for (const fields of [failure.fields, [...failure.fields].reverse()]) {
  const result = recover(reason(), {
    ...catching,
    facts: [{ ...failure, fields }],
  });
  if (
    !result.code.includes("switch error {") ||
    !result.code.includes(
      "case ." + fields[0].name + ":\n            return -5",
    ) ||
    !result.code.includes(
      "case ." + fields[1].name + ":\n            return -6",
    )
  ) throw Error(result.code);
}
const swapped = reason();
swapped[12].condCode = "ne";
for (
  const rejected of [
    recover(swapped, catching),
    recover(replace(reason(), 11, op("cmp", "x20", 0)), catching),
    recover(replace(reason(), 7, op("and", "x8", "x0", 1)), catching),
    recover(reason(), caught),
    recover(reason(), { ...catching, facts: [] }),
    recover(reason(), { ...catching, facts: [failure, failure] }),
    recover(reason(), {
      ...catching,
      facts: [{ ...failure, fields: [...failure.fields, { name: "unknown" }] }],
    }),
  ]
) if (rejected.ok) throw Error(rejected.code);

const pair = {
  symbol: "_$s5Cases9relayPair_5extraS2i_SitKF",
  targets: ["_$s5Cases4pair_6addingS2i_SitKF"],
  inputs: ["x0", "x1"],
};
if (
  !recover(compact(call()), pair).code.includes("return try pair(x, adding: y)")
) throw Error("labels");
if (
  recover(compact(call()), { ...pair, inputs: ["x1", "x0"] }).ok ||
  recover(compact(call()), { ...pair, targets: [checked] }).ok ||
  recover(twice(), pair).ok
) throw Error("reused input register");
