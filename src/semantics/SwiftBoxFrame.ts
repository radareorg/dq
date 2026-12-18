import {
  IRConstant,
  type IRInstruction,
  IRMemoryRef,
  IRRegister,
} from "../ir/IR.ts";

// Only elide the contiguous save area when every pair, including FP/LR,
// is restored to the same registers from the same SP-relative slot.
function pair(i: IRInstruction, mode: number) {
  const [a, b, m] = i.operands;
  if (
    !(a instanceof IRRegister && b instanceof IRRegister &&
      m instanceof IRMemoryRef && m.base?.name === "sp") ||
    m.index ||
    !i.bytes || !/^[0-9a-f]{8}$/i.test(i.bytes) ||
    ((parseInt(i.bytes.slice(4, 6), 16) >> 7) |
        (parseInt(i.bytes.slice(6), 16) & 1) << 1) !== mode
  ) return;
  return { a: a.name, b: b.name, offset: m.offset };
}

// A caller with a separate sub/add of SP can reserve a slot below the
// register pairs. In that case neither end of the save area updates SP.
export function swiftBoxFrame(
  ops: IRInstruction[],
  allowScalarSaves = false,
  allocation = 0,
) {
  const pairs: { a: string; b: string }[] = [];
  const saved = new Set<string>();
  let size = allocation;
  const firstSlot = allocation ? 16 : 0;
  while (ops[pairs.length]?.mnemonic === "stp") {
    const i = ops[pairs.length];
    const p = pair(i, pairs.length || allocation ? 2 : 3);
    if (
      !p || i.operands.length !== 3 || p.a === p.b || saved.has(p.a) ||
      saved.has(p.b)
    ) return;
    if (!pairs.length && !allocation) size = -p.offset;
    else if (p.offset !== firstSlot + pairs.length * 16) return;
    const frame = p.a === "fp" && p.b === "lr";
    if (
      !frame && ![p.a, p.b].every((n) => /^x(?:19|2[0-8])$/.test(n)) &&
      !(allowScalarSaves &&
        [p.a, p.b].every((n) => /^d(?:[89]|1[0-5])$/.test(n)))
    ) return;
    pairs.push(p);
    saved.add(p.a);
    saved.add(p.b);
    if (frame) break;
  }
  if (!saved.has("lr") || size !== firstSlot + 16 * pairs.length) return;
  const setup = ops[pairs.length];
  const compact = size === 16 && setup?.mnemonic === "mov" &&
    setup.operands.length === 2;
  if (!compact && (setup?.mnemonic !== "add" || setup.operands.length !== 3)) {
    return;
  }
  const [fp, sp, offset] = setup.operands;
  if (
    !(fp instanceof IRRegister && fp.name === "fp" &&
      sp instanceof IRRegister && sp.name === "sp" &&
      (compact ||
        offset instanceof IRConstant && Number(offset.value) === size - 16))
  ) return;
  return {
    saved,
    start: pairs.length + 1,
    restore(i: IRInstruction) {
      if (i.mnemonic !== "ldp" || !pairs.length) return;
      const n = pairs.length - 1, expected = pairs[n];
      const postIndex = n === 0 && !allocation;
      const p = pair(i, postIndex ? 1 : 2);
      if (
        !p || p.offset !== firstSlot + n * 16 || expected.a !== p.a ||
        expected.b !== p.b
      ) return;
      const post = i.operands[3];
      if (
        !postIndex
          ? i.operands.length !== 3
          : !(post instanceof IRConstant && Number(post.value) === size)
      ) return;
      saved.delete(p.a);
      saved.delete(p.b);
      return pairs.pop();
    },
  };
}
