import type { ArchModel } from "../arch/ArchUtils.ts";
import type { IRInstruction } from "../ir/IR.ts";
import type {
  IRPackedOperation,
  PackedBinary,
  PackedInput,
} from "../ir/Packed.ts";
import type { DecodedOperand as Operand } from "../r2/RadareInterface.ts";

export function decodePacked(
  inst: IRInstruction,
  arch: ArchModel,
  mnemonicRaw: string,
) {
  const ops = inst.opex?.operands;
  if (
    !inst.mnemonic || inst.disasm?.includes("!") || !Array.isArray(ops) ||
    ops.length < 2 || ops.length > 4 ||
    !ops.some((o) =>
      o?.type === "reg" && /^(?:xmm|[vqsd])\d+$/.test(String(o.value))
    ) ||
    !ops.every((o) => o && typeof o === "object")
  ) return;
  if (arch.arm.aarch64) return armPacked(inst.mnemonic, ops);
  if (arch.isRegister("rax")) {
    return x86Packed(inst.mnemonic, ops, inst.endAddr);
  }
  if (arch.isRegister("ctr") && arch.isRegister("xer")) {
    // A dotted compare also writes CR6. Normalization removes that suffix.
    if (mnemonicRaw.includes(".") || /^\s*\S+\./.test(inst.disasm ?? "")) {
      return;
    }
    return altivecPacked(inst.mnemonic, ops, arch);
  }
}

function reg(o?: Operand) {
  return o?.type === "reg" && typeof o.value === "string" ? o.value : undefined;
}

function immediate(o?: Operand) {
  return o?.type === "imm" && Number.isSafeInteger(o.value)
    ? Number(o.value)
    : undefined;
}

const zero: PackedInput = { kind: "zero" };
const register = (name: string): PackedInput => ({ kind: "register", name });
const four = [0, 1, 2, 3];

function binary(
  dst: string,
  operation: PackedBinary,
  left: PackedInput,
  right: PackedInput,
  words: 2 | 4 = 4,
): IRPackedOperation {
  if (
    operation === "xor" && left.kind === "register" &&
    right.kind === "register" && left.name === right.name
  ) return { kind: "copy", dst, source: zero };
  return { kind: "binary", dst, operation, left, right, words };
}

const altivecOps = new Map<string, PackedBinary>([
  ["vadduwm", "add"],
  ["vsubuwm", "subtract"],
  ["vand", "and"],
  ["vandc", "andNot"],
  ["vor", "or"],
  ["vxor", "xor"],
  ["vcmpequw", "equal"],
  ["vcmpgtsw", "greaterSigned"],
  ["vcmpgtuw", "greaterUnsigned"],
]);

// These operations are independent per word in either byte order.
function altivecPacked(
  m: string,
  ops: Operand[],
  arch: ArchModel,
): IRPackedOperation | undefined {
  const names: string[] = [];
  for (const o of ops) {
    const name = reg(o);
    if (
      !name || !/^v(?:[12]?\d|3[01])$/.test(name) ||
      !arch.isRegister(name) || arch.registerBitWidth(name) !== 128 ||
      o.shift || o.writeback || o.vas || o.vector_index !== undefined
    ) return;
    names.push(name);
  }
  const [dst, a, b] = names;
  if (m === "vmr" && names.length === 2) {
    return { kind: "copy", dst, source: register(a) };
  }
  const op = altivecOps.get(m);
  if (op && names.length === 3) {
    return binary(dst, op, register(a), register(b));
  }
}

const x86Ops = new Map<string, PackedBinary>([
  ["paddd", "add"],
  ["psubd", "subtract"],
  ["pxor", "xor"],
  ["xorps", "xor"],
  ["por", "or"],
  ["orps", "or"],
  ["pand", "and"],
  ["andps", "and"],
  ["pandn", "andNot"],
  ["pcmpeqd", "equal"],
  ["pcmpgtd", "greaterSigned"],
]);

// Destructive SSE operands become explicit inputs. In particular PANDN
// complements the old destination, whereas the IR complements the right.
export function x86Packed(
  m: string,
  ops: Operand[],
  end: number,
): IRPackedOperation | undefined {
  const [d, s, t] = ops;
  const dst = reg(d), src = reg(s);
  if (!dst || !s || ops.length > 3) return;
  const xmm = (r?: string) => /^xmm\d+$/.test(r ?? "");
  if (m === "movd" && !t) {
    if (xmm(dst) && src && !xmm(src) && s.size === 4) {
      return {
        kind: "insert",
        dst,
        source: src,
        word: 0,
        bits: 32,
        preserve: false,
      };
    }
    if (xmm(src) && !xmm(dst) && d.size === 4) {
      return { kind: "extract", dst, source: register(src!), bits: 32 };
    }
    return;
  }
  if (!xmm(dst)) return;
  const left = register(dst);
  const right = src && xmm(src)
    ? register(src)
    : s.type === "mem" && s.size === 16 && s.base === "rip" && !s.index &&
        !s.segment && Number.isSafeInteger(s.disp ?? 0)
    ? { kind: "load" as const, offset: end + (s.disp ?? 0) }
    : undefined;
  if (!right) return;
  if (t) {
    const n = immediate(t);
    if (n === undefined || n < 0 || n > 255) return;
    const order = four.map((j) => (n >> (j * 2)) & 3);
    if (m === "pshufd") {
      return {
        kind: "permute",
        dst,
        sources: [right],
        elementBits: 32,
        indices: order,
      };
    }
    if (m === "pshuflw") {
      return {
        kind: "permute",
        dst,
        sources: [right],
        elementBits: 16,
        indices: [...order, 4, 5, 6, 7],
      };
    }
    if (m === "shufps") {
      return {
        kind: "permute",
        dst,
        sources: [left, right],
        elementBits: 32,
        indices: order.map((k, j) => k + (j < 2 ? 0 : 4)),
      };
    }
    return;
  }
  if (m === "movdqa" || m === "movaps") {
    return { kind: "copy", dst, source: right };
  }
  if (m === "psrad") {
    return { kind: "shiftRightSigned", dst, value: left, countLow64: right };
  }
  if (m === "punpcklqdq" || m === "punpckhqdq") {
    const k = m === "punpcklqdq" ? 0 : 2;
    return {
      kind: "permute",
      dst,
      sources: [left, right],
      elementBits: 32,
      indices: [k, k + 1, k + 4, k + 5],
    };
  }
  const op = x86Ops.get(m);
  if (op) {
    return op === "andNot"
      ? binary(dst, op, right, left)
      : binary(dst, op, left, right);
  }
}

