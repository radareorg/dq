import type { FunctionCFG } from "../r2/RadareInterface.ts";
import { instructions } from "./Machine.ts";
import { type Effect, localEffect, registers } from "./LocalEffects.ts";

type Status = "PROVED" | "REFUTED" | "INCONCLUSIVE" | "PARTIAL";
interface Step {
  addr: number;
  opcode: string;
  kind?: Effect["kind"];
  status: Status;
  reason?: string;
  boundary?: string;
  directExit?: number;
}
function status(items: { status: Status }[]): Status {
  if (items.some((i) => i.status === "REFUTED")) return "REFUTED";
  if (items.length && items.every((i) => i.status === "PROVED")) {
    return "PROVED";
  }
  return items.some((i) => i.status === "PROVED" || i.status === "PARTIAL")
    ? "PARTIAL"
    : "INCONCLUSIVE";
}

const header = [
  "(set-logic QF_BV)",
  ...registers.map((r) => `(declare-const ${r} (_ BitVec 64))`),
].join("\n");

// All steps quantify over arbitrary incoming state. Sharing inputs in a
// disjunction of mismatches preserves validity of every individual equality.
function check(batch: [Step, string][], solve: (query: string) => string) {
  if (!batch.length) return;
  const claims = batch.map(([, eq]) => eq);
  const all = claims.reduce((a, b) => "(and " + a + " " + b + ")");
  let result;
  try {
    result =
      JSON.parse(solve(header + "\n(assert (not " + all + "))\n(check-sat)"))
        .status;
    if (result !== "sat" && result !== "unsat") {
      throw Error("solver returned unknown");
    }
  } catch (e) {
    for (const [step] of batch) step.reason = String(e);
    return;
  }
  if (result === "unsat") {
    for (const [step] of batch) step.status = "PROVED";
  } else if (batch.length === 1) {
    batch[0][0].status = "REFUTED";
    batch[0][0].reason = "byte and ESIL effects differ";
  } else {
    const mid = batch.length >> 1;
    check(batch.slice(0, mid), solve);
    check(batch.slice(mid), solve);
  }
}

// Compute the greatest set of proved blocks closed under all direct
// successors up to RET or an explicit direct exit. Backward propagation
// keeps a fully checked cycle without needing a bound on loop iterations.
function closedRegion(
  blocks: {
    addr: number;
    status: Status;
    steps: Step[];
    successors: number[];
  }[],
) {
  const closed = new Set(blocks.map((b) => b.addr));
  const predecessors = new Map<number, number[]>();
  const excluded: number[] = [];
  for (const block of blocks) {
    if (
      block.status !== "PROVED" || block.steps.some((s) => s.boundary) ||
      block.successors.some((addr) => !closed.has(addr))
    ) excluded.push(block.addr);
    for (const addr of block.successors) {
      const parents = predecessors.get(addr) ?? [];
      parents.push(block.addr);
      predecessors.set(addr, parents);
    }
  }
  while (excluded.length) {
    const addr = excluded.pop()!;
    if (closed.delete(addr)) {
      for (const parent of predecessors.get(addr) ?? []) {
        excluded.push(parent);
      }
    }
  }
  return closed;
}

export function regions(
  fn: FunctionCFG & { addr: number; name: string },
  solve: (query: string) => string,
  seek?: number,
) {
  const selected = fn.blocks.filter((b) =>
    seek === undefined ||
    b.ops.some((op) => seek >= op.addr && seek < op.addr + 4)
  );
  if (!selected.length || seek !== undefined && selected.length !== 1) {
    throw Error("no unique analyzed block at seek");
  }
  const code = instructions({ blocks: selected });
  // An interior seek limits checking to one block, never the membership
  // test used to distinguish outgoing jumps from internal CFG gaps.
  const inside = new Set(fn.blocks.flatMap((b) => b.ops.map((op) => op.addr)));
  const batch: [Step, string][] = [];
  const pending = selected.map((b) => {
    if (
      !b.ops.length || b.size !== 4 * b.ops.length ||
      b.ops.some((op, i) => op.addr !== b.addr + i * 4)
    ) throw Error("incomplete block at " + b.addr);
    const steps = b.ops.map((op, i) => {
      const step: Step = {
        addr: op.addr,
        opcode: op.opcode ?? "?",
        status: "INCONCLUSIVE",
      };
      try {
        const effect = localEffect(code.get(op.addr)!, op.addr, op.esil ?? "");
        step.kind = effect.kind;
        const last = i === b.ops.length - 1;
        if (effect.kind === "call") {
          if (
            op.jump !== effect.jump || op.fail !== op.addr + 4 ||
            (last &&
              (b.fail !== undefined ||
                (b.jump !== undefined && b.jump !== op.addr + 4)))
          ) {
            throw Error("inconsistent call target or continuation");
          }
          step.boundary = last && b.jump === undefined
            ? "call without CFG continuation"
            : "callee effects unchecked";
        } else if (effect.kind === "indirect") {
          if (!last || b.jump !== undefined || b.fail !== undefined) {
            throw Error("unverified indirect CFG edge");
          }
          step.boundary = "indirect destination set unchecked";
        } else if (
          effect.kind === "branch" && last && effect.fail === undefined &&
          b.jump === undefined && b.fail === undefined &&
          effect.jump !== undefined &&
          Number.isSafeInteger(effect.jump) && effect.jump >= 0 &&
          op.jump === effect.jump &&
          op.fail === undefined && !inside.has(effect.jump)
        ) {
          // Some agfj blocks omit an outgoing B edge. The byte target
          // and instruction metadata must agree before checking ESIL.
          step.directExit = effect.jump;
        } else if (effect.kind === "branch" || effect.kind === "return") {
          if (!last || effect.jump !== b.jump || effect.fail !== b.fail) {
            throw Error("inconsistent CFG transfer");
          }
        } else if (last && (b.fail !== undefined || b.jump !== op.addr + 4)) {
          throw Error("unconfirmed CFG fallthrough");
        }
        batch.push([step, effect.equal]);
      } catch (e) {
        step.reason = e instanceof Error ? e.message : String(e);
      }
      return step;
    });
    return {
      addr: b.addr,
      steps,
      successors: [b.jump, b.fail].filter((v): v is number => v !== undefined),
    };
  });
  for (let i = 0; i < batch.length; i += 48) {
    check(batch.slice(i, i + 48), solve);
  }
  const checked = pending.map((b) => ({ ...b, status: status(b.steps) }));
  const closed = closedRegion(checked);
  const blocks = checked.map((b) => ({ ...b, closed: closed.has(b.addr) }));
  const steps = blocks.flatMap((b) => b.steps);
  const count = (items: { status: Status }[]) =>
    items.filter((s) => s.status === "PROVED").length;
  const edges = steps.filter((s) =>
    s.kind === "branch" || s.kind === "indirect" || s.kind === "call" ||
    s.kind === "return"
  );
  return {
    scope: "AArch64 local byte/ESIL effects",
    name: fn.name,
    addr: fn.addr,
    status: status(steps),
    proved: count(steps),
    total: steps.length,
    completeBlocks: count(blocks),
    closedBlocks: closed.size,
    entryClosed: seek === undefined ? closed.has(fn.addr) : undefined,
    transfers: count(edges),
    directExits: count(edges.filter((s) => s.directExit !== undefined)),
    blocks,
  };
}
