import {
  swiftConstantWord,
  swiftStringLiteralValue,
} from "./SwiftLiteralGetter.ts";
import {
  type Code,
  compareStrings,
  stringFrame,
  type StringImage,
  stringImport,
  type StringResults,
  stringReturn,
} from "./SwiftStringCode.ts";

type Word = "low" | "high" | bigint;
type Registers = Map<string, Word>;

function setup(line: string, words: Registers, saved: boolean) {
  const match = line.match(/^(movk?|adrp|add|sub|orr) ([wx])(\d+), (.+)$/);
  if (!match) return false;
  const [, op, bank, n, rhs] = match;
  const dst = "x" + n;
  if (+n >= 18 && !(saved && (n === "21" || n === "22"))) return false;
  const width = bank === "w" ? 32 : 64;
  let value: Word | undefined;
  if (op === "mov" && bank === "x" && words.has(rhs)) value = words.get(rhs);
  else if (op === "mov" || op === "movk" || op === "adrp") {
    const old = words.get(dst);
    value = swiftConstantWord(
      op,
      rhs,
      width,
      typeof old === "bigint" ? old : undefined,
    );
  } else {
    const m = rhs.match(/^(x\d+), (0x[\da-f]+|\d+)$/);
    if (!m || bank !== "x") return false;
    const source = words.get(m[1]);
    if (typeof source !== "bigint") return false;
    const imm = BigInt(m[2]);
    value = BigInt.asUintN(
      64,
      op === "orr" ? source | imm : op === "sub" ? source - imm : source + imm,
    );
  }
  if (value === undefined) return false;
  words.set(dst, value);
  return true;
}

