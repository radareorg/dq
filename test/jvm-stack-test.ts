import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import {
  applyJvmSignature,
  recoverJvmStack,
} from "../src/analysis/JvmStackRecovery.ts";
import {
  AssignmentNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  VariableDeclNode,
} from "../src/ast/HighLevelAST.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import type { FunctionType } from "../src/ir/IRTypes.ts";
import { IRFunction, TypeInfo } from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { R2Pipe } from "../src/r2pipe.ts";

function instructions(...ops: string[]) {
  const fn = new IRFunction("example", 0x100);
  const bb = fn.createBlock(fn.addr);
  const parser = new DisassemblyParser();
  ops.forEach((disasm, i) => {
    bb.addInstruction(
      parser.parseOp({
        addr: fn.addr + i,
        size: 1,
        type: disasm.endsWith("return") ? "ret" : "unk",
        disasm,
      }),
    );
  });
  recoverJvmStack(fn);
  return bb.instructions;
}
function recover(...ops: string[]) {
  return instructions(...ops).at(-1)!;
}

const sum = recover("iload_1", "iload_2", "isub", "ireturn").sourceReturn;
if (!(sum instanceof BinaryExpr) || sum.toString() !== "(l1 - l2)") {
  throw Error("local order: " + sum);
}
const literal = recover('ldc "two"', "areturn").sourceReturn;
if (!(literal instanceof ConstExpr) || literal.value !== "two") {
  throw Error("ldc");
}
const branch =
  recover("iload_0", "bipush 10", "if_icmple 0x123").sourceCondition;
if (!(branch instanceof BinaryExpr) || branch.toString() !== "(l0 <= 10)") {
  throw Error("branch: " + branch);
}
const missing = recover("iload_0", "unsupported", "ireturn").sourceReturn;
if (
  !(missing instanceof CallExpr) || missing.callKind !== "unknown-value" ||
  missing.addrRange[0] !== 0x102
) {
  throw Error("stale operand");
}

for (
  const [op, value] of [
    ["bipush 0", 0],
    ["ldc 0xffffffff", -1],
    ["ldc_w 0x80000000", -2147483648],
    ["ldc2_w 0xffffffffffffffff", -1],
    ["ldc2_w 0x8000000000000000", -9223372036854775808n],
    ["ldc2_w #5", undefined],
    ["sipush 0xffff", -1],
    ["bipush 0xff", -1],
    ["bipush 256", undefined],
    ["sipush 0x10000", undefined],
    ["ldc2_w 9007199254740993", 9007199254740993n],
    ["ldc2_w -9223372036854775808", -9223372036854775808n],
    ["ldc2_w 18446744073709551616", undefined],
  ] as const
) {
  const expr =
    recover(op, op.startsWith("ldc2_w") ? "lreturn" : "ireturn").sourceReturn;
  if (
    value === undefined
      ? !(expr instanceof CallExpr && expr.callKind === "unknown-value")
      : !(expr instanceof ConstExpr && expr.value === value)
  ) throw Error(op);
}

for (const generator of [new JavaCodeGenerator(), new KotlinCodeGenerator()]) {
  const expr = recover("ldc2_w 0x20000000000001", "lreturn").sourceReturn!;
  if (generator.generateExpression(expr) !== "9007199254740993L") {
    throw Error(
      "inexact long rendering: " + generator.generateExpression(expr),
    );
  }
}
for (
  const [raw, expected] of [["255", "(l255 - 1)"], ["-1", "(l255 - 1)"], [
    "127",
    "(l255 + 127)",
  ], ["-128", "(l255 - 128)"]]
) {
  const update = recover("iinc 255 " + raw);
  if (
    !(update.sourceStatement instanceof AssignmentNode) ||
    update.sourceStatement.value.toString() !== expected || update.unlifted
  ) throw Error("wrong delta: " + raw);
}
for (const update of [["iinc 1 -2"], ["iconst_0", "istore_1"]]) {
  const ops = instructions(
    "iload_1",
    "iconst_1",
    "iadd",
    ...update,
    "iload_1",
    "isub",
    "ireturn",
  );
  const saved = ops[0].sourceStatement;
  if (
    !(saved instanceof VariableDeclNode) ||
    saved.initializer?.toString() !== "l1" ||
    ops.at(-1)?.sourceReturn?.toString() !== "((" + saved.name + " + 1) - l1)"
  ) throw Error("lost live stack value across " + update);
}
if (
  recover("iload_0", "iinc 1 1", "ireturn").sourceReturn?.toString() !== "l0"
) throw Error("increment dropped unrelated stack slot");
if (!recover("iinc 0 256").unlifted) throw Error("unrepresentable iinc");

let reads = 0;
const pipe = {
  fload: () => "",
  cmd(command: string) {
    if (command === "ij") return JSON.stringify({ bin: { lang: "java 20" } });
    if (command === "java prototypes j") {
      reads++;
      return JSON.stringify({
        name: "pkg/Demo",
        methods: [
          { addr: 256, name: "f", signature: "(II)I", is_static: true },
          { addr: 280, name: "f", signature: "()V", is_static: false },
        ],
      });
    }
    return "";
  },
} as unknown as R2Pipe;
const r2 = new Radare2Client(new MetadataContext(pipe));
if (
  r2.getJavaMethodAt(256) !== "Lpkg/Demo;.method.f(II)I" ||
  r2.getJavaMethodAt(280) !== "Lpkg/Demo;.method.f()V" ||
  r2.getJavaStaticAt(256) !== true || r2.getJavaStaticAt(280) !== false ||
  reads !== 1
) throw Error("overloaded class methods");
console.log("PASS JVM declaration and stack facts");

for (const isStatic of [false, true]) {
  const sig: FunctionType = {
    name: "entry0",
    parameters: [{ name: "l5", type: TypeInfo.integer(32) }],
    returnType: TypeInfo.integer(32),
  };
  if (
    !applyJvmSignature(sig, "Lpkg/Demo;.method.example(JDI)V", isStatic) ||
    sig.jvmStatic !== isStatic || sig.returnType.name !== "void" ||
    sig.parameters.map((p) => p.name).join(",") !==
      (isStatic ? "l0,l2,l4" : "l0,l1,l3,l5")
  ) throw Error("wrong method slots");
}
