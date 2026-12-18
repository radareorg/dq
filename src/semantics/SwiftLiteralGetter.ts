import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { decodeSwiftSmallString } from "./SwiftABI.ts";

/** Reassemble a pair of ARM64 String words, including immortal literals. */
export function swiftStringLiteralValue(
  lo: bigint,
  hi: bigint,
  r2: Pick<Radare2Interface, "readReadOnlyBytes">,
) {
  const small = decodeSwiftSmallString(lo, hi);
  if (small !== undefined) return small;
  // The object address precedes its bytes by two heap-header words
  // and two String storage words.
  lo = BigInt.asUintN(64, lo);
  hi = BigInt.asUintN(64, hi);
  const flags = lo >> 48n;
  if ((flags !== 0xd000n && flags !== 0x1000n) || (hi >> 63n) !== 1n) return;
  const length = Number(BigInt.asUintN(48, lo));
  const address = Number(BigInt.asUintN(63, hi)) + 32;
  if (length >= 16) {
    return swiftUTF8Literal(r2, address, length, flags === 0xd000n);
  }
}

export function swiftASCIILiteral(
  r2: Radare2Interface,
  address: number,
  length: number,
) {
  return swiftUTF8Literal(r2, address, length, true);
}

export function swiftUTF8Literal(
  r2: Pick<Radare2Interface, "readReadOnlyBytes">,
  address: number,
  length: number,
  ascii: boolean,
) {
  if (
    !Number.isSafeInteger(address) || address <= 0 ||
    !Number.isInteger(length) || length < 0 ||
    length > 1024
  ) return;
  const bytes = r2.readReadOnlyBytes?.(address, length + 1);
  if (
    !bytes || bytes.length !== length + 1 || bytes[length] !== 0 ||
    bytes.some((b) => !Number.isInteger(b) || b < 0 || b > (ascii ? 127 : 255))
  ) return;
  const data = bytes.slice(0, length);
  if (ascii) return String.fromCharCode(...data);
  try {
    return decodeURIComponent(
      data.map((b) => "%" + b.toString(16).padStart(2, "0")).join(""),
    );
  } catch {
    return;
  }
}

const initializer =
  "$sSS21_builtinStringLiteral17utf8CodeUnitCount7isASCIISSBp_BwBi1_tcfC";

// Unoptimized Swift saves the result pointer on the stack, calls a helper
// with the byte tag in w0, and copies both returned words in separate stores.
function stackHelper(r2: Radare2Interface, address: number) {
  const frame = r2.getOpsAt?.(address, 12);
  if (
    !frame || frame.length !== 12 ||
    frame.some((o, i) => o.size !== 4 || o.addr !== address + 4 * i) ||
    frame[0].opcode !== "sub sp, sp, 0x20" ||
    frame[1].opcode !== "stp x29, x30, [sp, 0x10]" ||
    frame[2].opcode !== "add x29, sp, 0x10" ||
    frame[3].opcode !== "str x8, [sp, 8]" ||
    frame[4].opcode !== "ldrb w0, [x20]" ||
    frame[5].mnemonic !== "bl" || frame[5].type !== "call" ||
    frame[6].opcode !== "ldr x8, [sp, 8]" ||
    frame[7].opcode !== "str x0, [x8]" ||
    frame[8].opcode !== "str x1, [x8, 8]" ||
    frame[9].opcode !== "ldp x29, x30, [sp, 0x10]" ||
    frame[10].opcode !== "add sp, sp, 0x20" ||
    frame[11].opcode !== "ret"
  ) return;
  return frame[5].jump;
}

