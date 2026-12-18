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
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftVTableCall } from "../src/semantics/SwiftVTable.ts";

function test(change: string) {
  const caller = "_$s5Cases4callySiAA4BaseC_SitF";
  const symbol = change === "owner"
    ? "_$s5Cases5ChildC5valueyS2iF"
    : change === "result"
    ? "_$s5Cases4BaseC5valueySbSiF"
    : "_$s5Cases4BaseC5valueyS2iF";
  const method = { name: "value", addr: 0x300, swiftSlot: 10 };
  const methods = [method];
  if (change === "duplicate") methods.push({ ...method, addr: 0x340 });
  if (change === "shared") methods.push({ ...method, swiftSlot: 11 });
  const client = new Radare2Client(
    new MetadataContext({
      cmd: (cmd: string) =>
        cmd === "icj"
          ? JSON.stringify([{
            classname: "Cases.Base",
            lang: "swift",
            methods,
          }])
          : "[]",
    } as any),
  );
  const ir = new IRFunction("call", 0x100);
  ir.callingConvention = {
    name: "swift",
    args: ["x0", "x1"],
    ret: "x0",
    self: "x20",
  };
  const ops = ir.createBlock(ir.addr).instructions;
  const reg = (name: string) => new IRRegister(name, 64);
  const imm = (n: number) => new IRConstant(n, 64);
  const mem = (base: string, n: number) => new IRMemoryRef(reg(base), n);
  function add(name: string, bytes: string, ...args: IROperand[]) {
    const addr = ir.addr + ops.length * 4;
    const opcode = name === "ret"
      ? IROpcode.Ret
      : name === "blr"
      ? IROpcode.Call
      : IROpcode.Assign;
    const op = new IRInstruction(
      addr,
      addr + 4,
      opcode,
      args,
      undefined,
      undefined,
      name,
    );
    op.bytes = bytes;
    ops.push(op);
  }
  add("stp", "f44fbea9", reg("x20"), reg("x19"), mem("sp", -32));
  add("stp", "fd7b01a9", reg("fp"), reg("lr"), mem("sp", 16));
  add("add", "fd430091", reg("fp"), reg("sp"), imm(16));
  add("mov", "f40300aa", reg("x20"), reg(change === "self" ? "x1" : "x0"));
  add("ldr", "080040f9", reg("x8"), mem(change === "base" ? "x1" : "x0", 0));
  add(
    "ldr",
    change === "writeback" ? "088d40f8" : "082940f9",
    reg("x8"),
    mem("x8", change === "slot" ? 88 : 80),
  );
  if (change !== "arg") add("mov", "e00301aa", reg("x0"), reg("x1"));
  if (change === "clobber") add("mov", "e80301aa", reg("x8"), reg("x1"));
  add("blr", "00013fd6", reg("x8"));
  if (change === "effect") add("str", "800200f9", reg("x0"), mem("x20", 0));
  add("ldp", "fd7b41a9", reg("fp"), reg("lr"), mem("sp", 16));
  add("ldp", "f44fc2a8", reg("x20"), reg("x19"), mem("sp", 0), imm(32));
  add("ret", "c0035fd6");
  const range: [number, number] = [ir.addr, ops.at(-1)!.endAddr];
  const ast = new FunctionNode(range, ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    returnType: { name: "int" },
    parameters: ["obj", "n"].map((name, i) => ({
      name,
      storage: "x" + i,
      type: { name: "int" },
    })),
  }, new BlockNode(range));
  const ok = recoverSwiftVTableCall(
    ast,
    ir,
    swiftSymbolInfo(caller)!,
    client.getClassFacts(),
    {
      getMangledNames: (addr) =>
        addr === ir.addr
          ? [caller]
          : change === "alias"
          ? [symbol, symbol + "To"]
          : change === "missing"
          ? []
          : [symbol],
    },
  );
  if (change) {
    if (
      ok || ast.body.statements.length ||
      ast.signature.parameters[0].type.name !== "int"
    ) {
      throw Error("unsafe dispatch for " + change);
    }
  } else {
    const source = new SwiftCodeGenerator().generateFunction(ast);
    if (
      !ok || !source.includes("return obj.value(n)") ||
      !source.includes("_ obj: Cases.Base, _ n: Int")
    ) throw Error(source);
  }
}
for (
  const variant of [
    "",
    "owner",
    "result",
    "duplicate",
    "shared",
    "self",
    "base",
    "writeback",
    "slot",
    "arg",
    "clobber",
    "effect",
    "alias",
    "missing",
  ]
) test(variant);
