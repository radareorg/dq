import { swiftEnumValues } from "../src/semantics/SwiftEnumGetter.ts";
import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { recoverSwiftWitnessGetter } from "../src/semantics/SwiftWitnessGetter.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { IRFunction } from "../src/ir/IR.ts";

const strings = [
  "ldrb w9, [x20]",
  "cmp w9, 0",
  "mov x10, -0x1f00000000000000",
  "mov x11, -0x1e00000000000000",
  "mov w9, 0x61",
  "mov w12, 0x6362",
  "csel x9, x12, x9, gt",
  "csel x10, x10, x11, eq",
  "stp x9, x10, [x8]",
  "ret",
];
const ops = (code: string[]) =>
  code.map((opcode, i) => ({
    addr: 0x1000 + i * 4,
    size: 4,
    mnemonic: opcode.split(" ")[0],
    opcode,
  }));
const host = {
  getOpsAt: (_: number, n: number) => ops(strings).slice(0, n),
  getClassFacts: () => [{
    name: "A.Color",
    swiftKind: "enum",
    fields: [{ name: "red" }, { name: "green" }],
  }],
  getSwiftWitnesses: () => [
    {
      owner: "A.Color",
      member: "id.getter",
      associatedResult: "String",
      requirement: swiftSymbolInfo("$ss12IdentifiableP2id2IDQzvgTq"),
    },
    {
      owner: "A.Color",
      member: "rawValue.getter",
      associatedResult: "String",
      requirement: swiftSymbolInfo("$sSY8rawValue03RawB0QzvgTq"),
    },
  ],
} as unknown as Radare2Interface;
const ir = new IRFunction("sym.func.1000", 0x1000);
ir.createBlock(ir.addr);
ir.callingConvention = { name: "swift", args: [], self: "x20", ret: "x0" };
const fn = new FunctionNode([0x1000, 0x1028], ir.name, {
  name: ir.name,
  kind: TypeKind.Function,
  parameters: [],
  returnType: { name: "int" },
}, new BlockNode([0x1000, 0x1028]));
fn.swiftWitnesses = ["id", "rawValue"];
if (!recoverSwiftWitnessGetter(fn, ir, host)) throw Error("getter missed");
const swift = new SwiftCodeGenerator().generateFunction(fn);
if (
  !swift.includes("extension A.Color") ||
  !swift.includes("var rawValue: String") ||
  !/switch self \{\s+case \.red:\s+return "a"\s+case \.green:\s+return "bc"/
    .test(swift) ||
  swift.includes("default:")
) throw Error(swift);
for (
  const [i, replacement] of [
    [0, "ldrb w9, [x21]"],
    [1, "cmp w10, 0"],
    [3, "mov x11, 0"],
    [4, "bl 0x1337"],
    [6, "csel x9, x12, x9, ge"],
    [7, "csel x10, x10, x13, eq"],
    [8, "stp x9, x10, [x19]"],
    [9, "b 0x9000"],
  ] as const
) {
  const code = strings.slice();
  code[i] = replacement;
  if (swiftEnumValues(ops(code), 2, "String", host)) throw Error(replacement);
}
const gap = ops(strings);
gap[5].addr += 4;
if (swiftEnumValues(gap, 2, "String", host)) throw Error("non-contiguous code");
const lookup = ops([
  "ldrb w9, [x20]",
  "adrp x10, 0x8000",
  "add x10, x10, 0x28",
  "ldr d0, [x10, x9, lsl 3]",
  "str d0, [x8]",
  "ret",
]);
const floats = new DataView(new ArrayBuffer(16));
floats.setFloat64(0, 12.5, true);
floats.setFloat64(8, -5, true);
if (swiftEnumValues(lookup, 2, "CGFloat", host)) {
  throw Error("unverified table");
}
host.readReadOnlyBytes = (at, n) =>
  at === 0x8028 && n === 16 ? [...new Uint8Array(floats.buffer)] : undefined;
if (swiftEnumValues(lookup, 2, "CGFloat", host)?.join() !== "12.5,-5") {
  throw Error("floating values");
}
floats.setFloat64(8, -0, true);
if (swiftEnumValues(lookup, 2, "CGFloat", host)) {
  throw Error("negative zero lost");
}
const large = ops([
  "mov x9, 0x10",
  "movk x9, 0xd000, lsl 48",
  "adrp x10, 0x8000",
  "sub x10, x10, 0x20",
  "orr x10, x10, 0x8000000000000000",
  "stp x9, x10, [x8]",
  "ret",
]);
if (swiftEnumValues(large, 1, "String", host)) {
  throw Error("unverified literal");
}
const text = "0123456789abcdef";
host.readReadOnlyBytes = (a, n) =>
  a === 0x8000 && n === 17 ? [...new TextEncoder().encode(text), 0] : undefined;
if (swiftEnumValues(large, 1, "String", host)?.[0] !== text) {
  throw Error("static ASCII literal");
}

const wrapper = [
  "stp x20, x19, [sp, -0x20]!",
  "stp x29, x30, [sp, 0x10]",
  "add x29, sp, 0x10",
  "mov x19, x8",
  "ldrb w0, [x20]",
  "bl 0x2000",
  "stp x0, x1, [x19]",
  "ldp x29, x30, [sp, 0x10]",
  "ldp x20, x19, [sp], 0x20",
  "ret",
];
function helperGetter(code: string[], offsets?: number[], frame = wrapper) {
  const prop = new FunctionNode([0x1000, 0x1028], ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    parameters: [],
    returnType: { name: "int" },
  }, new BlockNode([0x1000, 0x1028]));
  prop.swiftWitnesses = ["rawValue"];
  const machine = {
    ...host,
    getSwiftWitnesses: () => host.getSwiftWitnesses!(ir.addr).slice(1),
    getOpsAt: (at: number, n: number) =>
      ops(at === ir.addr ? frame : code).slice(0, n).map((op, i) => ({
        ...op,
        addr: at + 4 * i,
        ...(op.mnemonic === "bl" ? { type: "call", jump: 0x2000 } : {}),
      })),
    readReadOnlyBytes: (at: number, n: number) =>
      at === 0x8007 && n === 2 ? offsets : undefined,
  };
  if (!recoverSwiftWitnessGetter(prop, ir, machine)) return "";
  return new SwiftCodeGenerator().generateFunction(prop);
}
const dispatch = [
  "mov x8, x0",
  "mov x1, -0x1e00000000000000",
  "mov w0, 0x6261",
  "and x8, x8, 0xff",
  "adrp x9, 0x8000",
  "add x9, x9, 7",
  "adr x10, 0x2024",
  "ldrb w11, [x9, x8]",
  "add x10, x10, x11, lsl 2",
  "br x10",
  "movk w0, 0x6463",
  "ret",
];
// The first tag enters the shared ret. The second keeps the length word.
const mapped = helperGetter(dispatch, [2, 1]);
if (!/case \.red:\s+return "ab"\s+case \.green:\s+return "cd"/.test(mapped)) {
  throw Error("wrong byte offsets " + mapped);
}
for (const bytes of [undefined, [1], [1, 0], [1, 255]]) {
  if (helperGetter(dispatch, bytes)) throw Error("bad table " + bytes);
}
for (
  const [i, replacement] of [
    [0, "mov x8, x1"],
    [3, "and x8, x8, 0xf"],
    [6, "adr x10, 0x2025"],
    [7, "ldrb w11, [x8, x9]"],
    [8, "add x10, x10, x11, lsl 1"],
    [9, "br x9"],
    [10, "str x0, [x20]"],
    [11, "b 0x2000"],
  ] as const
) {
  if (helperGetter(dispatch.with(i, replacement), [2, 1])) {
    throw Error(replacement);
  }
}
for (
  const [i, replacement] of [
    [3, "mov x19, x9"],
    [4, "ldrb w0, [x21]"],
    [5, "blr x10"],
    [6, "stp x1, x0, [x19]"],
    [9, "b 0x4000"],
  ] as const
) {
  if (helperGetter(dispatch, [2, 1], wrapper.with(i, replacement))) {
    throw Error(replacement);
  }
}

