// Standalone QuickJS bundle. Count real demand at the existing snapshot
// boundary. The wrappers live only for this process and preserve map values.
import { CallSiteAnalyzer } from "../../src/analysis/CallSiteAnalyzer.ts";
import type { ArchModel } from "../../src/arch/ArchUtils.ts";
import { Decompiler } from "../../src/engine/Decompiler.ts";
import {
  ReachingDefsPass,
  type Snapshot,
} from "../../src/passes/ReachingDefsPass.ts";
import { Logger } from "../../src/utils/Logger.ts";
import { tuple } from "./baseline.ts";
import { writes } from "./index.ts";
import type { R2Pipe } from "../../src/r2pipe.ts";

declare const r2: R2Pipe;
Logger.setLevel("error");
const addr = Number(r2.cmd("?v $$").trim());
const reports = new Map<
  Map<number, Snapshot>,
  {
    ms: number;
    exits: Map<number, Snapshot>;
    touched: Set<number>;
    keys: Set<string>;
    reads: number;
    misses: number;
  }
>();
const analyze = ReachingDefsPass.prototype.analyze;
ReachingDefsPass.prototype.analyze = function (
  fn,
  exits = new Map<number, Snapshot>(),
) {
  const start = performance.now();
  const snapshots = analyze.call(this, fn, exits);
  const report = {
    ms: performance.now() - start,
    exits,
    touched: new Set<number>(),
    keys: new Set<string>(),
    reads: 0,
    misses: 0,
  };
  reports.set(snapshots, report);
  // The first public read materializes a private map. Keep that lazy.
  for (const [site, s] of snapshots) {
    const descriptor = Object.getOwnPropertyDescriptor(s, "regs")!;
    Object.defineProperty(s, "regs", {
      ...descriptor,
      get() {
        report.touched.add(site);
        const regs: Snapshot["regs"] = descriptor.get!.call(s);
        if (!Object.hasOwn(regs, "get")) {
          const get = regs.get.bind(regs);
          regs.get = (name) => {
            report.reads++;
            report.keys.add(site + ":" + name);
            const value = get(name);
            if (value == null) report.misses++;
            return value;
          };
        }
        return regs;
      },
    });
  }
  return snapshots;
};
// Shadow the existing alias scan. Preserve its result, including insertion
// order where more than one view of a register is present.
type Lookup = {
  ctx: { callArgRecovery: { archModel(): ArchModel } };
  snapshotRegisterValue(regs: Snapshot["regs"], wanted: string): unknown;
};
const callsProto = CallSiteAnalyzer.prototype as unknown as Lookup;
const original = callsProto.snapshotRegisterValue;
let lookups = 0, visited = 0, different = 0;
callsProto.snapshotRegisterValue = function (regs, wanted) {
  const value = original.call(this, regs, wanted);
  const arch = this.ctx.callArgRecovery.archModel();
  lookups++;
  for (const [name, v] of regs) {
    visited++;
    if (v && arch.sameRegister(name, wanted)) break;
  }
  const direct =
    Map.prototype.get.call(regs, arch.canonicalRegister(wanted) ?? wanted) ??
      undefined;
  if (value !== direct) different++;
  return value;
};
const start = performance.now();
let lifted = start;
const result = new Decompiler(undefined, "c").decompileAt(addr, {
  ir: () => {
    lifted = performance.now();
  },
});
const structured = performance.now();
const code = result.renderer.generateFunction(result.ast);
const rendered = performance.now();
const { ir, snapshots } = result;
const { reads, touched, keys, misses, ms, exits } = reports.get(snapshots)!;
let calls = 0, joins = 0, paired = 0;
for (const b of ir.basicBlocks.values()) {
  for (const [i, inst] of b.instructions.entries()) {
    if (!inst.isCall()) continue;
    calls++;
    if (b.predecessors.size < 2 || b.addr === ir.addr) continue;
    joins++;
    const names = ["x0", "x1"];
    if (
      writes(b).some((w) =>
        w.at < i && (w.dst === "*" || names.includes(w.dst))
      )
    ) continue;
    const pairs = new Set(
      [...b.predecessors].map((p) => tuple(exits.get(p.addr), names)),
    );
    if (!pairs.has(undefined) && pairs.size > 1) paired++;
  }
}
console.log(JSON.stringify({
  addr,
  blocks: ir.basicBlocks.size,
  snapshots: snapshots.size,
  passes: reports.size,
  touched: touched.size,
  reads,
  unique: keys.size,
  misses,
  calls,
  joins,
  paired,
  lookups,
  visited,
  different,
  lines: code.trim().split("\n").length,
  gotos: code.match(/\bgoto\b/g)?.length ?? 0,
  raw: code.split("\n").filter((l) => /\b(?:[wx]\d+|sp)\b/.test(l)).length,
  lift: lifted - start,
  pass: ms,
  rest: structured - lifted - ms,
  render: rendered - structured,
}));
