import { armArithmetic } from "./IntegerIR.ts";
import type { Contract } from "./Contract.ts";
import type { IRExpression } from "../ir/IR.ts";

// Compose a candidate over each acyclic path. The verifier still checks
// the candidate against the machine model before exposing it to callers.
export function branchReturn(
  code: ReadonlyMap<number, number>,
  entry: number,
  render: (e: IRExpression, resolve: (name: string) => string) => string,
): Contract | undefined {
  let budget = 2048, width: 32 | 64 | undefined;
  let conditional = false;
  function limit(s: string) {
    if (s.length > 4096) throw Error("conditional expression too large");
    return s;
  }
  function walk(
    pc: number,
    values: Map<string, string>,
    seen: Set<number>,
    cmp?: [string, string],
  ): string {
    function reg(i: number) {
      return (width === 32 ? "w" : "x") + i;
    }
    function read(i: number) {
      return i === 31 ? "0" : values.get(reg(i)) ?? reg(i);
    }
    function test(cc: number) {
      const op = [
        "==",
        "!=",
        ">=",
        "<",
        "",
        "",
        "",
        "",
        ">",
        "<=",
        "s>=",
        "s<",
        "s>",
        "s<=",
      ][cc];
      if (!cmp || !op) throw Error("missing comparison");
      return limit(`(${cmp[0]} ${op} ${cmp[1]})`);
    }
    for (;; pc += 4) {
      const w = code.get(pc);
      if (w === undefined || --budget < 0 || seen.size >= 256 || seen.has(pc)) {
        throw Error("unbounded path");
      }
      seen.add(pc);
      if (w === 0xd65f03c0) return read(0);
      if (w === 0xd503201f) continue;
      if (w >>> 26 === 5) {
        pc += ((w << 6) >> 6) * 4 - 4;
        continue;
      }
      const rd = w & 31, rn = (w >>> 5) & 31, rm = (w >>> 16) & 31;
      const cond = (w & 0xff000010) === 0x54000000;
      const cb = (w & 0x7e000000) === 0x34000000;
      if (!cond) {
        const bits = w >>> 31 ? 64 : 32;
        if (width && width !== bits) throw Error("mixed widths");
        width = bits;
      }
      if (cond || cb) {
        conditional = true;
        const guard = cond
          ? test(w & 15)
          : `(${read(rd)} ${w & 0x1000000 ? "!=" : "=="} 0)`;
        const yes = walk(
          pc + ((w << 8) >> 13) * 4,
          new Map(values),
          new Set(seen),
          cmp,
        );
        const no = walk(pc + 4, values, seen, cmp);
        return limit(`(${guard} ? ${yes} : ${no})`);
      }
      if (rd === 31 && (w & 0x7f800000) === 0x71000000 && rn !== 31) {
        cmp = [
          read(rn),
          String(((w >>> 10) & 4095) * (w & 0x400000 ? 4096 : 1)),
        ];
      } else if (rd === 31 && (w & 0x7fe0fc00) === 0x6b000000) {
        cmp = [read(rn), read(rm)];
      } else if ((w & 0x7fe00c00) === 0x1a800000) {
        conditional = true;
        if (rd !== 31) {
          values.set(
            reg(rd),
            limit(`(${test((w >>> 12) & 15)} ? ${read(rn)} : ${read(rm)})`),
          );
        }
      } else {
        const a = armArithmetic(w);
        if (!a || a.destination === 31) throw Error("unsupported write");
        if (a.destination !== null) {
          values.set(
            reg(rd),
            render(a.value, (n) => values.get(n) ?? n),
          );
        }
      }
    }
  }
  try {
    const returns = walk(entry, new Map(), new Set());
    if (conditional && width) return { arch: "aarch64", bits: width, returns };
  } catch {
    /* Keep the original inference diagnostic for unsupported functions. */
  }
}
