import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  hasFixedBaseOffset,
  type IRExpression,
  IRMemoryRef,
  type IROperand,
  IRRegister,
  memoryBitWidth,
  memoryReference,
  RegisterExpression,
} from "./IR.ts";

// Keep the IR operands as the storage description. A register names a cell,
// but a register used to form an address names a particular read of that cell.
/** Local to one analysis. The same address can be accessed at different widths. */
export interface FixedAddress {
  readonly base: string | undefined;
  readonly offset: number;
}

export class FixedAddresses {
  private bases = new Map<string | undefined, Map<number, FixedAddress>>();

  at(base: string | undefined, offset: number): FixedAddress {
    let offsets = this.bases.get(base);
    if (!offsets) this.bases.set(base, offsets = new Map());
    let address = offsets.get(offset);
    if (!address) offsets.set(offset, address = { base, offset });
    return address;
  }
}

export type Storage = IRRegister | IRMemoryRef;

export function storageOf(
  value: IRExpression | IROperand,
): Storage | undefined {
  if (value instanceof RegisterExpression) return value.register;
  return value instanceof IRRegister ? value : memoryReference(value);
}

export interface RegisterSlice {
  container: string;
  mask: bigint;
  shift: bigint;
  keep: bigint;
}

/** Storage geometry only. Writers check for a defining write first, since
 * a narrow read can share its location with a zero-extending write. */
export function registerSlice(
  arch: ArchModel,
  name: string,
  container: string,
): RegisterSlice | undefined {
  const offset = arch.registerBitOffset(name, container);
  const width = arch.registerBitWidth(name);
  if (offset === undefined || width >= arch.registerBitWidth(container)) return;
  const mask = (1n << BigInt(width)) - 1n;
  const shift = BigInt(offset);
  return { container, keep: ~(mask << shift), mask, shift };
}

function sameCell(a: IRRegister, b: IRRegister, arch?: ArchModel): boolean {
  if (!!a.temporary !== !!b.temporary) return false;
  return a.name === b.name ||
    (!a.temporary && !!arch?.sameRegister(a.name, b.name));
}

/** With a width, compare just the low bits observed by a consumer. */
export function sameRegisterRead(
  a?: IRRegister,
  b?: IRRegister,
  arch?: ArchModel,
  bits?: number,
): boolean {
  if (!a || !b) return a === b;
  const sameWidth = bits === undefined
    ? a.size === b.size
    : bits > 0 && bits <= a.size && bits <= b.size;
  return sameWidth && !!a.entry === !!b.entry &&
    a.readAt === b.readAt && a.typeInfo?.name === b.typeInfo?.name &&
    sameCell(a, b, arch);
}

/** Whether subtracting the two addresses cancels all variable terms. */
function sameTerms(a: IRMemoryRef, b: IRMemoryRef, arch?: ArchModel): boolean {
  return a.address.bits === b.address.bits &&
    a.address.unit === b.address.unit &&
    a.address.absolute === b.address.absolute &&
    a.scale === b.scale && a.indexSignedBits === b.indexSignedBits &&
    a.addressMask === b.addressMask &&
    sameRegisterRead(a.base, b.base, arch) &&
    sameRegisterRead(a.index, b.index, arch);
}

/** Structural agreement of IR addresses, including unresolved widths. */
export function sameMemoryAddress(a: IRMemoryRef, b: IRMemoryRef): boolean {
  return a.offset === b.offset && sameTerms(a, b);
}

/** Signed displacement at the machine address width. */
export function storageOffset(ref: IRMemoryRef): bigint | undefined {
  const bits = ref.address.bits;
  if (
    !Number.isSafeInteger(ref.offset) || !Number.isSafeInteger(bits) ||
    bits < 1 || bits > 128
  ) return;
  return BigInt.asIntN(bits, BigInt(ref.offset));
}

