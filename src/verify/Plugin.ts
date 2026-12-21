import { wrapperAST } from "./Wrapper.ts";
import { callSetupAST } from "./CallSetup.ts";
import { flowContract } from "./FlowEquivalence.ts";
import { earlyReturns } from "./EarlyReturns.ts";
import { ReturnNode } from "../ast/HighLevelAST.ts";
import { statementContract } from "./Statements.ts";
import { prologue } from "./Prologue.ts";
import { targetFor, targetForR2 } from "./Targets.ts";
import { Logger } from "../utils/Logger.ts";
import { Decompiler } from "../engine/Decompiler.ts";
import { returnContract } from "./Equivalence.ts";
import { infer } from "./Infer.ts";
import type { R2Pipe } from "../r2pipe.ts";
import { instructions } from "./Machine.ts";
import { queries, type Query } from "./Contract.ts";
import { exportQuery, readModel, report } from "./Results.ts";

import { regionCommand } from "./RegionCommands.ts";

const help = [
  "pdqvb                Check local AArch64 byte/ESIL effects in the current block",
  "pdqvf                Show local effects and closed blocks in this function",
  "pdqva                Summarize local checks across analyzed functions",
  "pdqvj                Print function local checks as JSON",
  "pdqvx                Explain unchecked effects and assumptions",
  "pdqv contract.json   Verify the analyzed function at the current seek",
  "pdqv* contract.json  Export SMT-LIB queries for radius2 --solve",
  "pdqvd                Check AArch64 returns, reads, tail arguments or call setup",
  "pdqvi                Infer and check a return, read flow, tail or scoped contract",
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

function decompiledContract(
  r2: R2Pipe,
  entry: number,
  code: ReadonlyMap<number, number>,
) {
  const level = Logger.level;
  try {
    Logger.setLevel("WARN");
    const ast = new Decompiler(undefined, "C").decompileAt(entry).ast;
    try {
      return ast.body.statements.length === 1 &&
          ast.body.statements[0] instanceof ReturnNode
        ? returnContract(ast)
        : statementContract(ast);
    } catch (error) {
      const partial = wrapperAST(ast, code, entry) ?? flowContract(ast) ??
        earlyReturns(code, entry, ast) ??
        prologue(code, entry, ast) ?? callSetupAST(ast, code, entry, r2);
      if (partial) return partial;
      throw error;
    }
  } finally {
    Logger.setLevel(level);
  }
}

export function verifyCommand(r2: R2Pipe, arg: string): void {
  try {
    if (!arg || arg === "?") return r2.log(help);
    if (/^[bfajx]$/.test(arg)) {
      if (
        r2.cmd("e asm.arch").trim() !== "arm" ||
        r2.cmd("e asm.bits").trim() !== "64" ||
        r2.cmd("e cfg.bigendian").trim() !== "false"
      ) throw Error("local checks require little-endian AArch64");
      return regionCommand(r2, arg, (smt) => solve(r2, smt));
    }
    const match = arg === "i" || arg === "d"
      ? [arg, arg, ""]
      : /^([*s]?)\s+(.+)$/.exec(arg);
    if (!match) throw Error("see pdqv?");
    const [, mode, path] = match;
    const input = path ? r2.fload(path.trim()) : "";
    if (mode === "s") return r2.log(solve(r2, input));
    const arch = r2.cmd("e asm.arch").trim();
    const spec = mode === "d"
      ? { arch: "aarch64" }
      : mode === "i"
      ? { arch: targetForR2(arch).arch }
      : JSON.parse(input);
    if (
      arch !==
        targetFor(spec.arch).r2Arch ||
      r2.cmd("e asm.bits").trim() !== "64" ||
      r2.cmd("e cfg.bigendian").trim() !== "false"
    ) throw Error("architecture does not match contract");
    const entry = Number(r2.cmd("?v $$").trim());
    const [fn] = r2.cmdj("agfj");
    if (fn?.addr !== entry) {
      throw Error("seek to the function entry and run af");
    }
    const code = instructions(fn);
    const contract = mode === "d"
      ? decompiledContract(r2, entry, code)
      : mode === "i"
      ? infer(code, entry, spec.arch)
      : spec;
    const checks = queries(
      code,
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
      if (q.requireSat || q.requireUnsat) continue;
      if (mode === "i" && model !== null) {
        throw Error("inferred contract failed verification");
      }
      if (mode === "d") {
        q.label = "decompiled " +
          (contract.callSetup || contract.flow || contract.prologue ||
              contract.early
            ? "AST "
            : contract.bits + "-bit AST ") +
          q.label;
      }
      if (mode !== "i") r2.log(report(q, model));
    }
    if (mode === "i") r2.log(JSON.stringify(contract));
  } catch (e) {
    r2.log("INCONCLUSIVE " + (e instanceof Error ? e.message : String(e)));
  }
}
