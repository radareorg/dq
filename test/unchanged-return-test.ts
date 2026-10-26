import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");
for (
  const [bits, result, arguments_] of [
    [64, "x0", ["x0"]],
    [8, "a", ["x", "y", "a"]],
  ] as const
) {
  const info = { name: "identity", addr: 0x1000, size: 4 };
  const operations = [{ addr: 0x1000, size: 4, opcode: "ret", type: "ret" }];
  const profile = {
    alias_info: [
      { role_str: "PC", reg: "pc" },
      { role_str: "R0", reg: result },
      ...arguments_.map((reg, i) => ({ role_str: `A${i}`, reg })),
    ],
    reg_info: ["pc", ...arguments_].map((name, i) => ({
      name,
      size: bits,
      offset: i * 64,
      type_str: "gpr",
    })),
  };
  const client = new Radare2Client(
    new MetadataContext({
      cmd(command: string): string {
        if (command === "drpj") return JSON.stringify(profile);
        if (command === "ij") {
          return JSON.stringify({ bin: { bits, lang: "c" } });
        }
        if (command === "aflj" || command.startsWith("afij")) {
          return JSON.stringify([info]);
        }
        if (command.startsWith("agfj")) {
          return JSON.stringify([{
            ...info,
            blocks: [{ addr: 0x1000, size: 4, ops: operations }],
          }]);
        }
        if (command.startsWith("aoj")) return JSON.stringify(operations);
        if (command.startsWith("afsj")) {
          return JSON.stringify({
            name: "identity",
            ret: `uint${bits}_t`,
            argc: arguments_.length,
            args: arguments_.map((_, i) => ({
              name: `input${i}`,
              type: `uint${bits}_t`,
            })),
          });
        }
        if (command.startsWith("afcrj")) {
          return JSON.stringify({ ret: result, args: arguments_ });
        }
        return "[]";
      },
      fload(): string {
        throw Error("unexpected file load");
      },
    }),
  );
  const fn = new IRBuilder(client).buildIRForFunctionAt(0x1000);
  if (!fn) throw Error("missing identity function");
  const code = new CCodeGenerator().generateFunction(
    new Structurer(client).structure(fn),
  );
  if (!code.includes(`return input${arguments_.length - 1};`)) {
    throw Error(`unchanged argument in ${result} lost\n${code}`);
  }
}
console.log(
  "PASS unchanged return-register arguments in first and noncontiguous ABI slots",
);
