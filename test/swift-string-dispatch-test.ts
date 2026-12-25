import {
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";
import type { InstructionInfo } from "../src/r2/RadareInterface.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftStringSwitch } from "../src/semantics/SwiftStringSwitch.ts";
import {
  compareStrings,
  findCase,
  type StringImage,
} from "../src/semantics/SwiftStringCode.ts";
import { swiftStringEquality } from "../src/semantics/SwiftStringEquality.ts";
import { swiftStringLookup } from "../src/semantics/SwiftStringLookup.ts";

// Labels and imports are synthetic. Branch targets carry independent
// addresses so changing a jump can disagree with the original code.
const addr = (index: number) => 0x1000 + 4 * index;
function code(lines: string[]) {
  return lines.map((opcode, i): InstructionInfo => {
    const mnemonic = opcode.split(" ")[0];
    const type = mnemonic === "bl"
      ? "call"
      : mnemonic === "b"
      ? "jmp"
      : /^(b\.|tbz)/.test(mnemonic)
      ? "cjmp"
      : "";
    const target = Number(opcode.split(" ").at(-1));
    return {
      addr: addr(i),
      size: 4,
      mnemonic,
      opcode,
      type,
      jump: type ? type === "call" ? target : addr(target) : undefined,
      fail: type === "cjmp" || type === "call" ? addr(i + 1) : undefined,
    };
  });
}
const frame = [
  "stp x20, x19, [sp, -0x20]!",
  "stp x29, x30, [sp, 0x10]",
  "add x29, sp, 0x10",
  "mov x19, x1",
];
const ret = ["ldp x29, x30, [sp, 0x10]", "ldp x20, x19, [sp], 0x20", "ret"];
const bytes = new Uint8Array(0x400);
const view = new DataView(bytes.buffer);
function word(at: number, n: number) {
  view.setBigInt64(at, BigInt(n), true);
}
word(16, 2);
word(24, 4);
for (const [i, v] of ["second", "first"].entries()) {
  const p = 0x100 + 16 * i;
  bytes.set(new TextEncoder().encode(v), p);
  word(32 + 24 * i, 0x2000 + p);
  word(40 + 24 * i, v.length);
  word(48 + 24 * i, 2);
}
word(0x200, 81);
word(0x208, -17);
const image: StringImage = {
  getNameAt: (a) =>
    "sym.imp." +
    ({
      1: "swift_bridgeObjectRetain",
      2: "Swift._findStringSwitchCase",
      3: "swift_bridgeObjectRelease",
      4: "Swift._stringCompareWithSmolCheck",
    } as Record<number, string>)[a],
  getMangledName: (a) =>
    a === 2 ? findCase : a === 4 ? compareStrings : undefined,
  readReadOnlyBytes: (at, n) =>
    Array.from(bytes.slice(at - 0x2000, at - 0x2000 + n)),
};
const lookup = [
  ...frame,
  "mov x20, x0",
  "mov x0, x1",
  "bl 1",
  "adrp x0, 0x2000",
  "add x0, x0, 0",
  "mov x1, x20",
  "mov x2, x19",
  "bl 2",
  "mov x20, x0",
  "mov x0, x19",
  "bl 3",
];
const indexed = [
  ...lookup,
  "cmp x20, 1",
  "b.hi 21",
  "adrp x8, 0x2000",
  "add x8, x8, 0x200",
  "ldr x0, [x8, x20, lsl 3]",
  "b 22",
  "mov x0, -4",
  ...ret,
];
const selected = swiftStringLookup(code(indexed), image, false);
if (
  selected?.keys.join() !== "second,first" ||
  selected.values.join() !== "81,-17" || selected.miss !== -4n
) {
  throw Error("wrong result table or miss");
}
const init = [
  ...frame,
  "mov x1, x0",
  "adrp x0, 0x2000",
  "add x0, x0, 0",
  "mov x2, x19",
  "bl 2",
  "mov x20, x0",
  "mov x0, x19",
  "bl 3",
  "mov w8, 2",
  "cmp x20, 2",
  "csel x0, x20, x8, lo",
  ...ret,
];
const tags = ["green", "red"];
// Even if the spare tag is invalid, the incoming String and table are
// still known. A conflicting call target invalidates that proof as well.
for (const mode of ["valid", "invalid", "target", "alias", "frame"]) {
  const fn = new IRFunction("parse", addr(0));
  fn.callingConvention = { name: "swift", args: ["x0", "x1"], ret: "x0" };
  const block = fn.createBlock(fn.addr);
  const ops = code([
    ...lookup,
    mode === "invalid" ? "mov w8, 3" : "mov w8, 2",
    "cmp x20, 2",
    "csel x0, x20, x8, lo",
    ...ret,
  ]);
  if (mode === "frame") ops[1].opcode = "stp x29, x30, [sp, 0x20]";
  for (const op of ops) {
    const opcode = op.type === "call"
      ? IROpcode.Call
      : op.mnemonic === "ret"
      ? IROpcode.Ret
      : IROpcode.Assign;
    const i = new IRInstruction(
      op.addr,
      op.addr + 4,
      opcode,
      [],
      undefined,
      undefined,
      op.mnemonic,
    );
    if (opcode === IROpcode.Call) {
      i.callTargetAddr = op.jump === 2 && mode === "target" ? 7 : op.jump;
    }
    block.addInstruction(i);
  }
  const symbol = swiftSymbolInfo("$s5Cases5parseyAA3KeyOSgSSF")!;
  const apply = recoverSwiftStringSwitch(fn, symbol, {
    ...image,
    getOpsAt: () => ops,
    getMangledNames: () => mode === "alias" ? ["one", "two"] : [],
  }, [{
    name: "Cases.Key",
    swiftKind: "enum",
    fields: tags.map((name) => ({ name })),
    methods: [],
    bases: [],
    vtables: [],
  }]);
  if (mode !== "valid" && mode !== "invalid") {
    if (apply) throw Error("accepted " + mode);
    continue;
  }
  const range: [number, number] = [addr(11), addr(12)];
  const call = new CallExpr(
    range,
    "Swift._findStringSwitchCase",
    [0, 1, 2].map(() => new ConstExpr(range, 0x2000)),
  );
  call.targetAddr = 2;
  const ast = new FunctionNode([fn.addr, block.endAddr], "parse", {
    parameters: ["x0", "x1"].map((storage) => ({
      storage,
      name: storage,
      type: new TypeInfo("Int", 64),
    })),
    returnType: new TypeInfo("Int", 64),
  } as any, new BlockNode(range, [new ReturnNode(range, call)]));
  apply?.(ast);
  const source = new SwiftCodeGenerator().generateFunction(ast);
  if (mode === "invalid") {
    if (
      !fn.diagnostics.some((d) =>
        d.includes("incomplete Swift string dispatch")
      ) ||
      !source.includes('cases: ["second", "first"], string: input') ||
      source.includes("return nil") || source.includes("switch ")
    ) throw Error(source);
  } else if (
    fn.diagnostics.length || !source.includes("switch input") ||
    !source.includes("return .green") || !source.includes("return nil")
  ) throw Error(source);
}
const parsed = swiftStringLookup(code(init), image, true, tags);
if (
  parsed?.keys.join() !== "second,first" ||
  parsed.values.join() !== "green,red" || parsed.miss !== null
) {
  throw Error("failable init");
}
function corrupt(
  lines: string[],
  replacements: [number, string][],
  accepts: (ops: InstructionInfo[]) => unknown,
) {
  for (const [index, line] of replacements) {
    const changed = lines.slice();
    changed[index] = line;
    if (accepts(code(changed))) {
      throw Error("accepted " + line + " at " + index);
    }
  }
  for (let n = 0; n < lines.length; n++) {
    if (accepts(code(lines.slice(0, n)))) {
      throw Error("accepted truncation " + n);
    }
  }
}
corrupt(indexed, [
  [5, "mov x0, x0"],
  [9, "mov x1, x19"],
  [11, "bl 4"],
  [12, "mov x20, x1"],
  [14, "bl 1"],
  [15, "cmp x20, 2"],
  [16, "b.gt 21"],
  [16, "b.hi 22"],
  [19, "ldr x0, [x8, x19, lsl 3]"],
  [20, "b 21"],
  [21, "mov x1, -4"],
], (ops) => swiftStringLookup(ops, image, false));
const fallback = init.slice();
fallback[12] = fallback[13];
fallback[13] = "mov w8, 1";
if (swiftStringLookup(code(fallback), image, true, tags)?.miss !== "red") {
  throw Error("a valid case on the miss path must not become nil");
}
corrupt(init, [
  [4, "mov x1, x2"],
  [7, "mov x2, x20"],
  [12, "mov w8, 3"],
  [13, "cmp x20, 3"],
  [14, "csel x0, x20, x8, lt"],
  [14, "csel x0, x8, x20, lo"],
], (ops) => swiftStringLookup(ops, image, true, tags));
if (
  swiftStringLookup(code(indexed), {
    ...image,
    readReadOnlyBytes: (at, n) =>
      at === 0x2200 ? undefined : image.readReadOnlyBytes!(at, n),
  }, false) ||
  swiftStringLookup(
    code(init),
    { ...image, getMangledNames: () => [findCase, compareStrings] },
    true,
    tags,
  )
) {
  throw Error("unproven table or aliased helper");
}

const high = "0xe100000000000000";
const slow = (
  key: number,
) => [
  "mov w0, " + key,
  "mov x1, " + high,
  "mov x2, x20",
  "mov x3, x19",
  "mov w4, 0",
  "bl 4",
];
const chain = [
  ...frame,
  "mov x20, x0",
  "cmp x0, 97",
  "b.ne 10",
  "mov x8, " + high,
  "cmp x19, x8",
  "b.eq 17",
  ...slow(97),
  "tbz w0, 0, 21",
  "mov w0, 8",
  ...ret,
  "cmp x20, 98",
  "b.ne 28",
  "mov x8, " + high,
  "cmp x19, x8",
  "b.ne 28",
  "mov w0, 19",
  "b 18",
  ...slow(98),
  "tst w0, 1",
  "mov w8, 19",
  "mov x9, -1",
  "csel x0, x8, x9, ne",
  "b 18",
];
const match = swiftStringEquality(code(chain), image);
if (
  match?.keys.join() !== "a,b" || match.values.join() !== "8,19" ||
  match.miss !== -1n
) {
  throw Error("equality switch");
}
corrupt(chain, [
  [6, "b.ne 17"],
  [8, "cmp x20, x8"],
  [9, "b.eq 18"],
  [10, "mov w0, 96"],
  [12, "mov x2, x19"],
  [13, "mov x3, x20"],
  [14, "mov w4, 1"],
  [15, "bl 2"],
  [16, "tbz w0, 1, 21"],
  [22, "b.ne 26"],
  [25, "b.ne 26"],
  [26, "mov w0, 18"],
  [33, "bl 7"],
  [34, "tst w0, 2"],
  [37, "csel x0, x9, x8, ne"],
], (ops) => swiftStringEquality(ops, image));

// The comparison result is saved while the fast-path tag is restored.
// The selector can return any case, including on a failed lookup.
const tagged = [
  ...chain.slice(0, 34),
  "mov x8, x0",
  "mov w0, 0",
  "tst w8, 1",
  "mov w8, 2",
  "csel w0, w0, w8, ne",
  "b 18",
];
tagged[17] = "mov w0, 1";
tagged[26] = "mov w0, 0";
for (const miss of [1, 2]) {
  tagged[37] = "mov w8, " + miss;
  const parsed = swiftStringEquality(code(tagged), image, tags);
  if (
    parsed?.values.join() !== "red,green" ||
    parsed.miss !== (miss === 1 ? "red" : null)
  ) throw Error("wrong enum miss");
}
corrupt(tagged, [
  [17, "mov w0, 3"],
  [26, "mov w0, 1"],
  [34, "mov x8, x1"],
  [35, "mov w8, 0"],
  [36, "tst w0, 1"],
  [37, "mov w8, 3"],
  [38, "csel w0, w8, w0, ne"],
], (ops) => swiftStringEquality(ops, image, tags));
