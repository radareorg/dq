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
} = {}) {
  const type = new TypeInfo("Int", 64);
  const ir = new IRFunction("wrapper", 0x1000, type);
  const info = swiftSymbolInfo(symbol)!;
  ir.swiftThrows = info.throws ? info.throwsType ? "Failure" : true : undefined;
  ir.callingConvention = {
    name: "swift",
    args: ["x0"],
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
    parameters: [{ name: "x", storage: "x0", type }],
    returnType: type,
  }, body);
  const ok = recoverSwiftErrors(ast, ir, info, facts, {
    getMangledNames: (a) => a === ir.addr ? [symbol] : targets,
    getFunctionSignature: () => ({ reflowExactSignature: exact }),
  });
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
    recover(compact(call(), op("mov", "x21", 0))),
    recover(compact(call(), call())),
    recover(compact(call(), op("cbz", "x21", 0x1014), call())),
    recover(compact(call(), op("cbnz", "x20", 0x1014), call())),
    recover(twice(), { wrongEdge: true }),
    recover(flipped, typedCall),
    recover(typedOps(), { ...typedCall, facts: [] }),
  ]
) if (rejected.ok) throw Error(rejected.code);