// Recover literal construction only when every path reaches the same
// return pair through the verified Swift.String initializer.
export function swiftLiteralGetterValues(
  r2: Radare2Interface,
  address: number,
  count: number,
  resolveImport: (
    r2: Radare2Interface,
    call: InstructionInfo,
  ) => string | undefined,
): string[] | undefined {
  if (!Number.isInteger(count) || count < 2 || count > 16) return;
  const start = stackHelper(r2, address);
  if (!start || start % 4) return;
  const ops = r2.getOpsAt?.(start, 256);
  if (!ops) return;
  const end = ops.findIndex((o) => o.opcode === "ret");
  if (
    end < 0 || end >= 256 ||
    ops.slice(0, end + 1).some((o, i) =>
      o.size !== 4 || o.addr !== start + i * 4
    )
  ) return;
  const at = (i: number) => ops[i]?.opcode;
  if (
    at(0) !== "sub sp, sp, 0x30" ||
    at(1) !== "stp x29, x30, [sp, 0x20]" ||
    at(2) !== "add x29, sp, 0x20" ||
    at(3) !== "stur w0, [x29, -0xc]" ||
    at(4) !== "sturb wzr, [x29, -8]" ||
    at(5) !== "sturb w0, [x29, -8]" ||
    at(6) !== "and w8, w0, 0xff" ||
    !at(7)?.startsWith("cbz w8, ") ||
    at(end - 4) !== "ldr x0, [sp]" || at(end - 3) !== "ldr x1, [sp, 8]" ||
    at(end - 2) !== "ldp x29, x30, [sp, 0x20]" ||
    at(end - 1) !== "add sp, sp, 0x30"
  ) return;

  // Map the tested tags to actual branch targets. Never use the order of
  // the literal blocks. Only one tag can reach the final unconditional jump.
  const target = (i: number, mnemonic: string) => {
    const op = ops[i];
    if (op?.mnemonic !== mnemonic || !op.jump) return -1;
    const dest = (op.jump - start) / 4;
    return Number.isInteger(dest) && dest > i && dest < end ? dest : -1;
  };
  const arms = new Map([[0, target(7, "cbz")]]);
  let next = target(8, "b");
  while (arms.size < count - 1) {
    const compare = at(next + 2)?.match(/^subs w8, w8, (0x[\da-f]+|\d+)$/);
    if (
      !compare || at(next) !== "ldur w8, [x29, -0xc]" ||
      at(next + 1) !== "and w8, w8, 0xff"
    ) return;
    const tag = Number(compare[1]);
    if (tag >= count || arms.has(tag)) return;
    arms.set(tag, target(next + 3, "b.eq"));
    next = target(next + 4, "b");
  }
  const fallback = target(next, "b");
  const values: string[] = [];
  let stub: number | undefined;
  for (let tag = 0; tag < count; tag++) {
    const i = arms.get(tag) ?? fallback;
    if (i < 0 || i + 9 >= end - 4) return;
    const page = at(i)?.match(/^adrp x0, (0x[\da-f]+)$/);
    const offset = at(i + 1)?.match(/^add x0, x0, (0x[\da-f]+|\d+)$/);
    const size = at(i + 2)?.match(/^mov w8, (0x[\da-f]+|\d+)$/);
    const call = ops[i + 6];
    if (
      !page || !offset || !size ||
      at(i + 3) !== "mov x1, x8" || at(i + 4) !== "mov w8, 1" ||
      at(i + 5) !== "and w2, w8, 1" ||
      call.mnemonic !== "bl" || call.type !== "call" || !call.jump ||
      at(i + 7) !== "str x0, [sp]" || at(i + 8) !== "str x1, [sp, 8]" ||
      target(i + 9, "b") !== end - 4
    ) return;
    if (stub === undefined) {
      if (resolveImport(r2, call) !== initializer) return;
      stub = call.jump;
    } else if (call.jump !== stub) return;
    const text = swiftASCIILiteral(
      r2,
      Number(page[1]) + Number(offset[1]),
      Number(size[1]),
    );
    if (text === undefined) return;
    values.push(text);
  }
  return values;
}

// Read immediates from the opcode. aoj's JSON number for a 64-bit
// immediate can already be rounded. A W write clears the upper half.
export function swiftConstantWord(
  mnemonic: string,
  rest: string,
  width: number,
  old?: bigint,
) {
  if (mnemonic === "movk") {
    const part = rest.match(/^(0x[\da-f]+|\d+)(?:, lsl (16|32|48))?$/);
    if (!part || old === undefined || Number(part[1]) > 65535) return;
    const shift = BigInt(part[2] ?? "0");
    if (shift >= width) return;
    return BigInt.asUintN(
      width,
      (old & ~(65535n << shift)) | (BigInt(part[1]) << shift),
    );
  }
  if (!/^-?(?:0x[\da-f]+|\d+)$/.test(rest)) return;
  return BigInt.asUintN(
    width,
    rest.startsWith("-") ? -BigInt(rest.slice(1)) : BigInt(rest),
  );
}
