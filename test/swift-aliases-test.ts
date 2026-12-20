import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
const names = ["_$s1A1aSiyF", "_$s1A1bSiyF"];
const reader = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd: (command: string) =>
      command.trim() === "isj"
        ? JSON.stringify([
          null,
          { name: 42, vaddr: 4096 },
          { name: "_$sInvalid", vaddr: -1 },
          { name: "_$sRounded", vaddr: Number.MAX_SAFE_INTEGER + 1 },
          ...[...names, names[1], "func.1000"].map((name) => ({
            name,
            vaddr: 4096,
          })),
        ])
        : "[]",
  }),
);
if (
  reader.getMangledName(4096) !== names[0] ||
  reader.getMangledNames(4096).join() !== names.join() ||
  reader.getMangledNames(4112).length ||
  reader.getMangledNames(-1).length ||
  reader.getMangledNames(Number.MAX_SAFE_INTEGER + 1).length
) throw Error("aliases changed primary name or lost a symbol");
if (reader.getGoFunctionAt(4096)) {
  throw Error("malformed rows invented a Go function");
}