const split = ops([
  "and w8, w0, 0xff",
  "cmp w8, 1",
  "b.le 0x1028",
  "mov x1, -0x1e00000000000000",
  "mov w9, 0x6261",
  "mov w10, 0x6463",
  "cmp w8, 2",
  "csel x0, x9, x10, eq",
  "ret",
  "nop",
  "mov x1, -0x1e00000000000000",
  "mov w9, 0x3161",
  "add x10, x9, 1, lsl 12",
  "cmp w8, 0",
  "csel x0, x9, x10, eq",
  "ret",
]);
Object.assign(split[2], { type: "cjmp", jump: 0x1028 });
const evaluate = (code: typeof split) =>
  swiftEnumValues(code, 4, "String", host, "stringHelper");
if (evaluate(split)?.join() !== "a1,aA,ab,cd") throw Error("split result");
if (swiftEnumValues(split, 4, "String", host)) {
  throw Error("missing helper wrapper");
}
for (
  const [i, replacement] of [
    [0, "and w8, w1, 0xff"],
    [1, "cmp w8, 3"],
    [2, "b.gt 0x1028"],
    [8, "stp x0, x1, [x8]"],
    [10, "mov x2, -0x1e00000000000000"],
    [12, "add x10, x9, 1, lsl 8"],
    [15, "b 0x1014"],
  ] as const
) {
  const op = {
    ...split[i],
    opcode: replacement,
    mnemonic: replacement.split(" ")[0],
  };
  if (evaluate(split.with(i, op))) throw Error(replacement);
}
for (const jump of [0x1000, 0x1029, 0x1200]) {
  const wrong = split.slice();
  wrong[2] = Object.assign({ ...wrong[2] }, { jump });
  if (evaluate(wrong)) throw Error("bad split " + jump);
}
