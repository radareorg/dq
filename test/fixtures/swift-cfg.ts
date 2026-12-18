// Synthetic decoder facts only. Run the same pipeline as pdq, including
// dataflow, region recovery, late cleanup, and Swift rendering.
import { IRBuilder } from "../../src/analysis/IRBuilder.ts";
import { decompileFunction } from "../../src/engine/Decompiler.ts";
import type {
  BasicBlockInfo,
  InstructionInfo,
} from "../../src/r2/RadareInterface.ts";
export const op = (
  addr: number,
  type: string,
  opcode: string,
  esil = "",
): InstructionInfo => ({ addr, size: 4, type, opcode, esil });
export const block = (
  ops: InstructionInfo[],
  jump?: number,
  fail?: number,
): BasicBlockInfo => ({
  addr: ops[0].addr,
  size: ops.length * 4,
  ops,
  jump,
  fail,
  succs: [],
});
export const ret = (addr: number) => op(addr, "ret", "ret");
export const trap = (addr: number) => op(addr, "trap", "brk 7", "0,7,TRAP");
export function render(blocks: BasicBlockInfo[], language = "swift") {
  const host: any = {
    isDartSnapshot: () => false,
    getRegisterProfile: () => ({
      alias_info: [["A0", "x0"], ["A1", "x1"], ["R0", "x0"], ["PC", "pc"], [
        "SP",
        "sp",
      ]]
        .map(([role_str, reg]) => ({ role_str, reg })),
      reg_info: ["x0", "x1", "x2", "x8", "x19", "pc", "sp", "vf", "zf"].map((
        name,
        i,
      ) => ({
        name,
        size: name.endsWith("f") ? 1 : 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    getFunctions: () => [{
      addr: 0x1000,
      size: Math.max(...blocks.map((b) => b.addr + (b.size ?? 0))) - 0x1000,
      callconv: "native",
      name: "probe",
    }],
    getFunctionSignature: () => ({
      ret: "void",
      args: [],
      reflowExactSignature: true,
    }),
    getFunctionCFG: () => ({ blocks }),
    getFunctionVars: () => [],
    getComments: () => [],
    getStrings: () => [],
    getStructsJson: () => [],
    getEnumsJson: () => ({}),
  };
  const ir = new IRBuilder(host, language).buildIRForFunctionAt(0x1000)!;
  const result = decompileFunction(ir, host, language);
  const code = result.renderer.generateFunction(result.ast);
  return { ...result, code };
}
