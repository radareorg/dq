import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
const names = ["_$s1A1aSiyF", "_$s1A1bSiyF"];
const reader = new Radare2Client(
  new MetadataContext({
    cmd: (command: string) =>
      command.trim() === "isj"
        ? JSON.stringify(
          [...names, names[1], "func.1000"].map((name) => ({
            name,
            vaddr: 4096,
          })),
        )
        : "[]",
  } as any),
);
if (
  reader.getMangledName(4096) !== names[0] ||
  reader.getMangledNames(4096).join() !== names.join() ||
  reader.getMangledNames(4112).length
) throw Error("aliases changed primary name or lost a symbol");