// The optimizer compares the two representation words first. Either
// mismatch can still be equal under Swift Unicode comparison. Both must
// reach the same equality call with the original input and exact key.
export function swiftStringEquality(
  ops: Code,
  image: StringImage,
): StringResults | undefined {
  const line = (i: number) => ops[i]?.opcode ?? "";
  const large = line(0) === "stp x22, x21, [sp, -0x30]!" &&
    line(1) === "stp x20, x19, [sp, 0x10]" &&
    line(2) === "stp x29, x30, [sp, 0x20]" && line(3) === "add x29, sp, 0x20";
  if (!large && !stringFrame(ops)) return;
  const start = large ? 4 : 3;
  const hi = line(start) === "mov x19, x1" ? "x19" : "x20";
  const lo = hi === "x19" ? "x20" : "x19";
  if (
    line(start) !== "mov " + hi + ", x1" ||
    line(start + 1) !== "mov " + lo + ", x0"
  ) return;
  const regs: Registers = new Map([["x0", "low"], ["x1", "high"], [lo, "low"], [
    hi,
    "high",
  ]]);
  const keys: string[] = [], values: bigint[] = [];
  const seen = new Set<string>();
  const visited = new Set<number>();
  const mark = (from: number, end: number) => {
    for (let j = from; j < end; j++) visited.add(j);
  };
  mark(0, start + 2);
  function target(at: number) {
    const branch = ops[at];
    if (
      !branch?.jump ||
      (branch.type === "cjmp" && branch.fail !== branch.addr + 4)
    ) return -1;
    const j = (branch.jump - ops[0].addr) / 4;
    return ops[j]?.addr === branch.jump ? j : -1;
  }
  function finish(at: number) {
    if (ops[at]?.mnemonic === "b") {
      visited.add(at);
      at = target(at);
    }
    if (large) {
      if (
        line(at) !== "ldp x29, x30, [sp, 0x20]" ||
        line(at + 1) !== "ldp x20, x19, [sp, 0x10]" ||
        line(at + 2) !== "ldp x22, x21, [sp], 0x30" || line(at + 3) !== "ret"
      ) return false;
    } else if (!stringReturn(ops, at)) return false;
    mark(at, at + (large ? 4 : 3));
    return true;
  }
  function moves(at: number, state: Registers) {
    let i = at;
    while (setup(line(i), state, large)) i++;
    mark(at, i);
    return i;
  }
  function compare(at: number, part: "low" | "high") {
    const i = moves(at, regs);
    const zero = line(i).match(/^cbnz (x\d+), /);
    if (zero && regs.get(zero[1]) === part) {
      visited.add(i);
      return { word: 0n, branch: i };
    }
    const cmp = line(i).match(/^cmp (x\d+), (x\d+|0x[\da-f]+|\d+)$/);
    if (!cmp) return;
    const a = regs.get(cmp[1]),
      b = cmp[2][0] === "x" ? regs.get(cmp[2]) : BigInt(cmp[2]);
    const word = a === part ? b : b === part ? a : undefined;
    if (
      typeof word !== "bigint" ||
      !/^b\.(eq|ne)$/.test(ops[i + 1]?.mnemonic ?? "")
    ) return;
    mark(i, i + 2);
    return { word, branch: i + 1 };
  }
  let at = start + 2;
  let guard: StringResults["guard"];
  // A hash bucket can reject an input, never establish a match. Keep
  // the call and its distinct exit, then prove every comparison below.
  if (ops[at]?.mnemonic === "bl") {
    const cmp = line(at + 1).match(/^cmp x0, (0x[\da-f]+|\d+)$/);
    const rejected = target(at + 2);
    if (!cmp || ops[at + 2]?.mnemonic !== "b.ne" || rejected <= at + 2) return;
    const result: Registers = new Map();
    const exit = moves(rejected, result);
    const miss = result.get("x0");
    if (typeof miss !== "bigint" || !finish(exit)) return;
    guard = {
      call: at,
      expected: BigInt(cmp[1]),
      miss: BigInt.asIntN(64, miss),
    };
    regs.delete("x0");
    regs.delete("x1");
    mark(at, at + 3);
    at += 3;
  }
  while (keys.length < 32 && !visited.has(at)) {
    const first = compare(at, "low");
    if (!first || ops[first.branch].mnemonic === "b.eq") return;
    const slow = target(first.branch);
    const beforeHigh = new Map(regs);
    const second = compare(first.branch + 1, "high");
    if (!second || slow <= second.branch) return;
    const equal = ops[second.branch].mnemonic === "b.eq";
    const hit = equal ? target(second.branch) : second.branch + 1;
    if (
      (equal ? second.branch + 1 : target(second.branch)) !== slow || hit < 0
    ) return;

    const call = moves(slow, beforeHigh);
    if (
      moves(slow, regs) !== call ||
      stringImport(image, ops[call]) !== compareStrings
    ) return;
    for (const state of [beforeHigh, regs]) {
      if (
        state.get("x0") !== first.word || state.get("x1") !== second.word ||
        state.get("x2") !== "low" || state.get("x3") !== "high" ||
        state.get("x4") !== 0n
      ) return;
    }
    visited.add(call);
    const key = swiftStringLiteralValue(first.word, second.word, image);
    if (key === undefined || seen.has(key.normalize("NFC"))) return;
    seen.add(key.normalize("NFC"));
    keys.push(key);
    // Compare the result of the bitwise fast path to the equality hit.
    // The result must stand alone, independent of call-clobbered values.
    const result: Registers = new Map();
    const exit = moves(hit, result);
    const value = result.get("x0");
    if (typeof value !== "bigint" || !finish(exit)) return;
    values.push(BigInt.asIntN(64, value));
    const test = call + 1;
    if (/^tbz w0, 0, /.test(line(test))) {
      if (test + 1 !== hit) return;
      visited.add(test);
      at = target(test);
      if (at <= test) return;
      for (const reg of regs.keys()) {
        if (
          Number(reg.slice(1)) < 19 || regs.get(reg) !== beforeHigh.get(reg)
        ) regs.delete(reg);
      }
      continue;
    }
    // A final conditional select encodes both the last hit and the miss.
    let miss: bigint;
    visited.add(test);
    if (line(test) === "and x0, x0, 1" && value === 1n && finish(test + 1)) {
      miss = 0n;
    } else {
      if (line(test) !== "tst w0, 1") return;
      const choices: Registers = new Map();
      const last = moves(test + 1, choices);
      const select = line(last).match(/^csel x0, (x\d+), (x\d+), (ne|eq)$/);
      if (!select || !finish(last + 1)) return;
      visited.add(last);
      const yes = choices.get(select[select[3] === "ne" ? 1 : 2]);
      const no = choices.get(select[select[3] === "ne" ? 2 : 1]);
      if (yes !== value || typeof no !== "bigint") return;
      miss = BigInt.asIntN(64, no);
    }
    if (visited.size === ops.length && keys.length >= 2) {
      return { keys, values, miss, guard };
    }
    return;
  }
}
