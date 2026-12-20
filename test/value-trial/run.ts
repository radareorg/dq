import { Logger } from "../../src/utils/Logger.ts";
import { baseline, type Build } from "./baseline.ts";
import { capture, fixture, kinds, type Trial } from "./cases.ts";
import { demand, lazy, scan, spans } from "./demand.ts";
import { exits } from "./exits.ts";
import { ssa } from "./ssa.ts";
Logger.setLevel("error");
const builds: Record<string, Build> = {
  A: (fn) => baseline(fn, false).read,
  exits,
  S: scan,
  I: spans,
  L: lazy,
  B: demand,
  C: ssa,
};
function check({ fn, queries, expected }: Trial, build: Build) {
  const read = build(fn);
  return queries.map((q, i) => {
    const answer = read(q);
    if (answer.length && answer.join("|") !== expected[i].join("|")) {
      throw Error(
        fn.name + " expected " + JSON.stringify(expected[i]) + " got " +
          JSON.stringify(answer),
      );
    }
    return answer.length ? "Y" : expected[i].length ? "?" : "-";
  }).join("");
}
console.log(["fixture", ...Object.keys(builds)].join(" "));
for (const kind of ["capture", ...kinds]) {
  const row = Object.values(builds).map((build) => {
    const result = check(kind === "capture" ? capture() : fixture(kind), build);
    if (
      (build === spans || build === scan || build === lazy ||
        build === demand || build === ssa) &&
      result.includes("?")
    ) {
      throw Error(kind + " missing answer");
    }
    if (kind !== "capture" && check(fixture(kind, true), build) !== result) {
      throw Error(kind + " order");
    }
    return result;
  });
  if (kind === "capture" && row.join("") !== "?YYYYYY") {
    throw Error("unexpected capture trace");
  }
  console.log(
    kind,
    row.map((s) => s.length > 2 ? s.replaceAll("Y", "").length + " misses" : s)
      .join(" "),
  );
}

// Both changes invalidate the whole reader. Compare the rebuilt query to
// its independent oracle so a cached answer cannot hide behind the baseline.
for (const build of Object.values(builds)) {
  const t = fixture("preserve");
  check(t, build);
  const join = t.queries[0].block;
  join.instructions[0].callStorage = {
    argumentRegisters: [],
    preservedRegisters: [],
  };
  if (check({ ...t, expected: [[], []] }, build) !== "--") {
    throw Error("stale clobber");
  }
  const d = fixture("diamond");
  check(d, build);
  const pred = d.fn.basicBlocks.get(3)!, use = d.queries[0].block;
  pred.successors.delete(use);
  use.predecessors.delete(pred);
  if (check({ ...d, expected: [["11"], ["11,1"]] }, build) !== "YY") {
    throw Error("stale predecessor");
  }
}
