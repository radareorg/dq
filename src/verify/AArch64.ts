import { type Bounds, memoryAccess } from "./Memory.ts";
import { hasInstructionBytes, isAddress } from "../r2/AddressRange.ts";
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
        throw Error("invalid or duplicate A64 instruction");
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
  bits === 64 ? v : "((_ extract 31 0) " + v + ")";
export const inputs = Array.from({ length: 31 }, (_, i) => "x" + i);

export interface Snapshot {
  guard: string;
  before: string[];
  after?: string[];
}

export interface LoopChecks {
  limits: Map<number, number>;
  excess: string[];
}

interface Frame {
  target: number;
  resume: number;
  before: string[];
  seen: Set<number>;
}
export interface CallChecks {
  visits: Map<number, Snapshot[]>;
  badLinks: string[];
}
interface State {
  frames: Frame[];
  counts: Map<number, number>;
  depth: number;
  regs: string[];
  guard: string;
  // Operands of the last CMP. Other flag writers are unsupported.
  cmp?: [string, string];
}

function condition(code: number, cmp?: [string, string]): string {
  if (!cmp) throw Error("condition without a modeled CMP");
  const [a, b] = cmp;
  const op = [
    "=",
    "",
    "bvuge",
    "bvult",
    "",
    "",
    "",
    "",
    "bvugt",
    "bvule",
    "bvsge",
    "bvslt",
    "bvsgt",
    "bvsle",
  ][code];
  if (code === 1) return `(distinct ${a} ${b})`;
  if (!op) throw Error("unsupported condition code");
  return `(${op} ${a} ${b})`;
}

