import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  RegisterExpression,
} from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function folded(esil: string, value = "1", valueBits = 64): bigint {
  const operations = [
    {
      addr: 0x1000,
      size: 4,
      opcode: `mov ${value}, value`,
      type: "mov",
      esil: `${value},value,=`,
    },
    { addr: 0x1004, size: 4, opcode: "mov result, value", type: "mov", esil },
    { addr: 0x1008, size: 4, opcode: "ret", type: "ret" },
  ];
  const info = { name: "folded", addr: 0x1000, size: 12 };
  const profile = {
    alias_info: [{ role_str: "PC", reg: "pc" }, {
      role_str: "R0",
      reg: "result",
    }],
    reg_info: ["value", "result", "pc"].map((name, index) => ({
      name,
      size: name === "value" ? valueBits : 64,
      offset: index * 64,
      type_str: "gpr",
    })),
  };
  const client = new Radare2Client(
    new MetadataContext({
      cmd(command: string): string {
        if (command === "drpj") return JSON.stringify(profile);
        if (command === "ij") {
          return JSON.stringify({ bin: { arch: "x86", bits: 64, lang: "c" } });
        }
        if (command === "aflj" || command.startsWith("afij")) {
          return JSON.stringify([info]);
        }
        if (command.startsWith("agfj")) {
          return JSON.stringify([{
            ...info,
            blocks: [{ addr: 0x1000, size: 12, ops: operations }],
          }]);
        }
        if (command.startsWith("aoj")) return JSON.stringify(operations);
        if (command.startsWith("afsj")) {
          return JSON.stringify({
            name: "folded",
            ret: "uint64_t",
            argc: 0,
            args: [],
          });
        }
        if (command.startsWith("afcrj")) {
          return JSON.stringify({
            ret: "result",
            args: [],
          });
        }
        return "[]";
      },
      fload(): string {
        throw Error("no files should be loaded");
      },
    }),
  );
  const fn = new IRBuilder(client).buildIRForFunctionAt(0x1000);
  if (!fn) throw Error("missing synthesized function");
  for (const block of fn.basicBlocks.values()) {
    for (const instruction of block.instructions) {
      for (const effect of instructionExprs(instruction)) {
        if (
          effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression &&
          effect.dst.register.name === "result" &&
          effect.src instanceof ConstantExpression
        ) {
          return BigInt.asUintN(64, BigInt(effect.src.constant.value));
        }
      }
    }
  }
  throw Error("constant result was not propagated");
}
for (const count of [64, 65, 0xffffffff]) {
  if (
    folded(`${count},value,<<,result,=`) !== 0n ||
    folded(`${count},value,>>,result,=`) !== 0n
  ) {
    throw Error(`temporal folding masked an out-of-range shift count ${count}`);
  }
}
if (folded("0,value,+,result,=", "0x100000001", 32) !== 1n) {
  throw Error("temporal folding ignored a register's read width");
}
console.log(
  "PASS temporal constant propagation honors ESIL shift bounds and register widths",
);
