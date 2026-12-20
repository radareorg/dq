import {
  binary,
  integerTerm,
  type IntegerWrite,
  literal,
  reg,
} from "./IntegerIR.ts";
import type { Snapshot } from "./Machine.ts";

export const rvReturn = 0x00008067;

export function rvArithmetic(word: number): IntegerWrite | undefined {
  const opcode = word & 127, rd = (word >>> 7) & 31, funct = (word >>> 12) & 7;
  const read = (i: number) => i === 0 ? literal(0, 64) : reg(i, 64, false);
  const a = read((word >>> 15) & 31);
  const op =
    ["+", undefined, undefined, undefined, "^", undefined, "|", "&"][funct];
  if (!op) return;
  const destination = rd === 0 ? null : rd;
  if (opcode === 0x13) {
    return { destination, value: binary(op, a, literal(word >> 20, 64), 64) };
  }
  const high = word >>> 25;
  if (opcode !== 0x33 || !(high === 0 || (high === 32 && funct === 0))) return;
  return {
    destination,
    value: binary(high === 32 ? "-" : op, a, read((word >>> 20) & 31), 64),
  };
}

export function executeRV(
  code: ReadonlyMap<number, number>,
  entry: number,
  inputs: string[],
  prefix: string,
  defs: string[],
  sites?: ReadonlyMap<number, Snapshot[]>,
) {
  const regs = [...inputs];
  for (let i = 0; i < 256; i++) {
    const pc = entry + i * 4;
    const word = code.get(pc);
    if (word === undefined) throw Error("missing RV64 instruction");
    const visits = sites?.get(pc);
    const before = visits && [...regs];
    if (word === rvReturn) {
      if (before) visits?.push({ guard: "true", before });
      return regs;
    }
    const write = rvArithmetic(word);
    if (!write) {
      throw Error("unsupported RV64 instruction at 0x" + pc.toString(16));
    }
    if (write.destination !== null) {
      const name = prefix + i;
      defs.push(
        `(define-fun ${name} () (_ BitVec 64) ${
          integerTerm(write.value, regs)
        })`,
      );
      regs[write.destination] = name;
    }
    if (before) visits?.push({ guard: "true", before, after: [...regs] });
  }
  throw Error("execution limit");
}
