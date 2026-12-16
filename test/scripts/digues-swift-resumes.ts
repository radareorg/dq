// Corpus experiment only. The caller verifies both Digues release hashes.
// In these thin Mach-O files, file offsets equal virtual addresses minus base.
// Use the stripped code to predict resume targets before consulting nm.
const base = 0x100000000;
const text = 0x4000;
const end = 0x154f24c;
const taskSwitch = 0x1556950;
// swift_asyncLet_{finish,get,get_throwing} and swift_task_future_wait_throwing
const waits = new Set([0x1556398, 0x15563a4, 0x15563b0, 0x15568fc]);
type Kind = "TQ" | "TY";
type Site = { at: number; target: number; kind: Kind };

function inText(offset: number) {
  return offset >= text && offset < end && offset % 4 === 0;
}

// High ten bits distinguish the epilogue instructions used by this build.
const fpLoads = new Set([0x6d400000, 0x6cc00000, 0xfc400000, 0xfd400000]);
// mov, movz, add, and, ldr
const scalar = new Set([
  0xaa000000,
  0xd2800000,
  0x52800000,
  0x91000000,
  0x91400000,
  0x8b000000,
  0x92400000,
  0xf8400000,
  0xf9400000,
]);

// Follow short, unconditional epilogues. Stop on unknown instructions or
// a write to the candidate register. The bound also breaks branch cycles.
function runtimeTail(view: DataView, at: number, reg: number): boolean {
  for (let i = 0; i < 16 && inText(at); i++) {
    const op = view.getUint32(at, true);
    if (op >>> 26 === 0b000101) { // b imm26
      at += (op << 6) >> 4;
      if (reg === 0 ? at === taskSwitch : waits.has(at)) return true;
      continue;
    }
    const kind = (op & 0xffc00000) >>> 0;
    const pair = kind === 0xa9400000; // ldp X registers
    if (!fpLoads.has(kind)) {
      if (!pair && !scalar.has(kind)) return false;
      if ((op & 31) === reg || (pair && ((op >>> 10) & 31) === reg)) {
        return false;
      }
    }
    // Only allow SP as the base of a potential writeback load.
    if (
      [0xf8400000, 0xfc400000, 0x6cc00000].includes(kind) &&
      ((op >>> 5) & 31) !== 31
    ) return false;
    at += 4;
  }
  return false;
}

// A child context starts with its parent and a resume address. A checked
// continuation can also place this pair inside the current frame. When
// either register is an alias, require an async frame marker at the target.
function contextStore(view: DataView, at: number, reg: number, target: number) {
  let op = view.getUint32(at, true);
  if (op >>> 26 === 0b000101) { // common store after a branch
    at += (op << 6) >> 4;
    if (!inText(at)) return false;
    op = view.getUint32(at, true);
  }
  // orr x29, x29, 1 << 60
  const marked = view.getUint32(target, true) === 0xb24403bd;
  const kind = (op & 0xffc00000) >>> 0;
  const stack = ((op >>> 5) & 31) === 31;
  // A saved context may be reloaded just before the pair store.
  if (
    (kind === 0xf9000000 && (op & 31) === 0) ||
    (stack && (kind === 0xf9400000 || kind === 0xa9400000))
  ) {
    if (
      (op & 31) === reg || (kind === 0xa9400000 && ((op >>> 10) & 31) === reg)
    ) return false;
    at += 4;
    if (!inText(at)) return false;
    op = view.getUint32(at, true);
  }
  const frame = (op >>> 5) & 31;
  if ((op & 0xffc00000) >>> 0 === 0xf9000000 && (op & 31) === reg) {
    // Split stores. Look for str x22 at the preceding slot.
    const slot = (op >>> 10) & 4095;
    if (!marked || !slot || (frame !== 0 && frame !== 22)) return false;
    const parent = 0xf9000000 + ((slot - 1) << 10) + (frame << 5) + 22;
    for (let i = 1; i <= 8 && at - 4 * i >= text; i++) {
      if (view.getUint32(at - 4 * i, true) === parent) return true;
    }
    return false;
  }
  if ((op & 0xffc00000) >>> 0 !== 0xa9000000 || ((op >>> 10) & 31) !== reg) {
    return false;
  }
  const offset = (op >>> 15) & 127;
  const parent = op & 31;
  if (parent === 22 && frame === 0 && offset === 0) return true;
  if (frame === parent && offset > 0 && offset < 64) {
    return frame === 22 || marked;
  }
  return offset === 0 && frame !== 31 && marked;
}

