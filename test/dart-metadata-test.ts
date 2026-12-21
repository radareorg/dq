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
        case "r2flutter -q -j -c":
          return JSON.stringify(
            ["Point", "Other"].map((owner, i) => ({
              name: owner,
              layout: { instance_size: 32 },
              fields: [{ name: "y", offset: 24, flags: { static: false } }, {
                name: "x",
                offset: 32,
                flags: { static: false },
              }],
              methods: [{
                entry: 48 + i,
                owner,
                name: "read",
                kind: "RegularFunction",
                kind_tag: i ? 0x390000 : 0x380000,
              }, {
                entry: 16,
                owner,
                name: "get:y",
                kind: "ImplicitGetter",
              }, {
                entry: 24 + i,
                owner,
                name: "get:y",
                kind: "ImplicitGetter",
              }, {
                entry: 32 + i,
                owner,
                name: "get:x",
                kind: "ImplicitGetter",
              }],
            })),
          );
        case signatureCommand:
          return JSON.stringify([
            { addr: address, signature: "int()" },
            { addr: 2, name: "twice" },
            { addr: 3, name: "stub" },
            { addr: 3, name: "other" },
            {
              addr: 16,
              name: "method.Point.get:y",
              signature: "dynamic(Other)",
            },
            {
              addr: 24,
              name: "method.Point.get:y",
              signature: "dynamic(Point)",
            },
            {
              addr: 25,
              name: "method.Other.get:y",
              signature: "dynamic(Point)",
            },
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
header = {
  dart_version: "3.4.0",
  cws: 8,
  kind: 3,
  vm_data: 0,
  iso_data: 0x2000,
};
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

if (
  client.getDartFunctionSignature(16) || client.getDartFunctionSignature(25) ||
  client.getDartFunctionSignature(24) !== "dynamic(Point)" ||
  client.getDartMethod(16) || client.getDartMethod(24)?.field?.offset !== 24 ||
  client.getDartMethod(32)?.field ||
  client.getDartMethod(48)?.instanceFields?.get(24)?.name !== "y" ||
  client.getDartMethod(49)?.instanceFields ||
  commands.filter((c) => c === "r2flutter -q -j -c").length !== 1
) throw Error("Dart getter ownership or layout was not verified");
