import type {
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IRRegister,
} from "../ir/IR.ts";
import { storageBitWidth } from "../ir/Storage.ts";

export type Snapshot = {
  regs: Definitions;
  mem: Definitions;
};

/** Address queries see the transfer after packet setup, as before.
 * Retain displaced snapshots for queries by operation identity. */
export class InstructionSnapshots extends Map<number, Snapshot> {
  readonly earlier = new Map<IRInstruction, Snapshot>();
  before(inst: IRInstruction) {
    const state = this.get(inst.addr);
    return state && snapshotStores.get(state)?.operation === inst
      ? state
      : this.earlier.get(inst);
  }
  record(inst: IRInstruction, state: Snapshot) {
    const previous = this.get(inst.addr);
    const displaced = previous && snapshotStores.get(previous)?.operation;
    if (previous && displaced) this.earlier.set(displaced, previous);
    snapshotStores.get(state)!.operation = inst;
    this.set(inst.addr, state);
  }
}

export function snapshotBefore<T>(
  states:
    | (ReadonlyMap<number, T> & {
      before?(inst: IRInstruction): T | undefined;
    })
    | undefined,
  inst: IRInstruction,
): T | undefined {
  return states?.before ? states.before(inst) : states?.get(inst.addr);
}

export type Definition = IRExpression | null;
export type Definitions = Map<string, Definition>;
export type Slot = IRMemoryRef & { base: IRRegister };
export type Memory = Map<Slot, Definition>;
export type State = { regs: Definitions; mem: Memory };
type SnapshotStore = State & {
  operation?: IRInstruction;
  exposed?: Definitions;
  refs?: Map<string, Slot>;
};
const snapshotStores = new WeakMap<Snapshot, SnapshotStore>();

/** Project the public, editable name map only for clients that request it. */
function memoryNames(store: SnapshotStore): Definitions {
  const names: Definitions = new Map();
  store.refs = new Map();
  for (const [ref, value] of store.mem) {
    const key = `${ref.base.name}:${ref.offset}`;
    // Two different widths at the same address cannot agree at a join.
    names.set(key, names.has(key) ? null : value);
    store.refs.set(key, ref);
  }
  return names;
}

/** Only explicit, complete stores can supply a typed word. Hand-built
 * snapshots predate width information and carry only base and offset. */
export function snapshotWords(
  snapshot: Snapshot,
  matches: (base: string) => boolean,
  bits: number,
): Map<number, IRExpression> {
  const words = new Map<number, IRExpression>();
  const store = snapshotStores.get(snapshot);
  if (store && !store.exposed) {
    for (const [ref, value] of store.mem) {
      if (value && storageBitWidth(ref) === bits && matches(ref.base.name)) {
        words.set(ref.offset, value);
      }
    }
    return words;
  }
  for (const [key, value] of snapshot.mem) {
    if (!value) continue;
    const ref = store?.refs?.get(key);
    if (ref && storageBitWidth(ref) !== bits) continue;
    const split = key.lastIndexOf(":");
    if (
      split <= 0 || split === key.length - 1 || !matches(key.slice(0, split))
    ) continue;
    const offset = Number(key.slice(split + 1));
    if (Number.isSafeInteger(offset)) words.set(offset, value);
  }
  return words;
}

/** Reuse the saved map until replay changes this register or memory state. */
class ReplayDefinitions extends Map<string | Slot, Definition> {
  private saved?: Map<string | Slot, Definition>;

  capture(): Map<string | Slot, Definition> {
    return this.saved ??= new Map(this);
  }

  override set(key: string | Slot, value: Definition): this {
    if (this.saved && this.get(key) !== value) this.saved = undefined;
    return super.set(key, value);
  }

  override delete(key: string | Slot): boolean {
    const changed = super.delete(key);
    if (changed) this.saved = undefined;
    return changed;
  }

  override clear(): void {
    this.saved = undefined;
    super.clear();
  }
}

/** Replay starts with the input keys and exposes only that key type for writes.
 * Keep the generic on the factory so native compilation can share one class. */
export function replayDefinitions<K extends string | Slot>(
  source: Map<K, Definition>,
) {
  return new ReplayDefinitions(source) as Map<K, Definition> & {
    capture(): Map<K, Definition>;
  };
}

export function instructionSnapshot(regs: Definitions, mem: Memory): Snapshot {
  const store: SnapshotStore = { regs, mem };
  let ownsRegs = false;
  // Keep the public maps independently mutable, allocating them only when
  // a caller inspects that snapshot's registers or memory.
  const snapshot = {
    get regs() {
      if (!ownsRegs) this.regs = new Map(store.regs);
      return store.regs;
    },
    set regs(value: Definitions) {
      store.regs = value;
      ownsRegs = true;
    },
    get mem() {
      return store.exposed ??= memoryNames(store);
    },
    set mem(value: Definitions) {
      store.exposed = value;
      store.refs = undefined;
    },
  };
  snapshotStores.set(snapshot, store);
  return snapshot;
}

/** Visit facts for bulk analysis without copying each public snapshot map. */
export function visitSnapshotValues(
  snapshots: ReadonlyMap<number, Snapshot>,
  visit: (value: IRExpression) => void,
): void {
  const seen = new Set<Definitions | Memory>();
  const visitMap = (map: Definitions | Memory) => {
    if (seen.has(map)) return;
    seen.add(map);
    for (const value of map.values()) if (value) visit(value);
  };
  const inspect = (snapshot: Snapshot) => {
    const store = snapshotStores.get(snapshot);
    visitMap(store?.regs ?? snapshot.regs);
    visitMap(store?.exposed ?? store?.mem ?? snapshot.mem);
  };
  snapshots.forEach(inspect);
  if (snapshots instanceof InstructionSnapshots) {
    snapshots.earlier.forEach(inspect);
  }
}
