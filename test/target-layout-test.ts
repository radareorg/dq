import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";

function check(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log("PASS " + name);
}

function client(pointer: number, long?: number) {
  const commands: string[] = [];
  const data = new Map([
    [
      "tj",
      JSON.stringify({
        types: [
          { type: "void *", size: pointer },
          { type: "long", size: long },
          { type: "broken", size: 1.5 },
        ],
      }),
    ],
    [
      "tsj",
      JSON.stringify([{
        name: "Listed",
        fields: [{ name: "ptr", type: "void *", offset: 0, size: 4 }],
      }]),
    ],
    ["tej", "{}"],
    [
      "k anal/types/*",
      [
        "struct.Record=next,count,words",
        "struct.Record.next=struct Record *,0,0",
        `struct.Record.count=unsigned long int,${pointer / 8},0`,
        `struct.Record.words=size_t,${pointer / 4},2`,
        "struct.Outer=items",
        "struct.Outer.items=struct Record,0,2",
        "struct.Incomplete=first,last",
        "struct.Incomplete.first=int,0,0",
        "struct.Incomplete.last=UnknownType,4,0",
        "struct.Wrapper=inner",
        "struct.Wrapper.inner=struct Listed,0,2",
        "struct.Listed=ptr",
        "struct.Listed.ptr=void *,0,0",
      ].join("\n"),
    ],
  ]);
  const r2 = new Radare2Client(
    new MetadataContext({
      cmd(command: string) {
        commands.push(command);
        return data.get(command) ?? "";
      },
      fload: () => "",
    }),
  );
  return { r2, commands };
}

for (const [pointer, long] of [[32, 32], [64, 32], [64, 64]]) {
  const { r2, commands } = client(pointer, long);
  const fields = r2.getStructLayouts().get("Record")!;
  check(
    `type store uses ${pointer}-bit pointers and ${long}-bit long`,
    fields[0].size === pointer / 8 && fields[1].size === long / 8 &&
      fields[2].size === pointer / 4,
  );
  check(
    "named and embedded arrays agree on the complete record size",
    r2.parseCType("Record")?.size === pointer * 4 &&
      r2.parseCType("Outer")?.size === pointer * 8,
  );
  check(
    "explicit tsj field widths win",
    r2.getStructLayouts().get("Listed")?.[0].size === 4 &&
      r2.parseCType("Wrapper")?.size === 64,
  );
  check(
    "missing fields cannot prove a partial stride",
    r2.parseCType("Incomplete")?.size === 0,
  );
  check(
    "invalid widths cannot enter the base type table",
    !r2.getBaseTypeSizes().has("broken"),
  );
  check(
    "one decode per command",
    ["tj", "tsj", "k anal/types/*"].every((key) =>
      commands.filter((cmd) => cmd === key).length === 1
    ),
  );
}
const missing = client(64).r2;
check(
  "a missing long width cannot prove a nested layout",
  missing.parseCType("Record")?.size === 0 &&
    missing.parseCType("Outer")?.size === 0,
);
