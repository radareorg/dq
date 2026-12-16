import {
  BlockNode,
  ConstExpr,
  type FunctionNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { TypeInfo } from "../ir/IR.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { decodeSwiftSmallString } from "./SwiftABI.ts";
import { swiftASCIILiteral } from "./SwiftLiteralGetter.ts";

function literal(lo: bigint, hi: bigint, r2: Radare2Interface) {
  const small = decodeSwiftSmallString(lo, hi);
  if (small !== undefined) return small;
  // Immortal native ASCII. The object address precedes its bytes by
  // two heap-header words and two String storage words.
  if ((lo >> 48n) !== 0xd000n || (hi >> 63n) !== 1n) return;
  const length = Number(BigInt.asUintN(48, lo));
  const address = Number(BigInt.asUintN(63, hi)) + 32;
  if (length >= 16) return swiftASCIILiteral(r2, address, length);
}

function table(r2: Radare2Interface, address: bigint, count: number) {
  const at = Number(address);
  if (!Number.isSafeInteger(at) || at % 8) return;
  const bytes = r2.readReadOnlyBytes?.(at, 8 * count);
  if (bytes?.length === 8 * count) {
    return new DataView(Uint8Array.from(bytes).buffer);
  }
}

// Read immediates from the opcode. aoj's JSON number for a 64-bit
// immediate can already be rounded. A W write clears the upper half.
function constantWord(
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

// Some helpers prepare a default String and then enter a different
// instruction for each tag. An entry can reuse either word or just ret.
function byteSwitch(
  ops: readonly InstructionInfo[],
  count: number,
  r2: Radare2Interface,
): string[] | undefined {
  const at = (i: number) => {
    const op = ops[i];
    if (op?.size === 4 && op.addr === ops[0].addr + i * 4) return op.opcode;
  };
  if (at(0) !== "mov x8, x0") return;
  const move = (i: number, words: bigint[]) => {
    const m = at(i)?.match(/^(movk?) ([wx])([01]), (.+)$/);
    if (!m) return false;
    const dst = +m[3];
    const word = constantWord(m[1], m[4], m[2] === "w" ? 32 : 64, words[dst]);
    if (word === undefined) return false;
    words[dst] = word;
    return true;
  };
  const initial: bigint[] = [];
  let i = 1;
  while (move(i, initial)) i++;
  const page = at(i + 1)?.match(/^adrp x9, (0x[\da-f]+)$/);
  const offset = at(i + 2)?.match(/^add x9, x9, (0x[\da-f]+|\d+)$/);
  const base = at(i + 3)?.match(/^adr x10, (0x[\da-f]+)$/);
  if (
    at(i) !== "and x8, x8, 0xff" || !page || !offset || !base ||
    at(i + 4) !== "ldrb w11, [x9, x8]" ||
    at(i + 5) !== "add x10, x10, x11, lsl 2" ||
    at(i + 6) !== "br x10"
  ) return;
  const table = Number(page[1]) + Number(offset[1]);
  const anchor = (Number(base[1]) - ops[0].addr) / 4;
  if (!Number.isSafeInteger(table) || !Number.isInteger(anchor)) return;
  const bytes = r2.readReadOnlyBytes?.(table, count);
  if (bytes?.length !== count) return;
  const values: string[] = [];
  for (const delta of bytes) {
    let j = anchor + delta;
    if (j < i + 7 || j >= ops.length) return;
    const words = initial.slice();
    while (move(j, words)) j++;
    if (at(j) !== "ret" || words[0] === undefined || words[1] === undefined) {
      return;
    }
    const value = literal(words[0], words[1], r2);
    if (value === undefined) return;
    values.push(value);
  }
  return values;
}

// A helper may split its select tree once on the zero-extended tag.
// Keep the original tag numbers in both arms. The second arm in memory
// receives the low tags, and both must return the String in x0 and x1.
function splitSelect(
  ops: readonly InstructionInfo[],
  count: number,
  r2: Radare2Interface,
) {
  const branch = ops[2];
  const cmp = ops[1]?.opcode?.match(/^cmp w8, (0x[\da-f]+|\d+)$/);
  if (
    !cmp || ops[0].opcode !== "and w8, w0, 0xff" ||
    branch?.mnemonic !== "b.le" || branch.type !== "cjmp" || !branch.jump ||
    ops.slice(0, 4).some((o, i) =>
      o.size !== 4 || o.addr !== ops[0].addr + i * 4
    )
  ) return;
  const split = Number(cmp[1]) + 1;
  const target = (branch.jump - ops[0].addr) / 4;
  if (
    split >= count || !Number.isInteger(target) || target <= 3 ||
    ops[target]?.addr !== branch.jump
  ) return;
  const low = selectValues(ops.slice(target), split, "String", r2, 0);
  const high = selectValues(
    ops.slice(3, target),
    count - split,
    "String",
    r2,
    split,
  );
  if (low && high) return [...low, ...high];
}

export function swiftEnumValues(
  ops: readonly InstructionInfo[],
  count: number,
  type: string,
  r2: Radare2Interface,
  entry: "witness" | "stringHelper" = "witness",
): (string | number)[] | undefined {
  if (
    !Number.isInteger(count) || count < 1 || count > 64 || ops.length > 128 ||
    (type !== "String" && type !== "CGFloat")
  ) return;
  if (entry === "stringHelper") {
    if (type !== "String" || count < 2) return;
    return byteSwitch(ops, count, r2) ?? splitSelect(ops, count, r2);
  }
  return selectValues(ops, count, type, r2);
}

// Each vector holds the bits of one register for the active tags. A
// witness loads self and stores through x8. A helper arm starts with
// its tag already in w8 and returns directly.
function selectValues(
  ops: readonly InstructionInfo[],
  count: number,
  type: string,
  r2: Radare2Interface,
  firstTag?: number,
): (string | number)[] | undefined {
  const direct = firstTag !== undefined;
  const tags = Array.from(
    { length: count },
    (_, i) => BigInt((firstTag ?? 0) + i),
  );
  const regs = new Map<number, bigint[]>();
  const strings = (a: number, b: number) => {
    const lo = regs.get(a), hi = regs.get(b);
    if (!lo || !hi) return;
    const values: string[] = [];
    for (let j = 0; j < count; j++) {
      const value = literal(lo[j], hi[j], r2);
      if (value === undefined) return;
      values.push(value);
    }
    return values;
  };
  if (direct) regs.set(8, tags);
  let compare: bigint | undefined;
  let loaded = direct;
  for (const [i, op] of ops.entries()) {
    if (op.addr !== ops[0].addr + i * 4 || op.size !== 4 || !op.opcode) return;
    const line = op.opcode;
    if (direct && line === "ret") return strings(0, 1);
    const match = line.match(/^(\w+) ([xwd])(\d+), (.+)$/);
    if (!match) return;
    const [, mnemonic, bank, dest, rest] = match;
    const dst = Number(dest);
    if (dst >= 18 || dst === 8 && !(direct && mnemonic === "cmp")) return;
    const width = bank === "w" ? 32 : 64;
    const write = (values: bigint[]) =>
      regs.set(dst, values.map((v) => BigInt.asUintN(width, v)));
    const atReturn = (offset: number) => {
      const end = ops[i + offset];
      return end?.opcode === "ret" && end.size === 4 &&
        end.addr === op.addr + 4 * offset;
    };
    if (!direct && mnemonic === "ldr") {
      const indexed = rest.match(/^\[x(\d+), x(\d+), lsl 3\]$/);
      if (!indexed || regs.get(+indexed[2]) !== tags) return;
      const base = regs.get(+indexed[1]);
      if (!base || base.some((b) => b !== base[0])) return;
      const data = table(r2, base[0], count);
      if (!data) return;
      if (bank === "d" && type === "CGFloat") {
        const store = ops[i + 1];
        if (
          store?.opcode !== "str d" + dest + ", [x8]" ||
          store.addr !== op.addr + 4 ||
          store.size !== 4 || !atReturn(2)
        ) return;
        const values = tags.map((_, j) => data.getFloat64(8 * j, true));
        if (values.every((v) => Number.isFinite(v) && !Object.is(v, -0))) {
          return values;
        }
        return;
      }
      if (bank !== "x") return;
      write(tags.map((_, j) => data.getBigUint64(8 * j, true)));
      continue;
    }
    if (bank === "d") return;
    if (mnemonic === "ldrb" && bank === "w" && rest === "[x20]" && !loaded) {
      loaded = true;
      regs.set(dst, tags);
    } else if (
      mnemonic === "mov" || mnemonic === "movk" ||
      mnemonic === "adrp" && bank === "x"
    ) {
      const old = regs.get(dst);
      const words: bigint[] = [];
      for (let j = 0; j < count; j++) {
        const word = constantWord(mnemonic, rest, width, old?.[j]);
        if (word === undefined) return;
        words.push(word);
      }
      regs.set(dst, words);
    } else if (
      mnemonic === "cmp" && regs.get(dst) === tags &&
      /^(?:0x[\da-f]+|\d+)$/.test(rest)
    ) {
      compare = BigInt(rest);
    } else if (mnemonic === "csel" && compare !== undefined) {
      const pair = rest.match(/^([wx])(\d+), \1(\d+), (eq|gt)$/);
      if (!pair || pair[1] !== bank) return;
      const yes = regs.get(+pair[2]), no = regs.get(+pair[3]);
      if (!yes || !no) return;
      const k = compare;
      write(
        tags.map((tag, j) =>
          (pair[4] === "eq" ? tag === k : tag > k) ? yes[j] : no[j]
        ),
      );
    } else if (bank === "x" && /^(add|sub|orr)$/.test(mnemonic)) {
      const operand = rest.match(/^x(\d+), (0x[\da-f]+|\d+)(, lsl 12)?$/);
      if (
        !operand ||
        operand[3] && (mnemonic === "orr" || Number(operand[2]) > 4095)
      ) return;
      const left = regs.get(+operand[1]);
      if (!left) return;
      const right = BigInt(operand[2]) << (operand[3] ? 12n : 0n);
      write(
        left.map((v) =>
          mnemonic === "add"
            ? v + right
            : mnemonic === "sub"
            ? v - right
            : v | right
        ),
      );
    } else if (
      !direct && mnemonic === "stp" && bank === "x" && type === "String" &&
      atReturn(1)
    ) {
      const store = rest.match(/^x(\d+), \[x8\]$/);
      if (!store || !loaded && count !== 1) return;
      return strings(dst, +store[1]);
    } else return;
  }
}

export function swiftEnumGetterBody(
  fn: FunctionNode,
  result: TypeInfo,
  cases: string[],
  address: number,
  r2: Radare2Interface,
  entry: "witness" | "stringHelper" = "witness",
): ReturnNode | SwitchNode | undefined {
  if (!cases.length || cases.length > 64 || address % 4) return;
  const ops = r2.getOpsAt?.(address, 128);
  if (!ops?.length || ops.length > 128 || ops[0].addr !== address) return;
  const values = swiftEnumValues(ops, cases.length, result.name, r2, entry);
  if (values) return swiftEnumReturns(fn, result, cases, values);
}

export function swiftEnumReturns(
  fn: FunctionNode,
  result: TypeInfo,
  cases: string[],
  values: (string | number)[],
): ReturnNode | SwitchNode | undefined {
  if (
    !cases.length || values.length !== cases.length ||
    new Set(cases).size !== cases.length ||
    cases.some((c) => !/^[_A-Za-z]\w*$/.test(c))
  ) return;
  const range = fn.addrRange;
  const returned = (i: number) =>
    new ReturnNode(range, new ConstExpr(range, values[i], result));
  const body = cases.length === 1 ? returned(0) : new SwitchNode(
    range,
    new VarRefExpr(range, "self"),
    cases.map((name, i) =>
      new SwitchCase(range, "." + name, new BlockNode(range, [returned(i)]))
    ),
  );
  if (body instanceof SwitchNode) body.exhaustive = true;
  return body;
}
