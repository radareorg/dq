import { transparentThunkTarget } from "../src/analysis/Thunk.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { CFGNormalizer } from "../src/analysis/CFGNormalizer.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
const profile = {
  alias_info: [
    { role_str: "A0", reg: "x0" },
    { role_str: "R0", reg: "x0" },
    {
      role_str: "SP",
      reg: "sp",
    },
    { role_str: "PC", reg: "pc" },
    { role_str: "LR", reg: "x30" },
  ],
  reg_info: ["x0", "x1", "x16", "x17", "x19", "x20", "x30", "sp", "pc"].map((
    name,
    i,
  ) => ({ name, size: 64, offset: i * 64, type_str: "gpr" })),
};
const arch = ArchModel.fromRegisterProfile(profile);
const op = (addr: number, type: string, esil: string, jump?: number) => ({
  addr,
  size: 4,
  type,
  esil,
  jump,
});
const graph = (ops: ReturnType<typeof op>[]) => ({
  blocks: [{ addr: 0x1000, size: ops.length * 4, ops, succs: [] }],
});
const direct = graph([op(0x1000, "jmp", "0x2000,pc,=", 0x2000)]);
assert(
  "direct thunks recover an external target",
  JSON.stringify(transparentThunkTarget(direct, arch)) === '{"address":8192}',
);
for (
  const esil of [
    "0,x0,=,0x2000,pc,=",
    "0x3000,pc,=",
    "1,0x8000,=[8],0x2000,pc,=",
    "0x2000,pc,=,GOTO",
  ]
) {
  assert(
    "the final branch must agree and preserve arguments: " + esil,
    !transparentThunkTarget(graph([op(0x1000, "jmp", esil, 0x2000)]), arch),
  );
}
const indirect = graph([
  op(0x1000, "lea", "0x8000,x16,="),
  op(0x1004, "load", "0,x16,+,DUP,tmp,=,[8],x16,="),
  op(0x1008, "rjmp", "x16,pc,:="),
]);
assert(
  "ARM64 import veneers recover the exact loaded slot",
  JSON.stringify(transparentThunkTarget(indirect, arch)) === '{"slot":32768}',
);
for (const reg of ["x0", "x19", "x20", "sp", "x30"]) {
  const changed = graph([
    op(0x1000, "mov", `0x8000,${reg},=`),
    op(0x1004, "rjmp", `${reg},pc,:=`),
  ]);
  assert(
    `thunks modifying ${reg} are not transparent`,
    transparentThunkTarget(changed, arch, { args: ["x0"], self: "x20" }) ===
      undefined,
  );
}
assert(
  "stores cannot be hidden inside target setup",
  transparentThunkTarget(
    graph([
      op(0x1000, "mov", "1,0x8000,=[8]"),
      op(0x1004, "jmp", "0x2000,pc,=", 0x2000),
    ]),
    arch,
  ) === undefined,
);
assert(
  "conditional branches and local loops are not thunks",
  transparentThunkTarget(graph([op(0x1000, "cjmp", "", 0x2000)]), arch) ===
      undefined &&
    transparentThunkTarget(graph([op(0x1000, "jmp", "", 0x1000)]), arch) ===
      undefined,
);
let decoded = 0;
const normalized = new CFGNormalizer({
  getFunctionAt: () => ({ addr: 0x1010 }),
  getOpsAt: () => {
    decoded++;
    return [];
  },
}).normalize({
  blocks: [{
    addr: 0x1000,
    size: 4,
    jump: 0x1010,
    ops: direct.blocks[0].ops,
    succs: [],
  }],
});
assert(
  "nearby tail targets remain external without decoding another body",
  normalized.blocks.length === 1 && decoded === 0,
);
const contiguous = new CFGNormalizer({
  getOpsAt: () => {
    decoded++;
    return [];
  },
}).normalize({
  ...direct,
  attributes: functionAttributes("E"),
  blocks: [{ ...direct.blocks[0], jump: 0x1010 }],
});
assert(
  "lineal extent prevents decoding outside the allocated blocks",
  decoded === 0 && contiguous.attributes?.lineal === true,
);

let cyclic = false, mutated = false;
const commands: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command) {
      commands.push(command);
      const addr = Number(command.match(/@ (0x[0-9a-f]+)/)?.[1]);
      if (command.startsWith("afij @")) {
        return JSON.stringify([{
          addr,
          name: `fn${addr}`,
          size: 4,
          calltype: "arm64",
          attrs: addr === 0x3000 ? "NS" : "T",
        }]);
      }
      if (command.startsWith("agfj @")) {
        return JSON.stringify(
          graph([
            op(
              addr,
              "jmp",
              "",
              addr === 0x1000 ? 0x2000 : cyclic ? 0x1000 : 0x3000,
            ),
          ]).blocks.map((bb) => ({
            blocks: [{
              ...bb,
              addr,
              ops: mutated
                ? [op(addr, "mov", "7,x0,="), op(addr + 4, "jmp", "", 0x3000)]
                : bb.ops,
            }],
          })),
        );
      }
      if (command === "afcfj fn12288") {
        return JSON.stringify([{
          name: "target",
          ret: "int",
          args: [{ type: "long" }],
        }]);
      }
      if (command === "drpj") return JSON.stringify(profile);
      if (command.startsWith("afcrj")) {
        return '{"ret":"x0","args":["x0"]}';
      }
      return "[]";
    },
  }),
);
const summary = client.getFunctionSummary(0x1000)!;
assert(
  "thunk chains inherit target noreturn while retaining wrapper linkage",
  summary.forwardTarget?.address === 0x3000 &&
    summary.forwardTarget.chain.length === 2 && summary.doesNotReturn &&
    !summary.attributes.static,
);
const prototype = client.getCallableSignature("", 0x1000);
assert(
  "an address-only wrapper uses the final target's return and argument types",
  prototype?.return === "int" && prototype.args?.[0]?.type === "long",
);
const reads = commands.filter((c) => c.startsWith("agfj")).length;
for (let i = 0; i < 100; i++) client.getFunctionSummary(0x1000);
assert(
  "repeated calls do not reread thunk bodies",
  commands.filter((c) => c.startsWith("agfj")).length === reads,
);
cyclic = true;
client.invalidateMetadata();
assert(
  "mutual thunk cycles remain unresolved and bounded",
  client.getFunctionSummary(0x1000)?.forwardTarget === undefined,
);
cyclic = false;
mutated = true;
client.invalidateMetadata();
assert(
  "a stale T marker cannot erase argument adjustment",
  client.getFunctionSummary(0x1000)?.forwardTarget === undefined,
);
