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
import {
  recoverSwiftSuperCall,
  recoverSwiftVTableCall,
} from "../src/semantics/SwiftVTable.ts";

function test(change: string, relative = false) {
  const caller = "_$s5Cases4callySiAA4BaseC_SitF";
  const symbol = change === "owner"
    ? "_$s5Cases5ChildC5valueyS2iF"
    : change === "result"
    ? "_$s5Cases4BaseC5valueySbSiF"
    : "_$s5Cases4BaseC5valueyS2iF";
  const method = {
    name: "value",
    addr: 0x300,
    swiftSlot: relative && change !== "fixed" ? undefined : 10,
    swiftRelativeSlot: relative && change !== "fixed" ? 0 : undefined,
    swiftOverride: change === "inherited" ? "Cases.Root" : undefined,
  };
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
            addr: 0x600,
            super: ["Cases.Root"],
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
  if (relative) {
    add("adrp", "49000090", reg("x9"), imm(0x8000));
    add(
      "ldr",
      "29d140f9",
      reg("x9"),
      mem("x9", change === "bounds" ? 0x1a8 : 0x1a0),
    );
    if (change !== "absent") {
      add(
        "add",
        change === "shift" ? "0805098b" : "0801098b",
        reg("x8"),
        reg("x8"),
        reg(change === "register" ? "x10" : "x9"),
      );
    }
  }
  add(
    "ldr",
    change === "writeback" ? "088d40f8" : "082940f9",
    reg("x8"),
    mem(
      "x8",
      relative ? (change === "slot" ? 8 : 0) : change === "slot" ? 88 : 80,
    ),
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
      readReadOnlyBytes: (at, size) => {
        if (at !== 0x600 || size !== 36 || change === "unreadable") return;
        const bytes = new Uint8Array(size);
        const view = new DataView(bytes.buffer);
        view.setUint32(0, change === "flags" ? 0x80000050 : 0xa0000050, true);
        view.setInt32(24, 0x81a0 - 0x618, true);
        view.setUint32(32, change === "short" ? 0 : 2, true);
        return [...bytes];
      },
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
for (
  const variant of [
    "",
    "slot",
    "flags",
    "short",
    "bounds",
    "absent",
    "shift",
    "register",
    "unreadable",
    "fixed",
    "inherited",
    "duplicate",
    "alias",
  ]
) test(variant, true);

function testSuper(change: string, relative = false) {
  const caller = "_$s5Cases5ChildC5valueyS2iF";
  const parent = "_$s5Cases4BaseC5valueyS2iF";
  const method = {
    name: "value",
    addr: 0x100,
    ...(relative ? { swiftRelativeSlot: 0 } : { swiftSlot: 10 }),
    swiftOverride: "Cases.Base",
  };
  const base = {
    name: "value",
    addr: 0x300,
    ...(relative && change !== "fixed"
      ? { swiftRelativeSlot: change === "slot" ? 1 : 0 }
      : { swiftSlot: change === "slot" ? 11 : 10 }),
    swiftOverride: change === "root" ? "Cases.Root" : undefined,
  };
  const client = new Radare2Client(
    new MetadataContext({
      cmd: (cmd: string) =>
        cmd === "icj"
          ? JSON.stringify([
            {
              classname: "Cases.Child",
              lang: "swift",
              methods: [method],
              super: [change === "ancestor" ? "Cases.Other" : "Cases.Base"],
            },
            { classname: "Cases.Base", lang: "swift", methods: [base] },
          ])
          : "[]",
    } as any),
  );
  const ir = new IRFunction("value", 0x100);
  ir.receiver = { name: "self", owner: "Cases.Child", storage: "x20" };
  ir.callingConvention = {
    name: "swift",
    args: ["x0"],
    self: "x20",
    ret: "x0",
  };
  const add = new IRInstruction(0x100, 0x104, IROpcode.Add, [
    new IRRegister(change === "self" ? "x20" : "x0", 64),
    new IRRegister("x0", 64),
    new IRConstant(1, 64),
  ]);
  add.mnemonic = "add";
  add.bytes = change === "shift" ? "00044091" : "00040091";
  ir.addInstruction(add, ir.addr);
  const branch = new IRInstruction(0x104, 0x108, IROpcode.Jmp);
  branch.mnemonic = "b";
  branch.jump = change === "target" ? 0x304 : base.addr;
  ir.addInstruction(branch, ir.addr);
  const range: [number, number] = [ir.addr, 0x108];
  const ast = new FunctionNode(range, ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    returnType: { name: "int" },
    parameters: [{ name: "n", storage: "x0", type: { name: "Int" } }],
  }, new BlockNode(range));
  const ok = recoverSwiftSuperCall(
    ast,
    ir,
    swiftSymbolInfo(caller)!,
    client.getClassFacts(),
    {
      getMangledNames: (a) =>
        a === ir.addr
          ? [caller]
          : change === "alias"
          ? [parent, caller]
          : [parent],
    },
  );
  if (change) {
    if (ok || ast.body.statements.length) {
      throw Error("unsafe super call for " + change);
    }
  } else {
    const source = new SwiftCodeGenerator().generateFunction(ast);
    if (!ok || !source.includes("return super.value((n &+ 1))")) {
      throw Error(source);
    }
  }
}
for (
  const variant of ["", "slot", "ancestor", "self", "shift", "target", "alias"]
) testSuper(variant);
for (const variant of ["", "slot", "fixed", "root"]) testSuper(variant, true);
