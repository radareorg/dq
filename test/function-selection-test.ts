import { GlobalConfig } from "../src/utils/Config.ts";
import { Decompiler } from "../src/engine/Decompiler.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const commands: string[] = [];
const outer = { addr: 0x1000, name: "outer", size: 0x1004, calltype: "arm64" };
const inner = { addr: 0x2000, name: "inner", size: 4, calltype: "arm64" };
const zero = { addr: 0, name: "zero", size: 4 };
const rows = new Map<number, any[]>([
  [0, [zero]],
  [0x1000, [outer]],
  [0x2000, [outer, inner]],
  [0x2001, [inner]],
  [0x9000, [{ ...outer, size: 4 }]],
  [0xdead, []],
  [0xbad, [{ name: "malformed" }]],
]);
const pipe = {
  cmd(command: string): string {
    commands.push(command);
    if (/^(?:aa\w*|aft|afva|avrr)(?:\s|$)/.test(command)) {
      throw Error(`decompilation must not run analysis: ${command}`);
    }
    const address = Number(command.match(/@ (0x[0-9a-f]+)/)?.[1]);
    if (command === "aflc") return "3";
    if (command === "aflj") return JSON.stringify([outer, inner, zero]);
    if (command.startsWith("afij @ ")) {
      return JSON.stringify(rows.get(address) ?? []);
    }
    if (command === "ij") return '{"bin":{"lang":""}}';
    if (command.startsWith("afsj @ ")) return '{"ret":"void","args":[]}';
    if (command.startsWith("agfj @ ")) {
      return JSON.stringify([{
        blocks: [{
          addr: address,
          size: 4,
          ops: [{
            addr: address,
            size: 4,
            type: "ret",
            opcode: "ret",
            esil: "",
          }],
        }],
      }]);
    }
    if (command === "drpj") {
      return JSON.stringify({
        alias_info: [{ role_str: "R0", reg: "x0" }],
        reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }],
      });
    }
    if (command.startsWith("k ")) return "";
    return "[]";
  },
} as R2Pipe;
const client = new Radare2Client(new MetadataContext(pipe));
assert(
  "targeted lookup prefers an exact entry among overlapping owners",
  client.getFunctionAt(0x2000)?.name === "inner",
);
assert(
  "targeted lookup retains calling convention metadata",
  client.getFunctionAt(0x2000)?.callconv === "arm64",
);
assert(
  "actual ownership supports blocks outside entry plus summed size",
  client.getFunctionAt(0x9000)?.addr === 0x1000,
);
assert(
  "a hole in a function's bounding range is not a containing function",
  client.getFunctionAt(0x1800) === undefined,
);
assert("zero is a valid function entry", client.getFunctionAt(0)?.addr === 0);
assert(
  "missing and malformed targeted answers cannot become functions",
  client.getFunctionAt(0xdead) === undefined &&
    client.getFunctionAt(0xbad) === undefined,
);
const beforeInvalid = commands.length;
for (const address of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
  assert(
    "invalid addresses are rejected without host queries",
    client.getFunctionAt(address) === undefined,
  );
}
assert(
  "invalid addresses performed no host queries",
  commands.length === beforeInvalid,
);

const engine = new Decompiler(client, "c");
commands.length = 0;
assert(
  "single-function decompilation uses targeted lookup",
  engine.decompileAt(0x2001).ir.addr === 0x2000 && !commands.includes("aflj"),
);
assert(
  "decompilation does not probe for automatic analysis",
  !commands.includes("aflc"),
);
commands.length = 0;
const selection = engine.decompileMany([0x2001, 0x1000, 0x2000, 0x1000]);
assert("selection creation stays lazy", commands.length === 0);
assert(
  "only the first selected body is lifted on the first iteration",
  selection.next().value?.ir.addr === 0x2000 &&
    commands.filter((c) => c.startsWith("agfj ")).length === 1,
);
assert(
  "selection order and canonical-entry deduplication are preserved",
  [...selection].map((result) => result.ir.addr).join(",") === String(0x1000) &&
    commands.filter((c) => c === "afij @ 0x1000").length === 1 &&
    !commands.includes("aflj"),
);
commands.length = 0;
let rejected = false;
try {
  [...engine.decompileMany([0x1000, 0xdead])];
} catch {
  rejected = true;
}
assert(
  "all targets are validated before any body is lifted",
  rejected && !commands.some((c) => c.startsWith("agfj ")) &&
    !commands.includes("drpj"),
);
commands.length = 0;
assert(
  "all-functions selection still enumerates once",
  [...engine.decompileAll()].length === 3 &&
    commands.filter((c) => c === "aflj").length === 1,
);

commands.length = 0;
let missing = "";
try {
  engine.decompileAt(0xdead);
} catch (error) {
  missing = String(error);
}
assert(
  "an unanalysed address reports the missing function without running analysis",
  missing.includes("run af or aaa first") && !commands.includes("aflc"),
);
const missingSignatures: string[] = [];
const emptyClient = new Radare2Client(
  new MetadataContext({
    cmd(command: string) {
      missingSignatures.push(command);
      return "[]";
    },
  } as R2Pipe),
);
emptyClient.getFunctionSignature(0xdead);
assert(
  "decompiling all functions in an empty session does not start analysis",
  [...new Decompiler(emptyClient, "c").decompileAll()].length === 0,
);
assert(
  "missing signatures never invoke aft or other analysis commands",
  !missingSignatures.some((command) =>
    /^(?:aa\w*|aft|afva|avrr)(?:\s|$)/.test(command)
  ),
);

GlobalConfig.set("recompile", false);
GlobalConfig.set("analysis.reachingdefs", true);
GlobalConfig.set("trycatch", true);
const before = [...engine.decompileMany([0x2000, 0x1000], {
  ir: () => {
    GlobalConfig.set("recompile", true);
    GlobalConfig.set("analysis.reachingdefs", false);
    GlobalConfig.set("trycatch", false);
  },
})];
assert(
  "hooks cannot change analysis halfway through a selection",
  before.length === 2 && before.every((result) => result.snapshots.size > 0),
);
commands.length = 0;
const after = engine.decompileAt(0x2000);
assert(
  "a fresh invocation observes new analysis and host options",
  after.snapshots.size === 0 && !commands.includes("iwj"),
);
assert(
  "renderers use the same invocation as analysis",
  before.every((result) => !result.renderer.recompile) &&
    !!after.renderer.recompile,
);
