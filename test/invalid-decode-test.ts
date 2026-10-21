import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  RegisterExpression,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
for (const type of ["ill", "invalid", "unk", "unknown"]) {
  const unmodeled = type === "unk" || type === "unknown";
  const marker = unmodeled ? "<unmodeled-instruction>" : "<invalid-decode>";
  const opcode = unmodeled ? "sq s0, 48(sp)" : "invalid";
  const r2: any = {
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "PC", reg: "pc" }],
      reg_info: ["s0", "s1", "pc"].map((name, i) => ({
        name,
        size: 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    analyzeAll: () => {},
    getFunctions: () => [{
      name: "bad_decode",
      addr: 0x1000,
      size: 28,
      callconv: "native",
    }],
    getFunctionSignature: () => ({
      ret: "void",
      args: [],
      reflowExactSignature: true,
    }),
    getFunctionCFG: () => ({
      blocks: [{
        addr: 0x1000,
        size: 28,
        succs: [],
        ops: [
          {
            addr: 0x1000,
            size: 4,
            type: "mov",
            opcode: "li s0, 5",
            esil: "5,s0,=",
          },
          {
            addr: 0x1004,
            size: 4,
            type,
            opcode,
            bytes: "7444ff7f",
            esil: "",
          },
          {
            addr: 0x1008,
            size: 4,
            type: "add",
            opcode: "add s1, s0, 1",
            esil: "1,s0,+,s1,=",
          },
          { addr: 0x100c, size: 4, type: "nop", opcode: "nop", esil: "," },
          {
            addr: 0x1010,
            size: 4,
            type: "null",
            opcode: "unmodeled valid instruction",
            esil: "",
          },
          {
            addr: 0x1014,
            size: 4,
            type: "unk",
            opcode: "move s0, s1",
            esil: "s1,s0,=",
          },
          { addr: 0x1018, size: 4, type: "nop", opcode: "nop", esil: "" },
        ],
      }],
    }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const fn = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
  const insts = fn.basicBlocks.get(0x1000)!.instructions;
  assert(
    `${type} no-ESIL instruction becomes a distinct explicit opaque effect`,
    insts[1].expr instanceof UnknownEffectExpression &&
      insts[1].unlifted?.includes(marker) === true,
  );
  assert(
    `${type} decode barrier prevents pre-lift constants crossing it`,
    insts[2].expr instanceof AssignExpression &&
      insts[2].expr.src instanceof BinaryOpExpression &&
      insts[2].expr.src.left instanceof RegisterExpression,
  );
  assert(
    `${type} bounded fallback preserves known nop and does not guess other empty ESIL`,
    !insts[3].expr && !insts[4].expr,
  );
  assert(
    `${type} unknown operation class retains modeled ESIL and known nop`,
    insts[5].expr instanceof AssignExpression && !insts[5].unlifted &&
      !insts[6].expr && !insts[6].unlifted,
  );
  const code = new CCodeGenerator(false).generateFunction(
    new Structurer(r2).structure(fn),
  );
  assert(
    `${type} output names exact address/bytes in standalone diagnostic`,
    code.includes("__reflow_unknown_effect(") && code.includes("0x1004") &&
      code.includes("7444ff7f") && !/= __reflow_unknown_effect/.test(code) &&
      (unmodeled
        ? code.includes(opcode) && !code.includes("invalid instruction decode")
        : code.includes("invalid instruction decode")),
  );

  if (unmodeled) {
    for (const language of ["dalvik", "cil", "hermes"]) {
      r2.getBinLang = () => language;
      const managed = new IRBuilder(r2).buildIRForFunctionAt(0x1000)!;
      assert(
        `${type} ${language} preserves later semantic adapter handling`,
        !managed.basicBlocks.get(0x1000)!.instructions[1].unlifted,
      );
    }
  }
}
