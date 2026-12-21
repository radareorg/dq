import { type Bounds, memoryAccess } from "./Memory.ts";
import { isAddress } from "../r2/AddressRange.ts";
import { bv, type Snapshot, view } from "./Machine.ts";
import { armArithmetic, integerTerm } from "./IntegerIR.ts";

export function pageAddress(word: number, pc: number) {
  const pages = ((word << 8) >> 13) * 4 + ((word >>> 29) & 3);
  return bv(pc - pc % 4096 + pages * 4096, 64);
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
export interface ReadTrace {
  reads: { index: number; bits: 32 | 64; address: string; guard: string }[];
  tails: { guard: string; destination: number }[];
}
export interface CallChecks {
  trace?: ReadTrace;
  visits: Map<number, Snapshot[]>;
  badLinks: string[];
  tail?: { target: number; mismatches: string[] };
}
interface State {
  readCount: number;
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
  stop?: { pc: number; guards: string[] },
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
      if (stop?.pc === pc) {
        stop.guards.push(state.guard);
        exits.push(state);
        return;
      }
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
        if (calls?.tail) {
          throw Error("expected a direct tail branch, found RET" + where);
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
        const destination = pc + ((word << 6) >> 6) * 4;
        if (calls?.trace && !code.has(destination)) {
          if (!isAddress(destination)) {
            throw Error("invalid tail destination" + where);
          }
          calls.trace.tails.push({ guard: state.guard, destination });
          exits.push(state);
          return;
        }
        if (calls?.tail && !code.has(destination)) {
          if (!isAddress(destination)) {
            throw Error("invalid tail destination" + where);
          }
          if (destination !== calls.tail.target) {
            calls.tail.mismatches.push(state.guard);
          }
          exits.push(state);
          return;
        }
        pc = destination;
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
        (matches(0x7f800000, 0x71000000) || matches(0x7fe0fc00, 0x6b000000)) &&
        rd === 31
      ) {
        const immediate = !!(word & 0x10000000);
        const lhs = immediate ? view(state.regs[rn], bits) : a;
        const rhs = immediate
          ? bv(((word >>> 10) & 4095) * (word & 0x400000 ? 4096 : 1), bits)
          : b;
        state.cmp = [lhs, rhs];
      } else if (calls?.trace && matches(0x9f000000, 0x90000000)) {
        // ADRP uses the page containing this instruction.
        result = pageAddress(word, pc);
      } else if (calls?.trace && matches(0xbfc00000, 0xb9400000) && rn !== 31) {
        // LDR Wt/Xt, [Xn, #imm]. Give each dynamic read its own value.
        const width = word >>> 30 === 3 ? 64 : 32;
        const offset = ((word >>> 10) & 4095) * (width / 8);
        const address = `(bvadd ${state.regs[rn]} ${bv(offset, 64)})`;
        const index = state.readCount++;
        if (index >= 16) throw Error("read limit" + where);
        calls.trace.reads.push({
          index,
          bits: width,
          address,
          guard: state.guard,
        });
        result = width === 64
          ? "m" + index
          : `((_ zero_extend 32) ${view("m" + index, 32)})`;
      } else if (
        bounds?.cells.length && (matches(0xff800000, 0xf9000000) ||
          (matches(0xff000000, 0xa9000000) || matches(0xff800000, 0xa8800000)))
      ) {
        if (rn === 31) {
          bounds.violations.push(
            `(and ${state.guard} (distinct (bvand ${state.regs[31]} ${
              bv(15, 64)
            }) ${bv(0, 64)}))`,
          );
        }
        const pair = word >>> 24 !== 0xf9;
        const mode = (word >>> 23) & 3;
        const writeback = pair && mode !== 2;
        const load = !!(word & 0x400000);
        const rt2 = (word >>> 10) & 31;
        if (
          pair &&
          ((load && rd === rt2) ||
            (writeback && rn !== 31 && (rn === rd || rn === rt2)))
        ) throw Error("unpredictable pair overlap" + where);
        const displacement = pair
          ? ((word << 10) >> 25) * 8
          : ((word >>> 10) & 4095) * 8;
        // Freeze both addresses before a load can overwrite its base.
        const adjusted = `(bvadd ${state.regs[rn]} ${bv(displacement, 64)})`;
        const base = pair && mode === 1 ? state.regs[rn] : adjusted;
        for (const [index, reg] of (pair ? [rd, rt2] : [rd]).entries()) {
          const address = index === 0 ? base : `(bvadd ${base} ${bv(8, 64)})`;
          const value = memoryAccess(
            bounds,
            state.guard,
            state.regs,
            address,
            load ? undefined : read(reg),
            define,
          );
          if (load && reg !== 31) state.regs[reg] = define(value);
        }
        if (writeback) state.regs[rn] = define(adjusted);
        if (snapshot) snapshot.after = [...state.regs];
      } else if (matches(0x7fe00c00, 0x1a800000)) {
        result = `(ite ${condition((word >>> 12) & 15, state.cmp)} ${a} ${b})`;
      } else if (word !== 0xd503201f) {
        const assignment = armArithmetic(word);
        if (!assignment) throw Error("unsupported instruction" + where);
        writesSP = assignment.destination === 31;
        if (assignment.destination !== null) {
          result = integerTerm(assignment.value, state.regs);
        }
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
    {
      readCount: 0,
      frames: [],
      counts: new Map(),
      depth: 0,
      regs: [...regs],
      guard: "true",
    },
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
