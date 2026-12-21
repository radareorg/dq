import { swiftDirectValue } from "../src/semantics/SwiftDirect.ts";
import {
  swiftABIReturnWordCount,
  swiftParameterParts,
} from "../src/semantics/SwiftABI.ts";
import type { CPlusPlusClassFact } from "../src/semantics/CPlusPlusTypes.ts";

const pair: CPlusPlusClassFact = {
  name: "Shapes.Pair",
  swiftKind: "struct",
  methods: [],
  bases: [],
  vtables: [],
  fields: [{ name: "first", type: "Swift.Double", offset: 0 }, {
    name: "second",
    type: "Swift.Double",
    offset: 8,
  }],
};
const cc = {
  args: [],
  ret: "x0",
  rets: ["x0", "x1", "x2", "x3"],
  fprets: ["{d0,s0,v0,q0}", "{d1,s1,v1,q1}", "d2", "d3"],
};
for (
  const [type, slots] of [
    ["Pair", "d0,d1"],
    ["Pair?", "x0,x1,x2"],
    ["Double?", "x0,x1"],
    ["(Double, Int, Double, Int)", "d0,x0,d1,x1"],
    ["(x: Double, y: Double)?", "x0,x1,x2"],
    ["(Int, Int, Int)?", "x0,x1,x2,x3"],
  ]
) {
  const value = swiftDirectValue(type, "Shapes", [pair], cc);
  if (
    !value ||
    [...value.fields.map((f) => f.register), ...value.tag ? [value.tag] : []]
        .join() !== slots
  ) throw Error(type);
}
if (
  swiftABIReturnWordCount({ name: "(Double, Double)?", size: 136 }) !== 3 ||
  swiftParameterParts(["(Double, Double)?", "Double", "Int"], [0, 1, 2]).gpr
      .map((p) => p.param).join() !== "0,0,0,2"
) throw Error("wrong bank");
if (
  swiftDirectValue("Pair?", "Other", [pair]) ||
  swiftDirectValue("Pair?", "Shapes", [pair, pair]) ||
  swiftDirectValue("Pair?", "Shapes", [pair], { ...cc, rets: ["x0", "x1"] }) ||
  swiftDirectValue("Pair", "Shapes", [pair], { ...cc, fprets: ["d0", "s0"] }) ||
  swiftDirectValue("(Int, Int, Int, Int)?") ||
  swiftDirectValue("(Double, Bool)?")
) throw Error("ambiguous layout");
pair.fields[1].offset = 4;
if (swiftDirectValue("Pair?", "Shapes", [pair])) throw Error("packed layout");

import {
  assembleSwiftValue,
  recoverSwiftDirectResult,
  swiftDirectScalar,
  transferSwiftRegisters,
} from "../src/semantics/SwiftDirectResults.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../src/ir/IR.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";

const tuple = swiftSymbolInfo("$s6Shapes9makeTupleySd_SdtSgSi_S2dtF")!;
const layout = swiftDirectValue(tuple.result!)!;
const reg = (name: string) =>
  new IRRegister(name, name.startsWith("w") ? 32 : 64);
const imm = (n: number) => new IRConstant(n, 64);
function make(flag: number, omit = "", clobber = false, thunk = false) {
  const fn = new IRFunction("makeTuple", 0x1000);
  fn.args = ["x0", "d0", "d1"].map((ref, i) => ({
    name: "arg" + i,
    ref,
    type: TypeInfo.integer(64),
  }));
  const bb = fn.createBlock(fn.addr);
  function emit(
    mnemonic: string,
    opcode: IROpcode,
    ...args: (IRConstant | IRRegister)[]
  ) {
    const addr = bb.endAddr;
    const i = new IRInstruction(
      addr,
      addr + 4,
      opcode,
      args,
      undefined,
      undefined,
      mnemonic,
    );
    bb.addInstruction(i);
    return i;
  }
  if (omit !== "first") emit("fmov", IROpcode.Assign, reg("x0"), reg("d0"));
  if (omit !== "second") emit("fmov", IROpcode.Assign, reg("x1"), reg("d1"));
  if (clobber) emit("bl", IROpcode.Call, imm(0x5000));
  if (omit !== "tag") emit("mov", IROpcode.Assign, reg("w2"), imm(flag));
  emit("ret", IROpcode.Ret);
  const body = thunk ? bb.instructions.splice(0) : [];
  if (thunk) {
    const address = 0x2000;
    for (const inst of body) {
      inst.addr += 0x1000;
      inst.endAddr += 0x1000;
    }
    const jump = emit("b", IROpcode.Jmp, imm(address));
    jump.jump = address;
    fn.summary = {
      name: fn.name,
      address: fn.addr,
      attributes: fn.attributes,
      doesNotReturn: false,
      variadic: false,
      forwardTarget: { name: "shared", address, chain: [fn.addr] },
    };
  }
  const ok = recoverSwiftDirectResult(fn, tuple, layout, () => body);
  const ret = bb.instructions.at(-1)!;
  if (!ok && bb.instructions.some((i) => i.sourceStatement || i.sourceReturn)) {
    throw Error("partial rewrite");
  }
  return ret.sourceReturn &&
    new SwiftCodeGenerator().generateExpression(ret.sourceReturn);
}
if (
  make(0, "", false, true) !== "(d0, d1)" || make(0, "", true, true) ||
  make(0) !== "(d0, d1)" || make(1, "second") !== "nil" ||
  make(0, "first") || make(0, "second") || make(0, "tag") || make(2) ||
  make(0, "", true)
) throw Error("incorrect tag, payload or call clobber");

