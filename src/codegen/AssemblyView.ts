import type { DisassemblyLine } from "../r2/RadareInterface.ts";
import type { RenderedSource } from "./codegen.ts";

/** Keep every instruction while aligning source statements with their origins. */
export function assemblyView(
  source: RenderedSource,
  disassembly: readonly DisassemblyLine[],
): string {
  const pending = new Map(disassembly.map((inst) => [inst.addr, inst.opcode]));
  const addresses = [...pending.keys()].sort((a, b) => a - b);
  const positions = new Map(addresses.map((addr, index) => [addr, index]));
  const lines = source.code.replace(/\n$/, "").split("\n");
  const signature = source.headerLines ?? 0;
  const anchors = new Set(source.addrs?.slice(signature + 1, -1));
  const rows: { addr?: number; asm: string; code: string }[] = [];
  const instruction = (addr: number, code = "") => {
    rows.push({ addr, asm: pending.get(addr) ?? "", code });
    pending.delete(addr);
  };
  const flush = () => {
    for (const addr of addresses) {
      if (pending.has(addr)) instruction(addr);
    }
  };
  let next = 0;
  lines.forEach((code, index) => {
    // Backends without source locations show independent columns.
    if (!source.addrs) {
      const addr = addresses[index];
      if (addr !== undefined) instruction(addr, code);
      else rows.push({ asm: "", code });
      return;
    }
    if (index === lines.length - 1) flush();
    const addr = source.addrs[index];
    const position =
      index > signature && index < lines.length - 1 && addr !== undefined
        ? positions.get(addr)
        : undefined;
    if (position !== undefined) {
      while (next < position) {
        const preceding = addresses[next++];
        if (pending.has(preceding) && !anchors.has(preceding)) {
          instruction(preceding);
        }
      }
      instruction(addr!, code);
    } else rows.push({ addr, asm: "", code });
  });
  flush();
  const addressWidth = rows.reduce(
    (width, row) =>
      Math.max(
        width,
        row.addr === undefined ? 0 : `0x${row.addr.toString(16)}`.length,
      ),
    10,
  );
  const assemblyWidth = disassembly.reduce(
    (width, inst) => Math.max(width, inst.opcode.length),
    30,
  );
  return rows.map(({ addr, asm, code }) =>
    `${
      (addr === undefined ? "" : `0x${addr.toString(16)}`).padEnd(addressWidth)
    } | ${asm.padEnd(assemblyWidth)} | ${code}`.trimEnd()
  ).join("\n");
}
