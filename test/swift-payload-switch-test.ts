import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftPayloadSwitch } from "../src/semantics/SwiftPayloadSwitch.ts";

const symbol = "$s5Cases3optyS2iSgF";
const helper = "$s5Cases1ayS2iF";
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
const imm = (value: number) => new IRConstant(value, 64);

// Build a tag check with a second signed comparison on the bound value.
// Failure of the guard consumes the same payload in the next case.
function fixture(change: string, reverse: boolean) {
  const fn = new IRFunction("opt", 0x1000);
  fn.callingConvention = {
    name: "swift",
    args: ["x0", change === "abi" ? "x2" : "x1"],
    ret: "x0",
  };
  const [yes, no] = reverse ? [0x1080, 0x1020] : [0x1020, 0x1080];
  const emit = (
    addr: number,
    opcode: IROpcode,
    mnemonic: string,
    ...args: (IRRegister | IRConstant)[]
  ) => {
    const block = fn.createBlock(addr);
    const inst = new IRInstruction(
      block.endAddr,
      block.endAddr + 4,
      opcode,
      args,
      undefined,
      undefined,
      mnemonic,
    );
    block.addInstruction(inst);
    return inst;
  };
  function branch(at: number, name: string, jump: number, fail: number) {
    const i = emit(at, IROpcode.CJmp, name, imm(jump));
    i.jump = jump;
    i.fail = fail;
    fn.addEdge(at, jump);
    fn.addEdge(at, fail);
  }
  emit(
    0x1000,
    IROpcode.And,
    "and",
    reg("w8"),
    reg(change === "source" ? "w0" : "w1"),
    imm(change === "mask" ? 7 : 255),
  );
  if (change === "clobber") {
    emit(0x1000, IROpcode.Assign, "mov", reg("x8"), imm(1));
  }
  emit(
    0x1000,
    IROpcode.Cmp,
    "cmp",
    reg("w8"),
    imm(change === "domain" ? 2 : 1),
  );
  branch(0x1000, "beq", no, yes);
  if (change === "effect") {
    emit(yes, IROpcode.Call, "bl").callTargetAddr = 0x2000;
  }
  if (change === "truncate") {
    emit(yes, IROpcode.Assign, "mov", reg("w0"), reg("w0"));
  }
  emit(yes, IROpcode.Cmp, "cmp", reg("x0"), imm(1));
  const chain = ["shared", "narrow", "cycle"].includes(change);
  if (chain) branch(yes, "bge", 0x1040, 0x1050);
  else branch(yes, "blt", 0x1060, 0x1040);
  const tail = emit(0x1040, IROpcode.Jmp, "b", imm(0x2000));
  tail.jump = 0x2000;
  if (change === "opaque") tail.unlifted = ["unknown"];
  if (chain) {
    const zero = emit(
      0x1050,
      IROpcode.CJmp,
      "cbz",
      reg(change === "narrow" ? "w0" : "x0"),
      imm(0x1060),
    );
    zero.jump = 0x1060;
    zero.fail = 0x1054;
    fn.addEdge(0x1050, zero.jump);
    fn.addEdge(0x1050, zero.fail);
    for (const [at, result] of [[0x1054, 9], [0x1060, 4]]) {
      emit(at, IROpcode.Assign, "mov", reg("x0"), imm(result));
      const target = change === "cycle" ? 0x1050 : 0x1070;
      emit(at, IROpcode.Jmp, "b", imm(target)).jump = target;
      fn.addEdge(at, target);
    }
    if (change !== "cycle") emit(0x1070, IROpcode.Ret, "ret");
  } else emit(0x1060, IROpcode.Ret, "ret");
  if (change !== "empty-read") {
    emit(no, IROpcode.Assign, "mov", reg("x0"), imm(-2));
  }
  emit(no, IROpcode.Ret, "ret");
  if (change === "detached") emit(0x1090, IROpcode.Ret, "ret");
  const host = {
    getMangledName: (addr: number) =>
      addr === fn.addr
        ? symbol
        : change === "target"
        ? undefined
        : change === "arity"
        ? "$s5Cases1byS2i_SitF"
        : helper,
    getMangledNames: () => change === "aliases" ? [helper, symbol] : [],
    readHex: () => "",
  };
  const ast = new FunctionNode([0x1000, 0x1090], "opt", {
    parameters: [{ name: "arg1", storage: "x0", type: TypeInfo.integer(64) }],
    returnType: TypeInfo.integer(64),
  } as any, new BlockNode([0x1000, 0x1090], []));
  const before = JSON.stringify(ast);
  const matched = recoverSwiftPayloadSwitch(
    fn,
    swiftSymbolInfo(symbol)!,
    host,
    [],
  );
  matched?.(ast);
  if (change === "shared") {
    const text = new SwiftCodeGenerator(true, true, host.getMangledName)
      .generateFunction(ast);
    if (
      !matched ||
      !/where \(value >= 1\):\s*return a\(value\).*where \(value != 0\):\s*return 9\s*case \.some:\s*return 4\s*case \.none:\s*return -2/s
        .test(text)
    ) throw Error(text);
    return;
  }
  if (change) {
    if (matched || JSON.stringify(ast) !== before) {
      throw Error("unsafe rewrite " + change);
    }
    return;
  }
  const code = new SwiftCodeGenerator(true, true, host.getMangledName)
    .generateFunction(ast);
  if (
    !matched ||
    !/case let \.some\(value\) where \(value >= 1\):\s*return a\(value\)\s*case let \.some\(value\):\s*return value\s*case \.none:\s*return -2/
      .test(code) ||
    code.includes("default:")
  ) throw Error(code);
}
for (const reverse of [false, true]) {
  for (
    const change of [
      "",
      "shared",
      "narrow",
      "cycle",
      "abi",
      "source",
      "mask",
      "domain",
      "clobber",
      "effect",
      "truncate",
      "opaque",
      "empty-read",
      "target",
      "arity",
      "aliases",
      "detached",
    ]
  ) fixture(change, reverse);
}

// The optional payload is undefined on .none. ARM64 may speculatively
// compute with it, but a reversed select must not return that value.
for (const condition of ["ne", "eq", undefined]) {
  const fn = new IRFunction("opt", 0x1000);
  fn.callingConvention = { name: "swift", args: ["x0", "x1"], ret: "x0" };
  const block = fn.createBlock(fn.addr);
  const emit = (
    op: IROpcode,
    name: string,
    ...args: (IRRegister | IRConstant)[]
  ) => {
    const at = block.endAddr;
    const i = new IRInstruction(
      at,
      at + 4,
      op,
      args,
      undefined,
      undefined,
      name,
    );
    block.addInstruction(i);
    return i;
  };
  emit(IROpcode.And, "and", reg("w8"), reg("w1"), imm(255));
  emit(IROpcode.Add, "add", reg("x9"), reg("x0"), imm(3));
  emit(IROpcode.Cmp, "cmp", reg("w8"), imm(1));
  emit(IROpcode.Assign, "mov", reg("x8"), imm(-2));
  emit(IROpcode.Cmov, "csel", reg("x0"), reg("x9"), reg("x8")).condCode =
    condition;
  emit(IROpcode.Ret, "ret");
  const matched = recoverSwiftPayloadSwitch(fn, swiftSymbolInfo(symbol)!, {
    readHex: () => "",
  }, []);
  if (!!matched !== (condition === "ne")) {
    throw Error("unsafe select " + condition);
  }
}
