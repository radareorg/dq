import type { R2Pipe } from "../r2pipe.ts";
import { regions } from "./Regions.ts";

const hex = (n: number) => "0x" + n.toString(16);
type Report = ReturnType<typeof regions>;
function summary(r: Report) {
  const closure = r.entryClosed === undefined
    ? ""
    : `, ${r.closedBlocks} closed block${
      r.closedBlocks === 1 ? "" : "s"
    }, entry ${r.entryClosed ? "closed" : "open"}`;
  const exits = r.directExits
    ? `, ${r.directExits} direct CFG exit${r.directExits === 1 ? "" : "s"}`
    : "";
  return `${r.status} ${r.scope} ${r.name} ${r.proved}/${r.total} instructions, ${r.completeBlocks}/${r.blocks.length} blocks, ${r.transfers} checked transfers${exits}${closure}`;
}

export function regionCommand(
  r2: R2Pipe,
  mode: string,
  solve: (s: string) => string,
) {
  const run = (address?: number) => {
    if (
      address !== undefined && (!Number.isSafeInteger(address) || address < 0)
    ) throw Error("invalid function address");
    const [fn] = r2.cmdj(address === undefined ? "agfj" : "agfj @ " + address);
    if (!fn || address !== undefined && fn.addr !== address) {
      throw Error("missing function, run af");
    }
    return regions(
      fn,
      solve,
      mode === "b" ? Number(r2.cmd("?v $$").trim()) : undefined,
    );
  };
  if (mode === "a") {
    const functions = r2.cmdj("aflj");
    let proved = 0, total = 0, errors = 0, closed = 0;
    for (const fn of functions) {
      try {
        const report = run(fn.addr);
        if (report.entryClosed) closed++;
        proved += report.proved;
        total += report.total;
        r2.log(summary(report));
      } catch (e) {
        errors++;
        r2.log("INCONCLUSIVE " + fn.name + " " + String(e));
      }
    }
    return r2.log(
      `${functions.length} functions, ${errors} unavailable, ${proved}/${total} local effects proved in reported functions, ${closed} closed entries`,
    );
  }
  const r = run();
  if (mode === "j") return r2.log(JSON.stringify(r));
  r2.log(summary(r));
  if (mode === "x") {
    r2.log(
      "Arbitrary entry registers, normal memory events, PC advanced before ESIL. Calls check transfer only. Closed blocks preserve byte/ESIL agreement through all direct successors until return or direct CFG exit. No termination or AST proof.",
    );
  }
  for (const b of r.blocks) {
    if (mode === "b" || mode === "f") {
      r2.log(
        b.status + " block " + hex(b.addr) + " " + b.steps.filter((s) =>
          s.status === "PROVED"
        ).length + "/" + b.steps.length +
          (mode === "f" && b.closed ? " closed" : ""),
      );
    }
    if (mode !== "f") {
      for (const s of b.steps) {
        if (
          mode === "b" || s.status !== "PROVED" || s.boundary ||
          s.directExit !== undefined
        ) {
          r2.log(
            `${s.status} ${hex(s.addr)} ${s.opcode}  ${
              s.reason ?? s.boundary ?? (s.directExit !== undefined
                ? "direct CFG exit to " + hex(s.directExit)
                : s.kind)
            }`,
          );
        }
      }
    }
  }
}
