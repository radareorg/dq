import { Logger } from "../../src/utils/Logger.ts";
import { baseline, type Build } from "./baseline.ts";
import { capture, fixture, type Trial } from "./cases.ts";
import { demand, lazy, scan, spans } from "./demand.ts";
import { exits } from "./exits.ts";
import { ssa } from "./ssa.ts";
Logger.setLevel("error");

const output =
  (globalThis as unknown as { print?: (s: string) => void }).print ??
    console.log;
const snapshot: Build = (fn) => baseline(fn, false).read;
const overlay = (build: Build): Build => (fn) => {
  const read = snapshot(fn);
  let extra: ReturnType<Build> | undefined;
  return (q) => {
    const answer = read(q);
    if (answer.length) return answer;
    return (extra ??= build(fn))(q);
  };
};
const engines = {
  A: snapshot,
  exits,
  S: scan,
  I: spans,
  L: lazy,
  B: demand,
  C: ssa,
  AS: overlay(scan),
  AL: overlay(lazy),
  AB: overlay(demand),
  AC: overlay(ssa),
};
const jsc =
  (globalThis as unknown as { preciseTime?: () => number }).preciseTime;
const now = jsc ? () => jsc() * 1000 : () => performance.now();
let checksum = 0;
function measure(t: Trial, build: Build, limit: number) {
  const start = now();
  const read = build(t.fn);
  const built = now();
  for (let i = 0; i < limit; i++) checksum += read(t.queries[i]).length;
  const end = now();
  return [built - start, end - built, end - start];
}
const us = (ms: number) => Math.round(ms * 1000);
function stats([first, ...warm]: number[][]) {
  const sorted = (i: number) => warm.map((r) => r[i]).sort((a, b) => a - b);
  const total = sorted(2);
  return [first[2], sorted(0)[5], sorted(1)[5], total[5], total[9]].map(us);
}
output("fixture engine queries firstRun build50 query50 total50 total90 (us)");
const focus = (globalThis as unknown as { trialCase?: string }).trialCase;
for (
  const kind of focus
    ? [focus]
    : ["capture", "leaf", "diamond", "bridge", "swap", "long", "distant"]
) {
  const make = () => kind === "capture" ? capture() : fixture(kind);
  const n = make().queries.length;
  for (const limit of new Set([1, n])) {
    const rows = Object.entries(engines).filter(([name]) =>
      kind !== "distant" || ["S", "I", "L", "B", "C"].includes(name)
    ).map(([name, build]) => ({
      name,
      build,
      samples: [] as number[][],
    }));
    for (let i = 0; i < 12; i++) {
      for (const row of rows) {
        row.samples.push(measure(make(), row.build, limit));
      }
      rows.push(rows.shift()!);
    }
    for (const row of rows) {
      output([kind, row.name, limit, ...stats(row.samples)].join(" "));
    }
  }
}
output("checksum " + checksum);
