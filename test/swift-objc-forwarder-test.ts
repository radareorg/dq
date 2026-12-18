import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import {
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
} from "../src/ir/IR.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { recoverSwiftObjCForwarder } from "../src/semantics/SwiftObjCForwarder.ts";

function verify(change = "") {
  const fn = new IRFunction("bridge", 0x100);
  const ops = fn.createBlock(0x100).instructions;
  const reg = (name: string) => new IRRegister(name, 64);
  const imm = (value: number) => new IRConstant(value, 64);
  const stack = (n: number) => new IRMemoryRef(reg("sp"), n);
  function add(name: string, opcode: IROpcode, ...operands: IROperand[]) {
    const at = fn.addr + ops.length * 4;
    const i = new IRInstruction(
      at,
      at + 4,
      opcode,
      operands,
      undefined,
      undefined,
      name,
    );
    ops.push(i);
    return i;
  }
  function call(name: string, addr: number) {
    const c = add("bl", IROpcode.Call, imm(addr));
    c.callTarget = name;
    c.callTargetAddr = addr;
  }
  function move(dst: string, src: string) {
    add("mov", IROpcode.Assign, reg(dst), reg(src));
  }
  add("stp", IROpcode.Assign, reg("x22"), reg("x21"), stack(-48)).bytes =
    "f657bda9";
  add("stp", IROpcode.Assign, reg("x20"), reg("x19"), stack(16)).bytes =
    "f44f01a9";
  add("stp", IROpcode.Assign, reg("fp"), reg("lr"), stack(32)).bytes =
    "fd7b02a9";
  add("add", IROpcode.Assign, reg("fp"), reg("sp"), imm(32));
  move("x19", "x3");
  move("x20", "x2");
  call("objc_retain", 0x400);
  move("x21", "x0");
  move("x0", "x20");
  move("x1", change === "argument" ? "x20" : "x19");
  move("x20", change === "self" ? "x19" : "x21");
  call("Cases.Meter.fold", 0x500);
  move("x19", "x0");
  move("x0", change === "release" ? "x19" : "x21");
  call("objc_release", 0x600);
  move("x0", change === "result" ? "x21" : "x19");
  if (change === "effect") add("str", IROpcode.Assign, reg("x0"), stack(0));
  add("ldp", IROpcode.Assign, reg("fp"), reg("lr"), stack(32)).bytes =
    "fd7b42a9";
  add("ldp", IROpcode.Assign, reg("x20"), reg("x19"), stack(16)).bytes =
    "f44f41a9";
  add(
    "ldp",
    IROpcode.Assign,
    reg("x22"),
    reg("x21"),
    stack(0),
    imm(change === "frame" ? 64 : 48),
  ).bytes = "f657c3a8";
  add("ret", IROpcode.Ret);
  const range: [number, number] = [fn.addr, ops.at(-1)!.endAddr];
  const ast = new FunctionNode(range, fn.name, {
    kind: TypeKind.Function,
    name: fn.name,
    parameters: [],
    returnType: { name: "void" },
  }, new BlockNode(range));
  const symbol = "_$s5Cases5MeterC4fold_4withS2i_SitF";
  const applied = recoverSwiftObjCForwarder(ast, fn, {
    getObjCMethodAt: () => ({
      owner: "Cases.Meter",
      name: change === "label" ? "fold:by:" : "fold:with:",
      lang: "objc",
      classAddress: 0x800,
    }),
    getObjCMethodEncoding: () =>
      change === "type" ? "q32@0:8q16d24" : "q32@0:8q16q24",
    getMangledNames: (addr) =>
      addr === 0x500
        ? (change === "alias" ? [symbol, symbol + "To"] : [symbol])
        : change === "stripped"
        ? []
        : [symbol + "To"],
  });
  const output = new SwiftCodeGenerator().generateFunction(ast);
  if (change && change !== "stripped") {
    if (applied || ast.name !== fn.name || ast.body.statements.length) {
      throw Error(change);
    }
  } else if (
    !applied || ast.objcBridgeSelector !== "fold:with:" ||
    !output.includes("return receiver.fold(arg1, with: arg2)") ||
    !output.includes("with arg2: Int) -> Int")
  ) throw Error(output);
}
for (
  const variant of [
    "",
    "stripped",
    "self",
    "argument",
    "release",
    "result",
    "effect",
    "frame",
    "alias",
    "label",
    "type",
  ]
) verify(variant);
