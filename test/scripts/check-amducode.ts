// Optional local smoke test. See doc/roadmap/esil.md for the two patch revisions.
import { ArchModel } from "../../src/arch/ArchUtils.ts";
import { DisassemblyParser } from "../../src/analysis/DisassemblyParser.ts";
import {
  AssignExpression,
  RegisterExpression,
  UnimplementedExpression,
  UnknownEffectExpression,
  walkIRExpression,
} from "../../src/ir/IR.ts";
import { EsilParser } from "../../src/r2/esil.ts";
import type { InstructionInfo } from "../../src/r2/RadareInterface.ts";
import { amdControl, amdStatus } from "../../src/semantics/AmdUcode.ts";

const [plugin, zen, triad] = Deno.args;
if (!triad) {
  throw Error(
    "expected paths to the plugin, 08101004 patch and 02000008 patch",
  );
}
function run(file: string, command: string, bundle = false) {
  const args = ["-NN", "-I", plugin, "-e", "scr.color=0"];
  if (bundle) args.push("-i", "r2dq.r2.js");
  args.push("-qc", command, file);
  const output = new Deno.Command("r2", { args }).outputSync();
  const decode = (b: Uint8Array) => new TextDecoder().decode(b).trim();
  if (!output.success) throw Error(decode(output.stderr));
  return decode(output.stdout);
}
for (
  const [file, count, expected] of [[zen, 320, 65], [triad, 64, 26]] as const
) {
  if (run(file, "e asm.arch") !== "amducode") {
    throw Error("amducode plugin not active");
  }
  const arch = ArchModel.fromRegisterProfile(JSON.parse(run(file, "drpj")));
  const sizes = arch.getRegisterSizes();
  const parser = new EsilParser(
    sizes,
    "pc",
    false,
    amdStatus(arch, sizes),
    () => "little",
  );
  const disasm = new DisassemblyParser(arch);
  const ops: InstructionInfo[] = JSON.parse(
    run(file, "b 2304;aoj " + count + " @ entry0"),
  );
  if (ops.length !== count) throw Error("incomplete sample");
  let barriers = 0;
  let transfers = 0;
  for (const op of ops) {
    const site = "0x" + op.addr.toString(16);
    const control = amdControl(op, disasm.parseOp(op), parser);
    if (op.opex?.modeled === false) {
      if (
        !(control instanceof UnimplementedExpression) ||
        !control.reason.includes(site) ||
        !control.reason.includes("id " + op.id) ||
        !control.reason.includes(op.opex.raw!)
      ) throw Error(site + " lost diagnostic");
      barriers++;
      continue;
    }
    if (
      !op.opex?.modeled || !op.esil ||
      control instanceof UnknownEffectExpression
    ) throw Error(site + " " + control);
    const lift = parser.liftAll(op.esil, op.addr);
    if (!lift.complete) throw Error(site + " " + lift.effects);
    const writes = new Set<string>();
    for (const effect of lift.effects) {
      walkIRExpression(effect, {
        visitExpression(e) {
          if (
            e instanceof AssignExpression && e.dst instanceof RegisterExpression
          ) writes.add(e.dst.register.name);
        },
      });
    }
    for (const name of op.regs_write ?? []) {
      if (!writes.has(name)) {
        throw Error(site + " lost write to " + name + " in " + op.esil);
      }
    }
    if (op.opex.external || op.type === "ret") {
      if (!control) throw Error(site + " lost exit");
      transfers++;
    }
  }
  if (barriers !== expected) {
    throw Error("unexpected barrier count " + barriers);
  }
  console.log(
    count + " slots,",
    count - barriers,
    "modeled,",
    transfers,
    "ROM exits or completions,",
    barriers,
    "barriers",
  );
}

const code = run(zen, "s 0x7b8;af;pdq", true);
const targets = [
  ...code.matchAll(/__reflow_amducode_rom_jump\((0x[\da-f]+)\)/g),
].map((m) => m[1]).sort();
if (
  targets.join() !== "0x7bf,0x7bf,0x92b,0xaba,0xb8f" ||
  !code.includes("unknown effects (0xbf0, 0xc08)") ||
  (code.match(/__reflow_unknown_effect/g) ?? []).length !== 2 ||
  /indirect_jump|unknown_value|unresolved control flow|esil_value/.test(code) ||
  !code.includes("msr1 + (reg1 * 2)") || !code.includes("reg8 =")
) throw Error(code);
console.log("PASS pdq at 0x7b8");

// Refresh the values used by the self-contained IR regression independently
// from the plugin's evaluator. Only step in r2's private ESIL register arena.
function step(
  file: string,
  addr: number,
  steps: number,
  initial: Record<string, number>,
  expected: Record<string, number | bigint>,
) {
  const cmd = [
    "s " + addr,
    "aei",
    "aeip",
    ...Object.entries(initial).map(([name, value]) =>
      "aer " + name + "=" + value
    ),
    ...Array(steps).fill("aes"),
    ...Object.keys(expected).map((name) => "aer " + name),
  ];
  const actual = run(file, cmd.join(";")).split(/\s+/).map(BigInt);
  if (
    actual.length !== Object.keys(expected).length ||
    Object.values(expected).some((value, i) => actual[i] !== BigInt(value))
  ) throw Error("0x" + addr.toString(16) + " unexpected registers " + actual);
}
step(zen, 0x7c0, 2, { reg11: 6, rom: 0 }, {
  reg0: 0xffffffff,
  ucf: 1,
  uzf: 0,
  rom: 0,
  pc: 0x7d0,
});
step(zen, 0x7c0, 2, { reg11: 7, rom: 0 }, {
  reg0: 0,
  ucf: 0,
  uzf: 1,
  rom: 0xb8f,
});
step(zen, 0x7dc, 2, { reg9: 0x100002011 }, { reg0: 0, uzf: 1, pc: 0xbf0 });
step(zen, 0xc00, 1, { reg1: 0x20, msr1: 0x10 }, {
  reg8: BigInt(run(zen, "pv8 @0x2d1")),
});
step(zen, 0x928, 1, { reg8: 2, ucf: 1, reg1: 0 }, { reg0: 2, ucf: 1 });
step(zen, 0x928, 1, { reg8: 2, ucf: 1, reg1: 1 }, { reg0: 0x80000001, ucf: 0 });
step(zen, 0x590, 1, { reg8: 0x10000000f }, { reg10: 4 });
step(triad, 0x48, 1, { t56d: 0x2000 }, { t10d: 0x1304, pf: 0, sf: 0, zf: 0 });
console.log("PASS stepped ESIL register values");
