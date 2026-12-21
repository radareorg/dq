import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const owner = "Lorg/example/Util";
const name = `${owner}.method.join(Ljava/lang/String;I)V`;
const pipe = {
  fload: () => "",
  cmd(command: string): string {
    if (command === "icj") {
      return JSON.stringify([{
        classname: owner,
        lang: "java",
        methods: [{ name, addr: 0x1000, flags: ["static"] }],
      }]);
    }
    return "[]";
  },
} as unknown as R2Pipe;
const method = new Radare2Client(new MetadataContext(pipe)).getClassFacts()[0]
  ?.methods[0];
assert(
  "dex methods keep their name and get no C++ parameter list",
  method?.name === name && method.parameterTypes.length === 0 &&
    method.isStatic && method.owner === owner,
);

const scoped = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command: string) {
      if (command === "icj") {
        return JSON.stringify(
          ["first.Item", "second.Item"].map((classname, i) => ({
            classname,
            lang: "java",
            fields: [{ name: "value", offset: 4 + i * 4 }],
            methods: [{ name: "read", addr: 0x2000 + i * 16 }],
          })),
        );
      }
      return "[]";
    },
  } as unknown as R2Pipe),
).getClassFacts();
assert(
  "equal class basenames in distinct packages keep separate methods and fields",
  scoped.length === 2 &&
    scoped.every((cls, i) =>
      cls.methods.length === 1 && cls.methods[0].owner === cls.name &&
      cls.fields[0].offset === 4 + i * 4
    ),
);