const armOps = new Map<string, PackedBinary>([
  ["add", "add"],
  ["sub", "subtract"],
  ["eor", "xor"],
  ["orr", "or"],
  ["and", "and"],
  ["bic", "andNot"],
  ["cmeq", "equal"],
  ["cmhi", "greaterUnsigned"],
  ["cmgt", "greaterSigned"],
]);

// Scalar S/D and full-width Q reads address the same vector bank.
export function armPacked(
  m: string,
  ops: Operand[],
): IRPackedOperation | undefined {
  const [d, s, t, u] = ops;
  const out = reg(d), src = reg(s), rhs = reg(t);
  if (!out || !s || ops.length > 4 || ops.some((o) => o.shift || o.writeback)) {
    return;
  }
  const dst = out.replace(/^[qsd]/, "v");
  if (
    m === "ldr" && /^q\d+$/.test(out) && !t && s.type === "mem" && s.base &&
    !s.index && s.base !== "sp" && Number.isSafeInteger(s.disp ?? 0)
  ) {
    return {
      kind: "copy",
      dst,
      source: { kind: "load", base: s.base, offset: s.disp ?? 0 },
    };
  }
  if (
    m === "fmov" && !t && src &&
    (/^w\d+$/.test(out) && /^s\d+$/.test(src) ||
      /^x\d+$/.test(out) && /^d\d+$/.test(src))
  ) {
    return {
      kind: "extract",
      dst,
      source: register("v" + src.slice(1)),
      bits: out.startsWith("w") ? 32 : 64,
    };
  }
  if (!/^v\d+$/.test(dst)) return;
  if (
    m === "mov" && !t && d.vas === "1d" && src && /^x\d+$/.test(src) &&
    (d.vector_index === 0 || d.vector_index === 1)
  ) {
    return {
      kind: "insert",
      dst,
      source: src,
      word: 2 * d.vector_index,
      bits: 64,
      preserve: true,
    };
  }
  if (
    m === "mov" && !t && out.startsWith("d") && src && /^v\d+$/.test(src) &&
    (s.vector_index === 0 || s.vector_index === 1)
  ) {
    const j = s.vector_index * 2;
    return {
      kind: "permute",
      dst,
      sources: [register(src), zero],
      elementBits: 32,
      indices: [j, j + 1, 4, 5],
    };
  }
  if (ops.some((o) => o.vector_index !== undefined)) return;
  if (
    m === "movi" && !t && immediate(s) !== undefined &&
    (d.vas === "4s" || d.vas === "2d" && s.value === 0)
  ) return { kind: "broadcast", dst, value: immediate(s)! };
  if (!src) return;
  if (m === "dup" && !t && d.vas === "4s" && /^w(?:\d+|zr)$/.test(src)) {
    return { kind: "broadcast", dst, value: src };
  }
  if (!/^v\d+$/.test(src)) return;
  const left = register(src);
  if (m === "addv" && !t && out.startsWith("s") && s.vas === "4s") {
    return { kind: "reduceAdd", dst, source: left };
  }
  if (d.vas !== s.vas) return;
  if (m === "mov" && !t && d.vas === "16b") {
    return { kind: "copy", dst, source: left };
  }
  if (!t) return;
  const right = rhs && /^v\d+$/.test(rhs) && t.vas === d.vas
    ? register(rhs)
    : m === "cmeq" && immediate(t) === 0
    ? zero
    : undefined;
  if (!right) return;
  if (u) {
    const offset = immediate(u);
    if (
      m === "ext" && d.vas === "16b" && offset !== undefined && offset >= 0 &&
      offset < 16 && offset % 4 === 0
    ) {
      return {
        kind: "permute",
        dst,
        sources: [left, right],
        elementBits: 32,
        indices: four.map((j) => j + offset / 4),
      };
    }
    return;
  }
  if (m === "bit" && d.vas === "16b") {
    return {
      kind: "select",
      dst,
      mask: right,
      whenSet: left,
      whenClear: register(dst),
    };
  }
  if ((m === "ushl" || m === "sshl") && d.vas === "4s") {
    return {
      kind: "shiftBySignedBytes",
      dst,
      value: left,
      counts: right,
      arithmetic: m === "sshl",
    };
  }
  const op = armOps.get(m);
  if (!op) return;
  const bits = ["eor", "and", "orr", "bic"].includes(m);
  if (bits ? d.vas !== "16b" && d.vas !== "8b" : d.vas !== "4s") return;
  return binary(dst, op, left, right, d.vas === "8b" ? 2 : 4);
}
