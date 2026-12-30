import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
let target = 0x9af94;
let referenceType = "CALL";
const calls: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    cmd(command: string) {
      calls.push(command);
      if (command === "axtj @ 0x9af94") {
        return JSON.stringify([
          { from: -60, type: "CALL" },
          { from: 0x98298, type: referenceType },
        ]);
      }
      if (command === "aoj 1 @ 0x98298") {
        return JSON.stringify([{
          addr: 0x98298,
          type: "call",
          jump: target,
          bytes: "80fffc2c",
        }]);
      }
      throw Error(`unexpected query ${command}`);
    },
  } as R2Pipe),
);
function assert(name: string, condition: boolean) {
  if (!condition) throw Error(name);
  console.log(`PASS ${name}`);
}
assert(
  "incoming call evidence is checked against the decoded target",
  client.getIncomingDirectCallsAt(0x9af94)[0] === 0x98298,
);
assert(
  "invalid reference addresses never become reads",
  !calls.some((command) => command.includes("0x-")),
);
assert(
  "discard analysis requires every incoming reference to be verified",
  client.getIncomingDirectCallsAt(0x9af94, true).length === 0,
);
target = 0x9af92;
assert(
  "stale references cannot establish an entry boundary",
  client.getIncomingDirectCallsAt(0x9af94).length === 0,
);
target = 0x9af94;
referenceType = "DATA";
assert(
  "data pointers do not establish code entry boundaries",
  client.getIncomingDirectCallsAt(0x9af94).length === 0,
);
referenceType = "CALL";
const profile = {
  alias_info: [{ role_str: "PC", reg: "pc" }, { role_str: "LR", reg: "lp" }],
  reg_info: ["pc", "lp"].map((name, i) => ({
    name,
    size: 32,
    offset: i * 32,
    type_str: "gpr",
  })),
};
const host: any = {
  getRegisterProfile: () => profile,
  getFunctions: () => [{ name: "misaligned", addr: 0x9af92, size: 4 }],
  getFunctionCFG: () => ({
    blocks: [{
      addr: 0x9af92,
      succs: [],
      ops: [{
        addr: 0x9af92,
        size: 4,
        bytes: "ffff612f",
        type: "load",
        opcode: "ld.hu 12128[lp], lp",
        esil: "12128,lp,+,[2],lp,=",
      }],
    }],
  }),
  getFunctionVars: () => [],
  getComments: () => [],
  getStrings: () => [],
  getStructsJson: () => [],
  getEnumsJson: () => ({}),
  getIncomingDirectCallsAt: (address: number) =>
    client.getIncomingDirectCallsAt(address),
};
const fn = new IRBuilder(host).buildIRForFunctionAt(0x9af92)!;
assert(
  "padding before a proven interior call target gets a boundary diagnostic",
  fn.diagnostics.length === 1 && fn.diagnostics[0].includes("0x9af94") &&
    fn.diagnostics[0].includes("0x98298"),
);
assert(
  "diagnostics do not silently change selected function ownership",
  fn.addr === 0x9af92 && fn.basicBlocks.has(0x9af92),
);
referenceType = "DATA";
assert(
  "padding-looking bytes alone do not diagnose a false function",
  new IRBuilder(host).buildIRForFunctionAt(0x9af92)!.diagnostics.length === 0,
);
