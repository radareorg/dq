import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

const commands: string[] = [];
const headerCommand = "r2flutter -q -j -H";
const signatureCommand = "r2flutter -q -j -f";
const poolCommand = "r2flutter -jO pp+16";
const address = 0x1000;
let header: object = { error: "Dart snapshots not found" };
const client = new Radare2Client(
  new MetadataContext({
    cmd(command) {
      commands.push(command);
      switch (command) {
        case "drpj":
          return JSON.stringify({
            alias_info: [{ role_str: "SP", reg: "sp" }],
            reg_info: [{ name: "x15" }],
          });
        case "Lcj":
          return '[{"name":"r2flutter"}]';
        case headerCommand:
          return JSON.stringify(header);
        case signatureCommand:
          return JSON.stringify([
            { addr: address, signature: "int()" },
            { addr: 2, name: "twice" },
            { addr: 3, name: "stub" },
            { addr: 3, name: "other" },
          ]);
        case "r2flutter -jO pp+24":
          return '{"pp_slot":{"resolved_kind":"string"}}';
        case "r2flutter -jO pp+32":
          return '{"pp_slot":{"pp_offset":16,"resolved_kind":"string","resolved_name":"wrong"}}';
        case poolCommand:
          return '{"pp_slot":{"resolved_kind":"string","resolved_name":"hello"}}';
        default:
          throw Error(`Unexpected command: ${command}`);
      }
    },
    fload() {
      throw Error("Unexpected file load");
    },
  }),
);

if (
  client.getRegisterProfile()?.alias_info[0].reg !== "sp" ||
  client.isDartSnapshot()
) {
  throw Error("Enabled Dart AOT analysis for a native binary");
}
client.context.invalidateAnalysis();
GlobalConfig.set("lang", "dart");
if (
  client.getDartFunctionSignature(address) !== undefined ||
  client.resolveDartPoolRef(16) !== undefined ||
  commands.filter((command) => command.startsWith("r2flutter ")).join() !==
    headerCommand
) {
  throw Error(`Native binary triggered Dart metadata reads: ${commands}`);
}

GlobalConfig.set("lang", "C");
header = { kind: 3, vm_data: 0, iso_data: 0x2000 };
commands.length = 0;
client.beginInvocation();
if (
  !client.isDartSnapshot() ||
  client.getRegisterProfile()?.alias_info[0].reg !== "x15" ||
  client.getDartFunctionSignature(address) !== "int()" ||
  client.getDartFunction(2)?.name !== "twice" ||
  client.getDartFunction(3) !== undefined ||
  client.resolveDartPoolRef(16)?.name !== "hello" ||
  commands.filter((command) => command.startsWith("r2flutter ")).join() !==
    [headerCommand, signatureCommand, poolCommand].join()
) {
  throw Error(`Dart snapshot metadata was not recovered: ${commands}`);
}
console.log("PASS Dart metadata reads require a detected snapshot");

if (client.resolveDartPoolRef(24) || client.resolveDartPoolRef(32)) {
  throw Error("Incomplete or mismatched Dart pool evidence");
}
