import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import type { R2Pipe } from "../src/r2pipe.ts";

const valid = [0x20000400, 0x101, 0x131, 0x151];
function reset(words: number[], entry = 0x100, executable = true) {
  const client = new Radare2Client(
    new MetadataContext({
      cmd(command: string) {
        if (command === "ij") {
          return JSON.stringify({
            bin: {
              arch: "arm",
              bits: 16,
              endian: "little",
              bintype: "elf",
              baddr: 0,
            },
          });
        }
        if (command === "iej") {
          return JSON.stringify([{ type: "program", vaddr: entry }]);
        }
        if (command === "iSj") {
          return JSON.stringify([{
            vaddr: 0x100,
            size: 0x100,
            perm: executable ? "-r-x" : "-r--",
          }]);
        }
        if (command === "pv4j 4 @ 0x0") {
          return JSON.stringify(words.map((value) => ({ value })));
        }
        throw Error(command);
      },
    } as R2Pipe),
  );
  return client.isArmResetEntry(0x100);
}
if (!reset(valid) || reset(valid, 0x110) || reset(valid, 0x100, false)) {
  throw Error("program entry or mapping");
}
for (
  const [slot, value] of [[0, 0], [0, 9], [0, 0x140], [1, 0x100], [1, 0x111], [
    2,
    0,
  ], [3, 0x351]]
) {
  const words = valid.slice();
  words[slot] = value;
  if (reset(words)) throw Error("bad vector at " + slot);
}
