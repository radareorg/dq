import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("error");
function assert(name: string, condition: boolean) {
  if (!condition) throw Error(name);
  console.log(`PASS ${name}`);
}
const commands: string[] = [];
let functionExists = true;
let badDecode = false;
let malformedBlock = false;
const client = () =>
  new Radare2Client(
    new MetadataContext({
      cmd(command: string) {
        commands.push(command);
        if (command === "agfj @ 0x0") return "[]";
        if (command === "afij @ 0x0") {
          return JSON.stringify(
            functionExists ? [{ addr: 0, name: "handler", size: 8 }] : [],
          );
        }
        if (command === "afbj @ 0x0") {
          return JSON.stringify([
            { addr: malformedBlock ? -4 : 0, size: 4, ninstr: 1, jump: 8 },
            { addr: 8, size: 4, ninstr: 1 },
          ]);
        }
        if (command === "aoj 1 @ 0x0") {
          return JSON.stringify([{
            addr: 0,
            size: badDecode ? 2 : 4,
            type: "jmp",
            jump: 8,
            esil: "8,pc,=",
          }]);
        }
        if (command === "aoj 1 @ 0x8") {
          return JSON.stringify([{
            addr: 8,
            size: 4,
            bytes: "e0074001",
            type: "ret",
            opcode: "reti",
          }]);
        }
        if (command === "iwj") return "[]";
        throw Error(`unexpected command: ${command}`);
      },
    } as R2Pipe),
  );
const cfg = client().getFunctionCFG(0);
assert(
  "zero-address CFG recovers exact analyzed blocks and edges",
  cfg.blocks.length === 2 && cfg.blocks[0].succs[0] === 8 &&
    cfg.blocks[1].ops[0].bytes === "e0074001",
);
assert(
  "fallback provenance is retained",
  cfg.blocks.every((block) => block.provenance?.includes("r2-afbj")),
);
assert(
  "discontiguous blocks are read individually without analyzing the gap",
  commands.filter((cmd) => cmd.startsWith("aoj")).join(",") ===
      "aoj 1 @ 0x0,aoj 1 @ 0x8" &&
    !commands.some((cmd) => /^(?:af|aaa)$/.test(cmd)),
);
function rejects(name: string) {
  let rejected = false;
  try {
    client().getFunctionCFG(0);
  } catch {
    rejected = true;
  }
  assert(name, rejected);
}
badDecode = true;
rejects("partial block decodes cannot become a CFG");
badDecode = false;
malformedBlock = true;
commands.length = 0;
rejects("negative block addresses cannot become queries");
assert(
  "malformed metadata never reaches aoj",
  !commands.some((cmd) => cmd.startsWith("aoj")),
);
malformedBlock = false;
functionExists = false;
commands.length = 0;
rejects("missing analysis stays missing");
assert(
  "missing functions do not trigger disassembly or implicit analysis",
  !commands.some((cmd) => /^(?:aoj|afbj|aaa|af\s)/.test(cmd)),
);
