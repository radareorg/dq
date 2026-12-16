import {
  BlockNode,
  ConstExpr,
  type FunctionNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { decodeSwiftSmallString } from "./SwiftABI.ts";

function literal(lo: bigint, hi: bigint, r2: Radare2Interface) {
  const small = decodeSwiftSmallString(lo, hi);
  if (small !== undefined) return small;
  // Immortal native ASCII. The object address precedes its bytes by
  // two heap-header words and two String storage words.
  if ((lo >> 48n) !== 0xd000n || (hi >> 63n) !== 1n) return;
  const length = Number(BigInt.asUintN(48, lo));
  const address = Number(BigInt.asUintN(63, hi)) + 32;
  if (length < 16 || length > 1024 || !Number.isSafeInteger(address)) return;
  const bytes = r2.readReadOnlyBytes?.(address, length + 1);
  if (
    !bytes || bytes.length !== length + 1 || bytes[length] !== 0 ||
    bytes.some((b) => b < 0 || b > 127)
  ) return;
  return String.fromCharCode(...bytes.slice(0, length));
}

function table(r2: Radare2Interface, address: bigint, count: number) {
  const at = Number(address);
  if (!Number.isSafeInteger(at) || at % 8) return;
  const bytes = r2.readReadOnlyBytes?.(at, 8 * count);
  if (bytes?.length === 8 * count) {
    return new DataView(Uint8Array.from(bytes).buffer);
  }
}

// Evaluate the straight-line ARM64 select tree once over the complete
// finite tag domain. Each vector holds one register's bits for every case.
// Preserve the two String halves independently until the final pair store.
export function swiftEnumValues(
  ops: readonly InstructionInfo[],
  count: number,
  type: string,
  r2: Radare2Interface,
): (string | number)[] | undefined {
  if (
    !count || count > 64 || ops.length > 128 ||
    (type !== "String" && type !== "CGFloat")
  ) return;
  const tags = Array.from({ length: count }, (_, i) => BigInt(i));
  const regs = new Map<number, bigint[]>();
  let compare: bigint | undefined;
  let loaded = false;
  for (const [i, op] of ops.entries()) {
    if (op.addr !== ops[0].addr + i * 4 || op.size !== 4 || !op.opcode) return;
    const line = op.opcode;
    const match = line.match(/^(\w+) ([xwd])(\d+), (.+)$/);
    if (!match) return;
    const [, mnemonic, bank, dest, rest] = match;
    const dst = Number(dest);
    if (dst === 8 || dst >= 18) return;
    const width = bank === "w" ? 32 : 64;
    const write = (values: bigint[]) =>
      regs.set(dst, values.map((v) => BigInt.asUintN(width, v)));
    const atReturn = (offset: number) => {
      const end = ops[i + offset];
      return end?.opcode === "ret" && end.size === 4 &&
        end.addr === op.addr + 4 * offset;
    };
    if (mnemonic === "ldr") {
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
      (mnemonic === "mov" || mnemonic === "adrp" && bank === "x") &&
      /^-?(?:0x[\da-f]+|\d+)$/.test(rest)
    ) {
      // aoj's JSON number for a 64-bit immediate can already be rounded.
      const word = rest.startsWith("-") ? -BigInt(rest.slice(1)) : BigInt(rest);
      write(tags.map(() => word));
    } else if (mnemonic === "movk") {
      const part = rest.match(/^(0x[\da-f]+|\d+)(?:, lsl (16|32|48))?$/);
      const old = regs.get(dst);
      if (!part || !old || Number(part[1]) > 65535) return;
      const shift = BigInt(part[2] ?? "0");
      if (shift >= width) return;
      write(
        old.map((v) => (v & ~(65535n << shift)) | (BigInt(part[1]) << shift)),
      );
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
      const operand = rest.match(/^x(\d+), (0x[\da-f]+|\d+)$/);
      if (!operand) return;
      const left = regs.get(+operand[1]);
      if (!left) return;
      const right = BigInt(operand[2]);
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
      mnemonic === "stp" && bank === "x" && type === "String" && atReturn(1)
    ) {
      const store = rest.match(/^x(\d+), \[x8\]$/);
      if (!store || !loaded && count !== 1) return;
      const lo = regs.get(dst), hi = regs.get(+store[1]);
      if (!lo || !hi) return;
      const values: string[] = [];
      for (let j = 0; j < count; j++) {
        const value = literal(lo[j], hi[j], r2);
        if (value === undefined) return;
        values.push(value);
      }
      return values;
    } else return;
  }
}

export function liftSwiftEnumGetter(
  fn: FunctionNode,
  owner: string,
  member: string,
  type: string,
  cases: string[],
  address: number,
  r2: Radare2Interface,
): boolean {
  const ops = r2.getOpsAt?.(address, 128);
  if (!ops?.length || ops[0].addr !== address) return false;
  const values = swiftEnumValues(ops, cases.length, type, r2);
  if (
    !values || new Set(cases).size !== cases.length ||
    cases.some((c) => !/^[_A-Za-z]\w*$/.test(c))
  ) return false;
  const result = new TypeInfo(type, type === "String" ? 128 : 64);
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
  const sig = fn.signature;
  sig.returnType = result;
  sig.returnTypeSource = "swift-mangled";
  sig.parameters = [];
  sig.memberOf = owner;
  fn.name = sig.name = owner + "." + member;
  fn.receiver = { name: "self", storage: "x20", owner };
  fn.swiftProperty = member;
  fn.body.statements = [body];
  return true;
}
