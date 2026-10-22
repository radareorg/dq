import { decompileFunction } from "../src/engine/Decompiler.ts";
import { createRenderer } from "../src/codegen/Renderers.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
const commands: string[] = [];
(globalThis as any).r2 = {
  cmd(command: string) {
    commands.push(command);
    if (command === "drpj") {
      return JSON.stringify({
        alias_info: [{ role_str: "R0", reg: "x0" }],
        reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }],
      });
    }
    return "[]";
  },
  log() {
    throw Error("engine printed output");
  },
};
const client = new Radare2Client();
const ir = new IRFunction("example", 0x1000, new TypeInfo("void", 0));
ir.addInstruction(new IRInstruction(0x1000, 0x1004, IROpcode.Ret, []), 0x1000);
const result = decompileFunction(ir, client);
if (
  result.ir !== ir || result.ast.name !== "example" ||
  !(result.snapshots instanceof Map)
) throw Error("missing pipeline artifacts");
const code = result.renderer.generateFunction(result.ast);
if (!code.includes("example(")) throw Error(code);
if (commands.some((command) => /^(?:afn|afs|afvt|CCu)\s/.test(command))) {
  throw Error("engine exported metadata");
}
for (
  const [alias, canonical] of [["kt", "kotlin"], ["cs", "csharp"], [
    "c++",
    "cpp",
  ]]
) {
  if (
    createRenderer(alias, client).constructor !==
      createRenderer(canonical, client).constructor
  ) throw Error(`renderer alias ${alias}`);
}
if (
  createRenderer("constructor", client).constructor.name !== "CCodeGenerator"
) throw Error("inherited renderer factory accepted");
console.log("PASS engine returns artifacts without printing or exporting");
