import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../src/ir/IR.ts";
import {
  holdsEntryRegister,
  ReachingDefsPass,
} from "../src/passes/ReachingDefsPass.ts";

Logger.setLevel("error");
function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(name);
  console.log(`PASS ${name}`);
}

for (
  const { base, other, registers, saved, alternate } of [
    {
      base: "amd64",
      other: "ms",
      registers: [
        "rdi",
        "rsi",
        "r8",
        "r9",
        "r10",
        "r11",
        "r12",
        "r13",
        "r14",
        "r15",
      ],
      saved: ["r12", "r13", "r14", "r15"],
      alternate: ["rdi", "rsi", "r12", "r13", "r14", "r15"],
    },
    {
      base: "arm64",
      other: "swift",
      registers: ["x19", "x20", "x21", "x22"],
      saved: ["x19", "x20", "x21", "x22"],
      alternate: ["x19", "x20", "x22"],
    },
    {
      base: "native",
      other: "custom",
      registers: ["left", "right"],
      saved: ["left"],
      alternate: ["right"],
    },
  ]
) {
  let queries = 0;
  let database = [
    `default.cc=${base}`,
    `cc.${base}.preserve=${saved}`,
    `cc.${other}.preserve=${alternate}`,
  ].join("\n");
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command === "tcck") {
          queries++;
          return database;
        }
        if (command === "drpj") {
          return JSON.stringify({
            reg_info: registers.map((name, i) => ({
              name,
              size: 64,
              offset: i * 64,
              type_str: "gpr",
              aliases: [name + "_lo"],
            })),
          });
        }
        if (command.startsWith("afij @")) {
          const addr = Number(command.split(" @ ")[1]);
          const calltype = addr === 0x2000 ? other : base;
          return JSON.stringify([{ name: "target", addr, size: 4, calltype }]);
        }
        return "[]";
      },
    }),
  );
  const arch = client.createArchModel();
  const named = client.createArchModel(undefined, other);
  {
    const fn = new IRFunction("custom_results", 0);
    const call = new IRInstruction(0, 4, IROpcode.Call);
    call.callStorage = arch.callStorage(
      {
        args: [],
        ret: saved[0],
        rets: saved.slice(0, 2),
        error: saved[2],
      },
      true,
      false,
    );
    fn.addInstruction(call, 0);
    fn.addInstruction(new IRInstruction(4, 8, IROpcode.Ret), 0);
    const after = new ReachingDefsPass(arch).analyze(fn).get(4)!.regs;
    assert(
      "call outputs override the default preservation policy, including unseen entry values",
      saved.every((reg, i) =>
        arch.isPreservedByCall(call, reg + "_lo") === (i > 2) &&
        holdsEntryRegister(after, reg, arch) === (i > 2)
      ),
    );
  }
  assert(
    `analysis of the ${other} callee uses its own saved registers`,
    registers.every((name) =>
      named.isPreservedAcrossCalls(name) === alternate.includes(name)
    ),
  );
  for (const address of [undefined, 0x1000, 0x2000]) {
    const expected = address === 0x2000 ? alternate : saved;
    const fn = new IRFunction("caller", 0);
    const block = fn.createBlock(0);
    for (const [i, name] of registers.entries()) {
      block.addInstruction(
        new IRInstruction(
          i * 4,
          i * 4 + 4,
          IROpcode.Assign,
          [],
          new AssignExpression(
            new RegisterExpression(new IRRegister(name, 64)),
            new ConstantExpression(new IRConstant(i + 1, 64)),
          ),
        ),
      );
    }
    const call = new IRInstruction(0x80, 0x84, IROpcode.Call);
    if (address) call.callSummary = client.getFunctionSummary(address);
    block.addInstruction(call);
    block.addInstruction(new IRInstruction(0x84, 0x88, IROpcode.Ret));
    const snapshots = new ReachingDefsPass(arch).analyze(fn);
    const after = snapshots.get(0x84)!.regs;
    const convention = !address
      ? "indirect"
      : address === 0x2000
      ? other
      : base;
    assert(
      `${base} caller respects ${convention} preservation and aliases`,
      registers.every((name) => {
        const kept = expected.includes(name);
        return !!snapshots.get(0x80)!.regs.get(name) &&
          !!after.get(name) === kept &&
          arch.isPreservedByCall(call, name + "_lo") === kept;
      }),
    );
    block.instructions.splice(0, registers.length);
    const entry = new ReachingDefsPass(arch).analyze(fn).get(0x84)!.regs;
    assert(
      `${convention} also applies to unwritten entry registers`,
      registers.every((name) =>
        holdsEntryRegister(entry, name, arch) === expected.includes(name)
      ),
    );
    call.callStorage = { argumentRegisters: [], preservedRegisters: [] };
    assert(
      "an explicit empty call override takes precedence",
      !arch.isPreservedByCall(call, expected[0]),
    );
  }
  assert("one convention database query per metadata snapshot", queries === 1);
  database = `default.cc=${base}\ncc.${base}.preserve=${alternate}`;
  client.invalidateMetadata();
  const updated = client.createArchModel();
  assert(
    "convention edits refresh the policy without mutating earlier models",
    queries === 2 &&
      registers.every((name) =>
        updated.isPreservedAcrossCalls(name) === alternate.includes(name) &&
        arch.isPreservedAcrossCalls(name) === saved.includes(name)
      ),
  );
}

// An unavailable or malformed list cannot establish that every value is lost.
// These profiles deliberately reuse register names at different widths.
for (const size of [32, 64]) {
  const client = new Radare2Client(
    new MetadataContext({
      fload: () => "",
      cmd(command) {
        if (command === "tcck" && size === 32) throw Error("unavailable");
        return "default.cc=broken\ncc.broken.preserve=r8,,r12";
      },
    }),
  );
  const arch = client.createArchModel({
    reg_info: ["r8", "r12"].map((name) => ({ name, size })),
  });
  assert(
    `missing ABI data keeps the ${size}-bit fallback`,
    arch.isPreservedAcrossCalls("r8") === (size === 32) &&
      arch.isPreservedAcrossCalls("r12") === (size === 64),
  );
}