/** Only complete, sized byte ranges support forwarding and disjointness. */
export function storageBitWidth(ref: IRMemoryRef): number | undefined {
  if (ref.sizeUnit !== "bits" && ref.sizeUnit !== "bytes") return;
  const width = memoryBitWidth(ref);
  if (width && Number.isSafeInteger(width) && width > 0 && width % 8 === 0) {
    return width;
  }
}

enum Relation {
  Disjoint,
  Unknown,
  Partial,
  Exact,
}

function relation(a: Storage, b: Storage, arch?: ArchModel): Relation {
  if (a instanceof IRRegister || b instanceof IRRegister) {
    if (!(a instanceof IRRegister && b instanceof IRRegister)) {
      return Relation.Disjoint;
    }
    if (sameCell(a, b, arch)) {
      return a.size === b.size ? Relation.Exact : Relation.Partial;
    }
    if (a.temporary || b.temporary) return Relation.Disjoint;
    if (!arch) return Relation.Unknown;
    return arch.registerViews(a.name).has(b.name)
      ? Relation.Partial
      : Relation.Disjoint;
  }
  // Different pointers can refer to the same memory, including the frame.
  if (!sameTerms(a, b, arch)) return Relation.Unknown;
  const x = storageOffset(a), y = storageOffset(b);
  const aw = storageBitWidth(a), bw = storageBitWidth(b);
  if (x === undefined || y === undefined || !aw || !bw) return Relation.Unknown;
  if (x === y) return aw === bw ? Relation.Exact : Relation.Partial;
  // A mask can collapse different displacements onto the same bytes.
  if (a.addressMask !== undefined) return Relation.Unknown;
  // Test both directions on the address ring so a store crossing zero
  // also invalidates a load at the beginning of the address space.
  const bits = a.address.bits;
  return BigInt.asUintN(bits, y - x) < BigInt(aw / 8) ||
      BigInt.asUintN(bits, x - y) < BigInt(bw / 8)
    ? Relation.Partial
    : Relation.Disjoint;
}

/** A fixed displacement from a live base, never a resolved absolute address. */
export function fixedStorage(
  ref: IRMemoryRef,
): ref is IRMemoryRef & { base: IRRegister } {
  return hasFixedBaseOffset(ref) && !ref.base.temporary &&
    !ref.hardwareRegister &&
    ref.address.absolute === undefined && ref.address.unit === "bytes";
}

/** Byte offsets relative to SP immediately before a returning call. */
export interface PrivateFrame {
  sp: string;
  bits: number;
  bytes: number;
  reserved: number;
  fp?: { name: string; offset: number };
  pushesReturn: boolean;
}

export function privateSpill(
  ref: IRMemoryRef,
  frame: PrivateFrame | undefined,
  arch: ArchModel,
): boolean {
  if (
    !frame || !fixedStorage(ref) || ref.symbol ||
    ref.indexSignedBits !== undefined ||
    ref.base.size !== frame.bits || ref.address.bits !== frame.bits ||
    ref.base.entry || ref.base.readAt !== undefined ||
    storageOffset(ref) !== BigInt(ref.offset)
  ) return false;
  const base = arch.sameRegister(ref.base.name, frame.sp)
    ? 0
    : frame.fp && arch.sameRegister(ref.base.name, frame.fp.name)
    ? frame.fp.offset
    : undefined;
  const width = storageBitWidth(ref);
  if (base === undefined || !width) return false;
  const start = base + ref.offset;
  return start >= frame.reserved && start + width / 8 <= frame.bytes;
}

export function sameStorage(a: Storage, b: Storage, arch?: ArchModel): boolean {
  return relation(a, b, arch) === Relation.Exact;
}

export function storageOverlaps(
  a: Storage,
  b: Storage,
  arch?: ArchModel,
): boolean {
  const result = relation(a, b, arch);
  return result === Relation.Exact || result === Relation.Partial;
}

export function mayAlias(a: Storage, b: Storage, arch?: ArchModel): boolean {
  return relation(a, b, arch) !== Relation.Disjoint;
}
