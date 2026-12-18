import {
  IRConstant,
  type IRInstruction,
  IRMemoryRef,
  IRRegister,
} from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

// For an empty case the otherwise unused payload is the ordinal within
// the group. Swift compares all words for equality, often as XOR/OR + CBZ.
export class EmptyDiscriminator {
  private words = new Map<string, number>();
  used = false;

  constructor(readonly index: number, readonly count: number, width: number) {
    for (let i = 0; i < width; i++) {
      this.words.set("x" + i, i === 0 ? index : 0);
    }
  }

  get(name: string) {
    return this.words.get(name.replace(/^w/, "x"));
  }

  overwrite(name: string) {
    this.words.delete(name);
  }

  combine(i: IRInstruction, dst: string): boolean {
    const [, left, right] = i.operands;
    if (
      i.operands.length !== 3 || !(left instanceof IRRegister) || i.setsFlags
    ) return false;
    const a = this.get(left.name);
    const b = right instanceof IRConstant
      ? Number(right.value)
      : right instanceof IRRegister
      ? this.get(right.name)
      : undefined;
    if (
      a === undefined || b === undefined || !Number.isSafeInteger(b) || b < 0 ||
      b >= this.count
    ) return false;
    this.words.set(dst, i.mnemonic === "eor" ? a ^ b : a | b);
    return true;
  }

  // Verify the exact data address and width before indexing a constant
  // result table. Reading a truncated or writable table proves no value.
  lookup(
    ops: IRInstruction[],
    host: Pick<Radare2Interface, "readReadOnlyBytes">,
    tables: Map<number, DataView>,
  ) {
    if (ops.length !== 3 || this.get("x0") !== this.index) return;
    const [page, add, load] = ops;
    const [base, addr] = page.operands;
    const [dst, src, offset] = add.operands;
    const [result, mem] = load.operands;
    if (
      page.mnemonic !== "adrp" || add.mnemonic !== "add" ||
      load.mnemonic !== "ldr" ||
      !(base instanceof IRRegister) || !/^x[1-9]\d*$/.test(base.name) ||
      !(addr instanceof IRConstant) || !(offset instanceof IRConstant) ||
      !(dst instanceof IRRegister && src instanceof IRRegister) ||
      dst.name !== base.name || src.name !== base.name ||
      !(result instanceof IRRegister) || result.name !== "x0" ||
      !(mem instanceof IRMemoryRef) || mem.base?.name !== base.name ||
      mem.index?.name !== "x0" || mem.scale !== 8 || mem.offset ||
      mem.hardwareRegister ||
      load.operands.length !== 2 || page.operands.length !== 2 ||
      add.operands.length !== 3
    ) return;
    const start = Number(addr.value), delta = Number(offset.value);
    const at = start + delta;
    if (
      !Number.isSafeInteger(at) || start < 0 || start % 4096 || delta < 0 ||
      delta >= 4096 || at % 8
    ) return;
    let view = tables.get(at);
    if (!view) {
      const bytes = host.readReadOnlyBytes?.(at, this.count * 8);
      if (bytes?.length !== this.count * 8) return;
      view = new DataView(Uint8Array.from(bytes).buffer);
      tables.set(at, view);
    }
    return view.getBigInt64(this.index * 8, true);
  }
}
