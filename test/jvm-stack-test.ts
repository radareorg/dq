import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { recoverJvmStack } from "../src/analysis/JvmStackRecovery.ts";
import { BinaryExpr, CallExpr, ConstExpr } from "../src/ast/HighLevelAST.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import { IRFunction } from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { R2Pipe } from "../src/r2pipe.ts";

function recover(...ops: string[]) {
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
  return bb.instructions[ops.length - 1];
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
          { addr: 256, name: "f", signature: "(II)I" },
          { addr: 280, name: "f", signature: "()V" },
        ],
      });
    }
    return "";
  },
} as unknown as R2Pipe;
const r2 = new Radare2Client(new MetadataContext(pipe));
if (
  r2.getJavaMethodAt(256) !== "Lpkg/Demo;.method.f(II)I" ||
  r2.getJavaMethodAt(280) !== "Lpkg/Demo;.method.f()V" || reads !== 1
) throw Error("overloaded class methods");
console.log("PASS JVM declaration and stack facts");