function predict(view: DataView): Site[] {
  const sites: Site[] = [];
  for (let at = text; at + 8 < end; at += 4) {
    const page = view.getUint32(at, true);
    if ((page & 0x9f000000) >>> 0 !== 0x90000000) continue; // adrp
    const add = view.getUint32(at + 4, true);
    if (
      (add & 0xffc00000) >>> 0 !== 0x91000000 ||
      ((add >>> 5) & 31) !== (page & 31)
    ) continue;
    const pages = ((page >>> 3) & 0x1ffffc) | ((page >>> 29) & 3);
    const target = (at & ~4095) + ((pages << 11) >> 11) * 4096 +
      ((add >>> 10) & 4095);
    if (!inText(target)) continue;
    const reg = add & 31;
    if (reg === 31 || (page & 31) === 31) continue;
    if ((reg === 0 || reg === 2) && runtimeTail(view, at + 8, reg)) {
      sites.push({ at, target, kind: "TY" });
    } else if (contextStore(view, at + 8, reg, target)) {
      sites.push({ at, target, kind: "TQ" });
    }
  }
  return sites;
}

export async function checkDiguesResumes(
  symbolized: string,
  stripped: string,
  groups: ReadonlyArray<readonly [string, readonly number[]]>,
) {
  const bytes = await Deno.readFile(stripped);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sites = predict(view);
  const nm = await new Deno.Command("nm", {
    args: ["-n", await Deno.realPath(symbolized)],
  }).output();
  if (!nm.success) throw Error(new TextDecoder().decode(nm.stderr));
  const names = new TextDecoder().decode(nm.stdout);
  const truth = new Map<number, string>();
  const entries = new Set<string>();
  const starts: number[] = [];
  for (const [, addr, name] of names.matchAll(/^([\da-f]+) [tT] (\S+)$/gm)) {
    const offset = parseInt(addr, 16) - base;
    starts.push(offset);
    if (!name.startsWith("_$s")) continue;
    const resume = name.match(/(T[QY])\d*_(?:Tm)?$/);
    if (resume) {
      if (truth.has(offset) && truth.get(offset) !== resume[1]) {
        throw Error("Conflicting resume kinds at " + addr);
      }
      truth.set(offset, resume[1]);
    } else {
      entries.add(offset + " " + name);
    }
  }
  // Use nm only for scoring. A reference from an unrelated caller cannot
  // validate a sample. Both symbols and predictions are ordered by address.
  const owner = new Map<number, string>();
  for (const [name, addresses] of groups) {
    for (const addr of addresses) owner.set(addr - base, name);
  }
  const found = new Set<number>();
  let index = 0;
  for (const { at, target, kind } of sites) {
    if (truth.get(target) !== kind) {
      throw Error(
        `Unexpected ${kind} at 0x${(base + at).toString(16)} -> 0x${
          (base + target).toString(16)
        }`,
      );
    }
    while (starts[index + 1] <= at) index++;
    const caller = owner.get(starts[index]);
    if (caller && caller === owner.get(target)) found.add(target);
  }
  for (const kind of ["TQ", "TY"]) {
    const refs = sites.filter((s) => s.kind === kind);
    const matched = new Set(refs.map((s) => s.target)).size;
    const expected = [...truth.values()].filter((k) => k === kind).length;
    console.log(
      `${kind}  ${refs.length} references, ${matched}/${expected} distinct targets`,
    );
  }
  // Match by (address, linkage name). Multiple local entries can share a name.
  const descriptors = new Map<number, number>();
  for (
    const [, addr, name] of names.matchAll(/^([\da-f]+) [sS] (_\$s\S+)Tu$/gm)
  ) {
    const offset = parseInt(addr, 16) - base;
    const code = offset + view.getInt32(offset, true);
    const size = view.getUint32(offset + 4, true);
    if (!entries.has(code + " " + name) || size === 0 || size % 16) {
      throw Error("Unexpected async descriptor at " + addr);
    }
    descriptors.set(offset, code);
  }
  if (truth.size !== 3806 || descriptors.size !== 1890) {
    throw Error("Incomplete Digues symbol list");
  }
  const roots = new Set(descriptors.values());
  let checked = 0;
  for (const [name, [entry, ...parts]] of groups) {
    if (!roots.has(entry - base) || parts.some((p) => !found.has(p - base))) {
      throw Error("Incomplete async sample for " + name);
    }
    checked += parts.length;
  }
  console.log(
    `${descriptors.size} async descriptors for ${roots.size} distinct entries`,
  );
  console.log(
    `Sample verified for ${groups.length} entries and ${checked} resumes`,
  );
}
