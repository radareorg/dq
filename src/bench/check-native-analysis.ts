// Loaded with pdq. by the plugin integration test. Compare the host API
// with the standard commands in the same session before metadata export.
import type { ScriptAPI } from "../api/Script.ts";
import type { NativeAnalysis } from "../r2/NativeAnalysis.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";

declare const pdq: ScriptAPI;

const host = pdq.r2 as ScriptAPI["r2"] & { analysis?: NativeAnalysis };
pdq.setRenderer(() => {
  const analysis = host.analysis;
  if (!analysis) return { code: "qjs", format: "text" };
  const rows = host.cmd("k anal/types/*").split("\n")
    .filter((line) => /^(struct|typedef|fcnlink)\./.test(line));
  if (
    analysis.typeRows()?.trimEnd() !== rows.join("\n") ||
    JSON.stringify(analysis.enums()) !== JSON.stringify(host.cmdj("tej"))
  ) {
    throw Error("Native type rows or enum members differ from r2");
  }
  const { types } = host.cmdj("tfj");
  const puts = types.find((type: { name: string }) => type.name === "puts");
  if (
    !puts ||
    JSON.stringify(analysis.functionType("puts")) !== JSON.stringify(puts) ||
    analysis.functionType("r2dq_missing_prototype") !== null ||
    analysis.functionType("not a single key") !== undefined
  ) {
    throw Error("Native prototype lookup differs from the type database");
  }
  const [fn] = host.cmdj("afij");
  const current = analysis.functions(fn.addr)?.[0];
  const listed = analysis.functions()?.find((f) => f.addr === fn.addr);
  for (const row of [current, listed]) {
    if (
      !row || row.name !== fn.name || row.size !== fn.size ||
      row.attrs !== fn.attrs || row.origin !== fn.origin ||
      row.module !== fn.module || row.object !== fn.object ||
      row.calltype !== fn.calltype
    ) {
      throw Error("Native function record differs from afij");
    }
  }
  const expected: InstructionInfo[] = host.cmdj("aoj " + fn.ninstrs);
  const actual = analysis.operands(fn.addr, fn.ninstrs);
  if (!actual?.length || actual.length !== expected.length) {
    throw Error("Native operand count differs from aoj");
  }
  const fields = [
    "addr",
    "size",
    "bytes",
    "mnemonic",
    "type",
    "delay",
    "cond",
    "ptrsize",
    "immbase",
    "nword",
    "opex",
  ] as const satisfies readonly (keyof InstructionInfo)[];
  for (const [i, op] of expected.entries()) {
    for (const field of fields) {
      if (JSON.stringify(actual[i][field]) !== JSON.stringify(op[field])) {
        throw Error(`Native ${field} differs from aoj at ${op.addr}`);
      }
    }
  }
  return { code: "jsc", format: "text" };
});