// Build a total register transformer. Both arms must terminate, including
// syntactically reachable arms that the caller's preconditions might rule out.
export function execute(
  code: ReadonlyMap<number, number>,
  entry: number,
  regs: string[],
  prefix: string,
  definitions: string[],
  sites?: ReadonlyMap<number, Snapshot[]>,
  bounds?: Bounds,
  loops?: LoopChecks,
  calls?: CallChecks,
) {
  const exits: State[] = [];
  let steps = 0;
  let writes = 0;
  function define(value: string) {
    const name = prefix + (++writes);
    definitions.push(`(define-fun ${name} () (_ BitVec 64) ${value})`);
    return name;
  }
  function walk(pc: number, state: State, seen: Set<number>) {
    while (true) {
      const where = " at 0x" + pc.toString(16);
      const limit = loops?.limits.get(pc);
      if (limit !== undefined && loops) {
        const count = state.counts.get(pc) ?? 0;
        if (count >= limit) {
          // Every cut edge is a proof obligation, never an assumed exit.
          loops.excess.push(state.guard);
          return;
        }
        state.counts.set(pc, count + 1);
        seen.clear();
      }
      if (seen.has(pc)) throw Error("loop" + where);
      if (++steps > 2048 || state.depth++ >= 256 || exits.length >= 128) {
        throw Error("execution limit" + where);
      }
      seen.add(pc);
      const word = code.get(pc);
      if (word === undefined || !isAddress(pc)) {
        throw Error("missing instruction" + where);
      }
      // Capture the incoming guard before a branch forks. Branches preserve
      // all modeled registers, so their two outgoing views are identical.
      const visits = sites?.get(pc);
      const snapshot: Snapshot | undefined = visits && {
        guard: state.guard,
        before: [...state.regs],
      };
      if (snapshot) {
        visits?.push(snapshot);
        if (word !== 0xd65f03c0) snapshot.after = snapshot.before;
      }
      if (word === 0xd65f03c0) {
        const frame = state.frames.pop();
        if (frame && calls) {
          calls.badLinks.push(
            `(and ${state.guard} (distinct ${state.regs[30]} ${
              bv(frame.resume, 64)
            }))`,
          );
          calls.visits.get(frame.target)!.push({
            guard: state.guard,
            before: frame.before,
            after: [...state.regs],
          });
          pc = frame.resume;
          seen = new Set(frame.seen);
          continue;
        }
        exits.push(state);
        return;
      }
      const bits = word >>> 31 ? 64 : 32;
      const rd = word & 31, rn = (word >>> 5) & 31, rm = (word >>> 16) & 31;
      const read = (i: number) =>
        i === 31 ? bv(0, bits) : view(state.regs[i], bits);
      const matches = (mask: number, value: number) =>
        ((word & mask) >>> 0) === value;
      const a = read(rn), b = read(rm);
      let result: string | undefined;
      let writesSP = false;
      if (matches(0xfc000000, 0x94000000)) {
        const target = pc + ((word << 6) >> 6) * 4;
        if (!calls?.visits.has(target)) {
          throw Error("undeclared direct call" + where);
        }
        if (
          state.frames.length >= 8 || target === entry ||
          state.frames.some((f) => f.target === target)
        ) throw Error("recursive or deep call" + where);
        state.regs[30] = bv(pc + 4, 64);
        if (snapshot) snapshot.after = [...state.regs];
        state.frames.push({
          target,
          resume: pc + 4,
          before: [...state.regs],
          seen,
        });
        seen = new Set();
        pc = target;
        continue;
      }
      if (matches(0xfc000000, 0x14000000)) { // B imm26
        pc += ((word << 6) >> 6) * 4;
        continue;
      }
      if (matches(0x7e000000, 0x34000000) || matches(0xff000010, 0x54000000)) {
        const take = word >>> 24 === 0x54
          ? condition(word & 15, state.cmp)
          : `(${word & 0x01000000 ? "distinct" : "="} ${read(rd)} ${
            bv(0, bits)
          })`;
        const target = pc + ((word << 8) >> 13) * 4;
        walk(target, {
          ...state,
          counts: new Map(state.counts),
          frames: [...state.frames],
          regs: [...state.regs],
          guard: `(and ${state.guard} ${take})`,
        }, new Set(seen));
        state.guard = `(and ${state.guard} (not ${take}))`;
      } else if (
        matches(0x1f800000, 0x11000000) || matches(0x1fe0fc00, 0x0b000000)
      ) {
        const immediate = !!(word & 0x10000000),
          sub = !!(word & 0x40000000),
          flags = !!(word & 0x20000000);
        writesSP = immediate && !flags && rd === 31;
        const lhs = immediate && rn === 31 ? view(state.regs[31], bits) : a;
        const rhs = immediate
          ? bv(((word >>> 10) & 4095) * (word & 0x400000 ? 4096 : 1), bits)
          : b;
        if (flags) {
          if (!sub || rd !== 31) throw Error("unsupported flags" + where);
          state.cmp = [lhs, rhs];
        } else result = `(${sub ? "bvsub" : "bvadd"} ${lhs} ${rhs})`;
      } else if (matches(0x1fe0fc00, 0x0a000000)) {
        const op = ["bvand", "bvor", "bvxor"][(word >>> 29) & 3];
        if (!op) throw Error("unsupported flags" + where);
        result = `(${op} ${a} ${b})`;
      } else if (matches(0xff800000, 0xf9000000) && bounds?.cells.length) {
        if (rn === 31) {
          bounds.violations.push(
            `(and ${state.guard} (distinct (bvand ${state.regs[31]} ${
              bv(15, 64)
            }) ${bv(0, 64)}))`,
          );
        }
        const address = `(bvadd ${state.regs[rn]} ${
          bv(((word >>> 10) & 4095) * 8, 64)
        })`;
        const load = !!(word & 0x400000);
        const value = memoryAccess(
          bounds,
          state.guard,
          state.regs,
          address,
          load ? undefined : read(rd),
          define,
        );
        if (load) result = value;
        else if (snapshot) snapshot.after = [...state.regs];
      } else if (matches(0x7f800000, 0x52800000)) { // MOVZ
        const shift = ((word >>> 21) & 3) * 16;
        if (shift >= bits) throw Error("invalid MOVZ" + where);
        result = bv(BigInt((word >>> 5) & 65535) << BigInt(shift), bits);
      } else if (matches(0x7fe00c00, 0x1a800000)) {
        result = `(ite ${condition((word >>> 12) & 15, state.cmp)} ${a} ${b})`;
      } else if (word !== 0xd503201f) {
        throw Error("unsupported instruction" + where);
      }
      if (result && (rd !== 31 || writesSP)) {
        const value = bits === 32 ? `((_ zero_extend 32) ${result})` : result;
        state.regs[rd] = define(value);
        if (snapshot) snapshot.after = [...state.regs];
      }
      pc += 4;
    }
  }
  walk(
    entry,
    { frames: [], counts: new Map(), depth: 0, regs: [...regs], guard: "true" },
    new Set(),
  );
  if (!exits.length) throw Error("no terminating path");
  return regs.map((_, i) =>
    exits.slice(1).reduce(
      (v, e) => `(ite ${e.guard} ${e.regs[i]} ${v})`,
      exits[0].regs[i],
    )
  );
}
