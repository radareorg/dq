import type { R2Pipe } from "../r2pipe.ts";
import { instructions } from "./Machine.ts";
import { queries, type Query } from "./Contract.ts";
import { exportQuery, readModel, report } from "./Results.ts";

const help = [
  "pdqv contract.json   Verify the analyzed function at the current seek",
  "pdqv* contract.json  Export SMT-LIB queries for radius2 --solve",
  "pdqvs query.smt2     Solve a file and print JSON results",
].join("\n");

// The embedded hosts expose r2 commands, without a subprocess stdin API.
// Pass only the solver's restricted token alphabet through a literal argument.
// Never put a filename, comment, or contract label into the shell command.
function solve(r2: R2Pipe, smt: string): string {
  const data = smt.replace(/;[^\n]*/g, "").replace(/\s+/g, " ").trim();
  if (!data || /[^a-zA-Z0-9_()= -]/.test(data)) {
    throw Error("invalid SMT input");
  }
  if (data.length > 100000) {
    throw Error("query too large for plugin, use the standalone checker");
  }
  const output = r2.cmd(
    "'!!printf '%s' '" + data +
      '\' | "\${R2DQ_RADIUS2:-radius2}" --solve && echo R2DQ_OK',
  ).trim().split(/\r?\n/);
  if (output.pop() !== "R2DQ_OK" || !output.length) {
    throw Error("radius2 --solve failed, check R2DQ_RADIUS2");
  }
  return output.join("\n");
}

export function verifyCommand(r2: R2Pipe, arg: string): void {
  try {
    if (!arg || arg === "?") return r2.log(help);
    const match = /^([*s]?)\s+(.+)$/.exec(arg);
    if (!match) throw Error("see pdqv?");
    const [, mode, path] = match;
    const input = r2.fload(path.trim());
    if (mode === "s") return r2.log(solve(r2, input));
    const contract = JSON.parse(input);
    if (
      r2.cmd("e asm.arch").trim() !==
        (contract.arch === "rv64" ? "riscv" : "arm") ||
      r2.cmd("e asm.bits").trim() !== "64" ||
      r2.cmd("e cfg.bigendian").trim() !== "false"
    ) throw Error("architecture does not match contract");
    const entry = Number(r2.cmd("?v $$").trim());
    const [fn] = r2.cmdj("agfj");
    if (fn?.addr !== entry) {
      throw Error("seek to the function entry and run af");
    }
    const checks = queries(
      instructions(fn),
      entry,
      contract,
      (address) => {
        const [callee] = r2.cmdj("agfj @ " + address);
        if (callee?.addr !== address) {
          throw Error("analyze callee at " + address + " with af");
        }
        return instructions(callee);
      },
    );
    if (mode === "*") return r2.log(checks.map(exportQuery).join("\n"));
    const run = (q: Query) => readModel(q, solve(r2, q.smt));
    for (const q of checks) {
      const model = run(q);
      if (!q.requireSat && !q.requireUnsat) r2.log(report(q, model));
    }
  } catch (e) {
    r2.log("INCONCLUSIVE " + (e instanceof Error ? e.message : String(e)));
  }
}
