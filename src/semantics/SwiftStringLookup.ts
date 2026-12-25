import {
  type Code,
  findCase,
  stringFrame,
  type StringImage,
  stringImport,
  type StringResults,
  stringReturn,
} from "./SwiftStringCode.ts";
import { swiftStringTable } from "./SwiftStringTable.ts";

function address(ops: Code, i: number, dst: string) {
  const page = ops[i]?.opcode?.match(/^adrp (x\d+), (0x[\da-f]+|\d+)$/);
  const add = ops[i + 1]?.opcode?.match(
    /^add (x\d+), (x\d+), (0x[\da-f]+|\d+)$/,
  );
  if (
    !page || !add || page[1] !== dst || add[1] !== dst || add[2] !== dst ||
    Number(page[2]) % 4096 || Number(add[3]) >= 4096
  ) return;
  const n = Number(page[2]) + Number(add[3]);
  if (Number.isSafeInteger(n) && !(n % 8)) return n;
}

function constant(line?: string) {
  const m = line?.match(/^mov ([xw])0, (-?)(0x[\da-f]+|\d+)$/);
  if (!m) return;
  const n = BigInt(m[3]) * (m[2] ? -1n : 1n);
  return m[1] === "w" ? BigInt.asUintN(32, n) : BigInt.asIntN(64, n);
}

// Keep the proof of the call operands independent of its consumer.
export function swiftStringIndex(
  ops: Code,
  image: StringImage,
  initializer: boolean,
) {
  if (!stringFrame(ops)) return;
  const at = (i: number) => ops[i]?.opcode;
  const hi = at(3) === "mov x19, x1" ? "x19" : "x20";
  const lo = hi === "x19" ? "x20" : "x19";
  if (at(3) !== "mov " + hi + ", x1") return;
  let i = 4;
  if (initializer) {
    if (at(i++) !== "mov x1, x0") return;
  } else {
    if (
      at(i++) !== "mov " + lo + ", x0" || at(i++) !== "mov x0, x1" ||
      stringImport(image, ops[i++]) !== "swift_bridgeObjectRetain"
    ) return;
  }
  const table = address(ops, i, "x0");
  if (table === undefined) return;
  i += 2;
  if (!initializer && at(i++) !== "mov x1, " + lo) return;
  if (
    at(i++) !== "mov x2, " + hi || stringImport(image, ops[i++]) !== findCase ||
    at(i++) !== "mov " + lo + ", x0" || at(i++) !== "mov x0, " + hi ||
    stringImport(image, ops[i++]) !== "swift_bridgeObjectRelease"
  ) return;
  return { table, lo, call: ops[i - 4], i };
}

// The runtime compares StaticString values and returns a zero-based index
// or -1. Only an unsigned range check can exclude that miss from the table.
export function swiftStringLookup(
  ops: Code,
  image: StringImage,
  initializer: boolean,
  tags?: string[],
): StringResults | undefined {
  const index = swiftStringIndex(ops, image, initializer);
  if (!index) return;
  const { table, lo, i } = index;
  const at = (i: number) => ops[i]?.opcode;

  if (tags) {
    // Only the spare tag immediately after the final case is nil.
    // An in-range fallback constructs that case even on a failed lookup.
    // MOV does not change flags and can be scheduled on either side of CMP.
    const cmpFirst = at(i)?.startsWith("cmp ");
    const fallback = at(cmpFirst ? i + 1 : i)?.match(
      /^mov w8, (0x[\da-f]+|\d+)$/,
    );
    const cmp = at(cmpFirst ? i : i + 1)?.match(
      /^cmp (x\d+), (0x[\da-f]+|\d+)$/,
    );
    if (
      !fallback || Number(fallback[1]) > tags.length || !cmp || cmp[1] !== lo ||
      Number(cmp[2]) !== tags.length ||
      at(i + 2) !== "csel x0, " + lo + ", x8, lo" ||
      i + 6 !== ops.length || !stringReturn(ops, i + 3)
    ) return;
    const keys = swiftStringTable(image, table, tags.length);
    if (keys) {
      return { keys, values: tags, miss: tags[Number(fallback[1])] ?? null };
    }
    return;
  }
  const cmp = at(i)?.match(/^cmp (x\d+), (0x[\da-f]+|\d+)$/);
  const miss = constant(at(i + 6));
  const results = address(ops, i + 2, "x8");
  if (
    !cmp || cmp[1] !== lo || ops[i + 1]?.mnemonic !== "b.hi" ||
    ops[i + 1].jump !== ops[i + 6]?.addr ||
    ops[i + 1].fail !== ops[i + 2]?.addr ||
    results === undefined || at(i + 4) !== "ldr x0, [x8, " + lo + ", lsl 3]" ||
    ops[i + 5]?.mnemonic !== "b" || ops[i + 5].jump !== ops[i + 7]?.addr ||
    miss === undefined || i + 10 !== ops.length || !stringReturn(ops, i + 7)
  ) return;
  const count = Number(cmp[2]) + 1;
  const keys = swiftStringTable(image, table, count);
  if (!keys) return;
  const bytes = image.readReadOnlyBytes?.(results, 8 * count);
  if (bytes?.length !== 8 * count) return;
  const data = new DataView(Uint8Array.from(bytes).buffer);
  return {
    keys,
    values: keys.map((_, j) => data.getBigInt64(j * 8, true)),
    miss,
  };
}
