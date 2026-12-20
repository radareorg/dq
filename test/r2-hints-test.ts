import { testClient } from "./harness/client.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { AssignExpression, ConstantExpression } from "../src/ir/IR.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";

const addr = 0x1000;
let queries = 0;
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(cmd: string) {
      if (cmd !== "ahj") return "";
      queries++;
      return JSON.stringify([
        { addr, enum: "Color", ret: 0, stackframe: 16 },
        { addr: addr + 4, enum: "Color", nword: 1 },
        { addr: addr + 8, enum: "Alias" },
        { addr: -1, enum: "Color" },
      ]);
    },
  }),
);
const ops = [0, 4, 8, 12].map((offset) => ({
  addr: addr + offset,
  size: 4,
  type: "mov",
  opcode: "mov r8, 2",
  esil: "2,r8,=",
  opex: {
    operands: [{ type: "reg", value: "r8", size: 4 }, {
      type: "imm",
      value: 2,
    }],
  },
}));
const host = testClient({
  getRegisterProfile: () => ({
    alias_info: [],
    reg_info: [{ name: "r8", size: 32, offset: 0, type_str: "gpr", type: 0 }],
  }),
  getFunctionAt: () => ({ addr, name: "color", size: 16, callconv: "" }),
  getFunctionCFG: () => ({ blocks: [{ addr, ops, succs: [] }] }),
  getAnalysisHints: () => client.getAnalysisHints(),
  getEnumsJson: () => ({
    Color: { Blue: 2 },
    Alias: { A: 2, B: 2 },
    Other: { Red: 2 },
  }),
});
const fn = new IRBuilder(host).buildIRForFunctionAt(addr)!;
const constants = fn.basicBlocks.get(addr)!.instructions.map((inst) =>
  ((inst.expr as AssignExpression).src as ConstantExpression).constant
);
if (client.getAnalysisHints().size !== 3 || queries !== 1) {
  throw Error("hint snapshot");
}
if (
  constants[0].enumHint?.member !== "Blue" ||
  constants.slice(1).some((c) => c.enumHint)
) throw Error("only the unambiguous hinted operand is an enum");
if (fn.factNotes.length !== 2 || constants.some((c) => Number(c.value) !== 2)) {
  throw Error("return and frame hints must preserve machine values");
}
