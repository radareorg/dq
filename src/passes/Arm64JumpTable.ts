import { extractMnemonic } from "../arch/Instructions.ts";
import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";
import type { BasicBlockInfo, InstructionInfo } from "../r2/RadareInterface.ts";
import type { SwitchRecoverySource } from "./SwitchRecoveryPass.ts";

function text(op: InstructionInfo) {
  return (op.opcode || op.disasm || "").toLowerCase().replace(/#/g, "").trim();
}

function reg(op: InstructionInfo, i: number) {
  const operands = op.opex?.operands;
  if (operands?.length) {
    const o = operands[i];
    return o?.type === "reg" && typeof o.value === "string"
      ? o.value
      : undefined;
  }
  return text(op).replace(/^\S+\s+/, "").split(/\s*,\s*/)[i]?.match(/^[wx]\d+$/)
    ?.[0];
}

function immediate(op: InstructionInfo, i: number) {
  const o = op.opex?.operands?.[i];
  if (o) return o.type === "imm" && !o.shift ? Number(o.value) : Number.NaN;
  const token = text(op).replace(/^\S+\s+/, "").split(/\s*,\s*/);
  return token.length === i + 1 ? Number(token[i]) : Number.NaN;
}

// A plain LDR is also used for spills and pointer loads. Only an indexed
// memory operand is evidence for rechecking a reported doubleword table.
export function arm64TableLoad(load: InstructionInfo): boolean {
  const kind = extractMnemonic(load);
  if (kind !== "ldr") return ["ldrb", "ldrh", "ldrsw"].includes(kind);
  const mem = load.opex?.operands?.[1];
  return mem
    ? mem.type === "mem" && typeof mem.index === "string" && !!mem.index
    : /\[x\d+,\s*[wx]\d+\b/.test(text(load));
}

function indexedLoad(load: InstructionInfo) {
  const mem = load.opex?.operands?.[1];
  if (mem) {
    if (
      mem.type !== "mem" || !mem.base || typeof mem.index !== "string" ||
      !mem.index || mem.disp ||
      mem.shift && mem.shift.type?.toLowerCase() !== "lsl"
    ) return;
    return {
      base: mem.base,
      index: mem.index,
      shift: Number(mem.shift?.value ?? 0),
    };
  }
  const m = text(load).match(
    /\[(x\d+),\s*([wx]\d+)(?:,\s*(?:lsl|uxtw)\s*(\d+)?)?\]$/,
  );
  if (m) return { base: m[1], index: m[2], shift: Number(m[3] ?? 0) };
}

function bounds(
  block: BasicBlockInfo,
  blocks: BasicBlockInfo[],
  index: string,
) {
  const incoming = blocks.filter((b) =>
    b.jump === block.addr || b.fail === block.addr ||
    b.succs?.includes(block.addr)
  );
  if (incoming.length !== 1) return;
  const [pred] = incoming;
  const cmp = pred.ops.at(-2), branch = pred.ops.at(-1);
  if (
    !cmp || !branch || extractMnemonic(cmp) !== "cmp" ||
    pred.jump === pred.fail || pred.jump === undefined ||
    pred.fail === undefined ||
    branch.jump !== undefined && branch.jump !== pred.jump ||
    branch.fail !== undefined && branch.fail !== pred.fail
  ) return;
  const selector = reg(cmp, 0), limit = immediate(cmp, 1);
  // A W-register write clears the upper half before the comparison.
  // Merely comparing Wn does not constrain the high bits used by [Xm,Xn].
  const prev = pred.ops.at(-3);
  const cleared = prev && selector?.startsWith("w") &&
    index === "x" + selector.slice(1) && reg(prev, 0) === selector &&
    /^(?:and|add|sub|mov|ldr|ldrb|ldrh|ubfx|uxtb|uxth)$/.test(
      extractMnemonic(prev),
    );
  if (
    !selector ||
    (!cleared && selector !== index && selector !== index.replace(/^w/, "x")) ||
    !Number.isSafeInteger(limit) || (cmp.val !== undefined && cmp.val !== limit)
  ) return;
  const code = extractMnemonic(branch).replace(".", "");
  // hi/ls compare against the final index. hs/lo compare against the count.
  const inside = ["bls", "blo", "bcc"].includes(code);
  if (!inside && !["bhi", "bhs", "bcs"].includes(code)) return;
  if ((inside ? pred.jump : pred.fail) !== block.addr) return;
  const count = limit + Number(code === "bhi" || code === "bls");
  if (count < 2 || count > 4096) return;
  return {
    count,
    defaultAddr: inside ? pred.fail : pred.jump,
    selector,
    guard: branch.addr,
  };
}

// Prove the address chain from the checked index to the indirect branch.
// The load scale chooses an entry. The separate ADD scale converts its
// contents to a code offset.
export function arm64JumpTable(
  block: BasicBlockInfo,
  blocks: BasicBlockInfo[],
  source?: SwitchRecoverySource,
) {
  const ops = block.ops;
  const [candidate, add, branch] = ops.slice(-3);
  if (
    !candidate || extractMnemonic(branch) !== "br" ||
    extractMnemonic(add) !== "add"
  ) return;
  // The compiler may reuse the table register for the code base after
  // loading the offset. Keep its two definitions in execution order.
  const lateBase = extractMnemonic(candidate) === "adr" ? candidate : undefined;
  const loadAt = ops.length - (lateBase ? 4 : 3);
  const load = ops[loadAt];
  if (!load) return;
  // The index is the required address shift for each entry width.
  const scale = ["ldrb", "ldrh", "ldrsw", "ldr"].indexOf(extractMnemonic(load));
  if (scale < 0) return;
  const width = 1 << scale;
  // Compact entries count instructions. Word and doubleword deltas are
  // signed byte offsets, including when LDR loads the entire X register.
  const compact = width < 4;
  const mem = indexedLoad(load);
  const target = reg(branch, 0), offset = reg(load, 0), base = reg(add, 1);
  if (
    !mem || mem.shift !== scale || !target ||
    !/^x\d+$/.test(target) ||
    !offset || !base || reg(add, 0) !== target ||
    offset[0] !== (compact ? "w" : "x") ||
    reg(add, 2) !== offset.replace(/^w/, "x") || base === reg(add, 2)
  ) return;
  const arg = add.opex?.operands?.[2];
  const shift = arg
    ? (arg.shift && arg.shift.type !== "lsl"
      ? Number.NaN
      : Number(arg.shift?.value ?? 0))
    : Number(
      text(add).match(/,\s*lsl\s+(\d+)$/)?.[1] ??
        (text(add).split(",").length === 3 ? 0 : Number.NaN),
    );
  if (shift !== (compact ? 2 : 0)) return;
  const bound = bounds(block, blocks, mem.index);
  if (!bound || !source?.readHex) return;

  const values = new Map<string, number>();
  const setup: number[] = [];
  let start = 0;
  // A second unsigned check may clamp the speculative index to zero.
  // The real predecessor must already prove the entire range in bounds.
  if (loadAt >= 2 && extractMnemonic(ops[0]) === "cmp") {
    const [cmp, select] = ops;
    const index = mem.index;
    if (
      !/^x\d+$/.test(index) || reg(cmp, 0) !== index ||
      immediate(cmp, 1) !== bound.count - 1 ||
      cmp.val !== undefined && cmp.val !== bound.count - 1 ||
      extractMnemonic(select) !== "csel" || reg(select, 0) !== index ||
      reg(select, 1) !== index ||
      select.opex?.operands?.length && reg(select, 2) !== "xzr" ||
      !/,\s*xzr,\s*ls$/.test(text(select))
    ) return;
    setup.push(cmp.addr, select.addr);
    start = 2;
  }
  for (const op of ops.slice(start, loadAt)) {
    const dst = reg(op, 0), mnemonic = extractMnemonic(op);
    if (!dst || !/^[wx]\d+$/.test(dst)) return;
    const full = dst.replace(/^w/, "x");
    if (full === mem.index.replace(/^w/, "x")) return;
    // A case can jump straight to the join, using constants preloaded
    // before the table. Preserve those definitions on the in-range edge.
    const dispatch = full === mem.base || !lateBase && full === base;
    if (
      !dispatch && mnemonic === "mov" && Number.isSafeInteger(immediate(op, 1))
    ) {
      values.delete(full);
      continue;
    }
    if (dst !== full) return;
    let address: number;
    if (mnemonic === "adr" || mnemonic === "adrp") {
      address = op.ptr ?? immediate(op, 1);
    } else if (mnemonic === "add") {
      const src = reg(op, 1);
      if (!src || !values.has(src)) return;
      address = values.get(src)! + immediate(op, 2);
    } else return;
    if (!Number.isSafeInteger(address) || address < 0) return;
    values.set(dst, address);
    if (dispatch) setup.push(op.addr);
  }
  const tableAddr = values.get(mem.base);
  let tableBase = values.get(base);
  setup.push(load.addr);
  if (lateBase) {
    if (reg(lateBase, 0) !== base) return;
    const address = immediate(lateBase, 1);
    tableBase = lateBase.ptr ?? address;
    if (
      !Number.isSafeInteger(tableBase) || tableBase < 0 ||
      Number.isFinite(address) && address !== tableBase
    ) return;
    setup.push(lateBase.addr);
  }
  // An indexed load's DATA xref may describe one effective address.
  // The register definitions establish the base independently.
  if (tableAddr === undefined || tableBase === undefined) return;
  const { count, defaultAddr, selector, guard } = bound;
  if (!Number.isSafeInteger(tableAddr + width * count)) return;
  const hex = source.readHex(tableAddr, width * count).trim();
  if (hex.length !== 2 * width * count || !/^[\da-f]+$/i.test(hex)) return;
  const bytes = hex.match(/../g)!.map((pair) => parseInt(pair, 16));
  const type = integerSemantics(width * 8, !compact);
  const little = source.getByteOrder?.() !== "big";
  const cases = [];
  for (let value = 0; value < count; value++) {
    const raw = integerFromBytes(bytes, value * width, type, little);
    const delta = Number(compact ? raw * 4n : raw);
    if (!Number.isSafeInteger(delta)) return;
    const jump = tableBase + delta;
    if (!Number.isSafeInteger(jump) || jump < 0 || jump % 4) return;
    cases.push({ addr: tableAddr + value * width, value, jump });
  }
  return {
    branch,
    minVal: 0,
    maxVal: count - 1,
    defaultAddr,
    cases,
    provenance: "arm64-jump-table" as const,
    tableAddr,
    tableElemSize: width,
    tableBase,
    tableCount: count,
    checkedIndex: { selector, guard, setup: [...setup, add.addr] },
  };
}
