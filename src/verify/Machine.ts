import { isAddress } from "../r2/AddressRange.ts";
import { hasInstructionBytes } from "../r2/InstructionBytes.ts";
import type { FunctionCFG } from "../r2/RadareInterface.ts";
import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";

export function instructions(cfg: FunctionCFG): Map<number, number> {
  const code = new Map<number, number>();
  for (const { ops } of cfg.blocks) {
    for (const op of ops) {
      if (
        !isAddress(op.addr) || op.addr % 4 || op.size !== 4 ||
        !hasInstructionBytes(op) || code.has(op.addr)
      ) {
        throw Error("invalid or duplicate four-byte instruction");
      }
      const bytes = op.bytes!.match(/../g)!.map((b) => parseInt(b, 16));
      code.set(
        op.addr,
        Number(integerFromBytes(bytes, 0, integerSemantics(32), true)),
      );
    }
  }
  return code;
}

export const bv = (n: number | bigint, bits: number) =>
  "(_ bv" + BigInt.asUintN(bits, BigInt(n)) + " " + bits + ")";
export const view = (v: string, bits: number) =>
  bits === 64 ? v : "((_ extract " + (bits - 1) + " 0) " + v + ")";
export const inputs = Array.from({ length: 31 }, (_, i) => "x" + i);

export interface Snapshot {
  guard: string;
  before: string[];
  after?: string[];
}