import { recoverSwiftDirectParameter } from "../src/semantics/SwiftValues.ts";
import {
  BinaryExpr,
  BlockNode,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function literal(bits: bigint | number, type = "Double") {
  const value = swiftDirectScalar(new ConstExpr([0, 4], bits), type);
  return value && new SwiftCodeGenerator().generateExpression(value);
}
if (
  literal(0x400c000000000000n) !== "3.5" ||
  literal(0xc028800000000000n) !== "-12.25" ||
  literal(0x8000000000000000n) !== "-0.0" ||
  literal(-1n, "UInt") !== "UInt.max" ||
  literal(0xffffffffffffffffn, "Int64") !== "-1" ||
  literal(0x7ff0000000000000n) || literal(0x7ff8000000000001n) ||
  literal(2 ** 60)
) throw Error("payload bits");

function consume(test: string, floating = true, invert = false, field = false) {
  const r: [number, number] = [0, 4];
  const sig = {
    parameters: ["x0", "x1", "x2"].map((storage, i) => ({
      name: "p" + i,
      storage,
      type: { name: "Int64" },
    })),
    returnType: { name: "Double" },
  };
  const branch = new BinaryExpr(
    r,
    BinaryOperator.Eq,
    new VarRefExpr(r, test),
    new ConstExpr(r, invert ? 0 : 1),
  );
  const diff = new BinaryExpr(
    r,
    BinaryOperator.Sub,
    new VarRefExpr(r, "p0"),
    new VarRefExpr(r, "p1"),
  );
  diff.floating = floating;
  const fallback = new ConstExpr(r, 0xbff0000000000000n);
  const choice = new ConditionalExpr(
    r,
    branch,
    invert ? diff : fallback,
    invert ? fallback : field ? diff.right : diff,
  );
  const fn = new FunctionNode(
    r,
    "read",
    sig as any,
    new BlockNode(r, [new ReturnNode(r, choice)]),
  );
  if (field) sig.parameters.shift();
  if (!recoverSwiftDirectParameter(fn, layout)) {
    if (sig.parameters.length !== 3 || choice.condition !== branch) {
      throw Error("changed guard");
    }
    return;
  }
  if (
    sig.parameters.length !== 1 || sig.parameters[0].type.name !== layout.type
  ) {
    throw Error("optional argument");
  }
  return new SwiftCodeGenerator().generateExpression(
    (fn.body.statements[0] as ReturnNode).expr!,
  );
}
const read = "((p0 == nil) ? -1 : (p0!.0 - p0!.1))";
if (
  consume("p2", true, false, true) !== "(p1?.1 ?? -1)" ||
  consume("p2") !== read || consume("p2", true, true) !== read ||
  consume("p1") || consume("p2", false)
) throw Error("unguarded field");

for (
  const [type, code, ok] of [
    ["UInt", "hi", true],
    ["UInt64", "lo", true],
    ["Int", "hi", false],
    ["UInt", "gt", false],
    ["Int", "mi", false],
  ] as const
) {
  const range: [number, number] = [0, 4];
  const values = new Map([[
    "x0",
    new VarRefExpr(range, "count", new TypeInfo(type, 64)),
  ]]);
  const cmp = new IRInstruction(
    0,
    4,
    IROpcode.Assign,
    [reg("x0"), imm(41)],
    undefined,
    undefined,
    "cmp",
  );
  const select = new IRInstruction(
    4,
    8,
    IROpcode.Cmov,
    [reg("w2")],
    undefined,
    undefined,
    "cset",
  );
  select.condCode = code;
  if (transferSwiftRegisters(values, [cmp, select]) !== ok) {
    throw Error(type + " " + code);
  }
}
{
  const range: [number, number] = [0, 4];
  const flag = new VarRefExpr(range, "flag", TypeInfo.boolean());
  const choose = (a: number, b: number) =>
    new ConditionalExpr(
      range,
      flag,
      new ConstExpr(range, BigInt(a)),
      new ConstExpr(range, BigInt(b)),
    );
  const value = assembleSwiftValue(
    swiftDirectValue("(Int, Int)?")!,
    new Map([
      ["x0", choose(5, 0)],
      ["x1", choose(7, 0)],
      ["x2", choose(0, 1)],
    ]),
    range,
  );
  if (
    !value ||
    new SwiftCodeGenerator().generateExpression(value) !==
      "(flag ? (5, 7) : nil)"
  ) throw Error(String(value));
}
