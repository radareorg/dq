import { TypeInfo } from "../src/ir/IR.ts";
import { IRFunction } from "../src/ir/IR.ts";
import { finishGoValues } from "../src/semantics/GoRecovery.ts";
import {
  goDebugSection,
  GoKind,
  parseGoDebugInfo,
} from "../src/semantics/GoMetadata.ts";
import { inflateZlib } from "../src/utils/Inflate.ts";
import {
  goAggregate,
  goHasAggregate,
  goRegisterLayout,
  goSlots,
  goTypeInfo,
  goValueWords,
} from "../src/semantics/GoABI.ts";
import {
  AbiProjectionExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  CompositeExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { GoCodeGenerator } from "../src/codegen/GoCodeGenerator.ts";
function assert(name: string, condition: boolean) {
  if (!condition) throw new Error(name);
  console.log("PASS " + name);
}
function rejects(name: string, run: () => unknown) {
  let rejected = false;
  try {
    run();
  } catch {
    rejected = true;
  }
  assert(name, rejected);
}
const bytes = (base64: string) =>
  Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const expected = "Go metadata: " + "abc0123456789".repeat(400);
for (
  const [name, data, output] of [
    ["stored", "eAEBCwD0/0dvIG1ldGFkYXRhF1IEGA==", "Go metadata"],
    [
      "fixed",
      "eAFzz1fITS1JTEksSbRSSExKNjA0MjYxNTO3sBzljHJGOaOcUc4oZ5QzyhnljHJGOaOcUc4oZ5QzyhnljHJGOaMcPBwAZMYEbQ==",
      expected,
    ],
    [
      "dynamic",
      "eJztx0kRgDAQADArlVDKUcAAOpbjyfRT/4MDFCS/HC29T487euwpzisPZZzmpa6biIiIiIiIiIiIyE8+ZMYEbQ==",
      expected,
    ],
  ]
) {
  const compressed = bytes(data),
    decoded = inflateZlib(compressed, output.length);
  assert(
    `bounded zlib ${name} block and overlapping matches`,
    new TextDecoder().decode(decoded) === output,
  );
  rejects(
    `${name} output size cannot exceed its declared bound`,
    () => inflateZlib(compressed, output.length - 1),
  );
  const corrupt = compressed.slice();
  corrupt[corrupt.length - 1] ^= 1;
  rejects(
    `${name} checksum is checked`,
    () => inflateZlib(corrupt, output.length),
  );
}
rejects(
  "decompression refuses excessive allocation",
  () =>
    inflateZlib(bytes("eAEBCwD0/0dvIG1ldGFkYXRhF1IEGA=="), 65 * 1024 * 1024),
);
const compressed = bytes("eAEBCwD0/0dvIG1ldGFkYXRhF1IEGA==");
const gnu = new Uint8Array(12 + compressed.length);
gnu.set([90, 76, 73, 66]);
gnu[11] = 11;
gnu.set(compressed, 12);
const elf = new Uint8Array(24 + compressed.length);
elf[0] = 1;
elf[8] = 11;
elf[16] = 1;
elf.set(compressed, 24);
assert(
  "GNU and ELF compressed debug sections share bounded decoding",
  new TextDecoder().decode(goDebugSection(gnu)) === "Go metadata" &&
    new TextDecoder().decode(goDebugSection(elf)) === "Go metadata",
);

// Small independent DWARF 4 unit: Pair, error, and a concrete instance of an abstract function.
const leb = (n: number) => {
  const out: number[] = [];
  do {
    let v = n % 128;
    n = Math.floor(n / 128);
    if (n) v |= 128;
    out.push(v);
  } while (n);
  return out;
};
const uint = (n: number, size: number) =>
  Array.from({ length: size }, (_, i) => Math.floor(n / 2 ** (8 * i)) & 255);
const str = (s: string) => [...new TextEncoder().encode(s), 0];
const abbrev: number[] = [];
const abbreviation = (
  code: number,
  tag: number,
  children: boolean,
  attrs: number[][],
) =>
  abbrev.push(
    ...leb(code),
    ...leb(tag),
    children ? 1 : 0,
    ...attrs.flatMap(([name, form]) => [...leb(name), ...leb(form)]),
    0,
    0,
  );
abbreviation(1, 0x11, true, [[3, 8]]);
abbreviation(2, 0x24, false, [[3, 8], [0x0b, 0x0b], [0x2900, 0x0b], [
  0x2904,
  1,
]]);
abbreviation(3, 0x13, true, [[3, 8], [0x0b, 0x0b], [0x2900, 0x0b], [
  0x2904,
  1,
]]);
abbreviation(4, 0x0d, false, [[3, 8], [0x38, 0x0f], [0x49, 0x13]]);
abbreviation(5, 0x2e, true, [[3, 8]]);
abbreviation(6, 5, false, [[3, 8], [0x49, 0x13], [0x4b, 0x0c]]);
abbreviation(7, 0x2e, true, [[0x31, 0x13], [0x11, 1]]);
abbrev.push(0);
const info: number[] = [0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 8, 1, ...str("fixture")];
const integer = info.length;
info.push(2, ...str("int64"), 8, GoKind.Int64, ...uint(0x40, 8));
const pair = info.length;
info.push(
  3,
  ...str("main.Pair"),
  16,
  GoKind.Struct,
  ...uint(0x80, 8),
  4,
  ...str("A"),
  0,
  ...uint(integer, 4),
  4,
  ...str("B"),
  8,
  ...uint(integer, 4),
  0,
);
const error = info.length;
info.push(3, ...str("error"), 16, GoKind.Interface, ...uint(0xc0, 8), 0);
const abstract = info.length;
info.push(5, ...str("main.checked"), 6, ...str("n"), ...uint(integer, 4), 0, 0);
// Results can be emitted only on the concrete DIE (the optimized AppendText case).
info.push(
  7,
  ...uint(abstract, 4),
  ...uint(0x1000, 8),
  6,
  ...str("~r0"),
  ...uint(pair, 4),
  1,
  6,
  ...str("~r1"),
  ...uint(error, 4),
  1,
  0,
  0,
);
info.splice(0, 4, ...uint(info.length - 4, 4));
const parsed = parseGoDebugInfo(
    new Uint8Array(info),
    new Uint8Array(abbrev),
    0x10000,
  ),
  signature = parsed.functions.get(0x1000)!;
assert(
  "abstract inputs and concrete multiple results are merged",
  signature.parameters.length === 1 && signature.parameters[0].name === "n" &&
    signature.results.map((t) => t.name).join(",") === "main.Pair,error",
);
assert(
  "Go runtime descriptor offsets retain type identity",
  parsed.types.get(0x10080)?.name === "main.Pair",
);
assert(
  "struct and interface results occupy four ABI words",
  goRegisterLayout(signature, 4) && !goRegisterLayout(signature, 3) &&
    goSlots(signature.results[0])?.[1].offset === 8,
);
const r: [number, number] = [1, 2],
  pairType = signature.results[0],
  value = new VarRefExpr(r, "p", goTypeInfo(pairType));
assert(
  "complete struct words recover their original source value",
  goAggregate(pairType, goValueWords(value, pairType), {})
    ?.toString() === "p",
);
const iface = signature.results[1],
  err = new VarRefExpr(r, "err", goTypeInfo(iface));
const words = goValueWords(err, iface);
assert(
  "complete error words recover one interface value",
  goAggregate(iface, words, {}) === err,
);
assert(
  "incomplete aggregate words are rejected",
  goAggregate(iface, words.slice(0, 1), {}) === undefined,
);
assert(
  "nil interfaces depend on the type word",
  new GoCodeGenerator().generateExpression(
    goAggregate(iface, [new ConstExpr(r, 0), new ConstExpr(r, 17)], {})!,
  ) === "nil",
);
const pointer = { name: "*main.Failure", size: 8, kind: GoKind.Pointer };
for (const size of [4, 8]) {
  const bits = size * 8;
  const ptr = goTypeInfo({ ...pointer, size });
  assert(
    "target word widths " + bits,
    ptr.isPointer && ptr.size === bits &&
      goTypeInfo({ name: "int", size, kind: GoKind.Int }).name ===
        "int" + bits + "_t" &&
      goTypeInfo({ name: "uint", size, kind: GoKind.Uint }).name ===
        "uint" + bits + "_t" &&
      goTypeInfo({ name: "uintptr", size, kind: GoKind.Uintptr }).size === bits,
  );
}
const typedNil = goAggregate(iface, [
  new ConstExpr(r, 0x20000),
  new ConstExpr(r, 0),
], { readBytes: () => uint(0x30000, 8), getGoTypeAt: () => pointer })!;
assert(
  "typed-nil errors retain a non-nil interface type",
  new GoCodeGenerator().generateExpression(typedNil).includes(
    "(*main.Failure)(nil)",
  ),
);
const stringType = { name: "string", kind: GoKind.String, size: 16 };
for (const type of [iface, pairType, stringType]) {
  const sources = [
    new VarRefExpr(r, "same", goTypeInfo(type)),
    new VarRefExpr([3, 4], "same", goTypeInfo(type)),
  ];
  for (const source of sources) {
    const other = sources.find((v) => v !== source)!;
    const parts = goValueWords(source, type);
    const mixed = [parts[0], goValueWords(other, type)[1]];
    const result = goAggregate(type, mixed, {});
    assert(
      `same spelling cannot join ${type.name} from different definitions`,
      result instanceof CompositeExpr || result instanceof CallExpr,
    );
    assert(
      `the complete ${type.name} still recovers its source`,
      goAggregate(type, parts, {}) === source,
    );
    if (type === stringType) {
      const finish = (args: typeof parts) => {
        const ret = new ReturnNode(r, new CallExpr(r, "unsafe.String", args));
        const fn = new FunctionNode(r, "f", {
          name: "f",
          parameters: [],
          returnType: new TypeInfo("string", 0),
        }, new BlockNode(r, [ret]));
        finishGoValues(fn, new IRFunction("f", 1));
        return ret.expr;
      };
      assert(
        "final string recovery requires the same source",
        finish(mixed) instanceof CallExpr && finish(parts) === source,
      );
    }
  }
}
const wrongKind = new AbiProjectionExpr(
  r,
  err,
  1,
  iface.name,
  undefined,
  "string",
);
assert(
  "a string length cannot replace interface data",
  goAggregate(iface, [words[0], wrongKind], {}) !== err,
);
const mismatched = [
  words[0],
  new AbiProjectionExpr(
    r,
    new VarRefExpr(r, "other", goTypeInfo(iface)),
    1,
    "interface:error",
  ),
];
assert(
  "error words from different calls are never joined",
  goAggregate(iface, mismatched, {}) !== err,
);
rejects(
  "truncated DWARF cannot supply a signature",
  () =>
    parseGoDebugInfo(new Uint8Array(info.slice(0, -2)), new Uint8Array(abbrev)),
);

const single = {
  name: "main.Single",
  size: 8,
  kind: GoKind.Struct,
  fields: [{
    name: "N",
    offset: 0,
    type: { name: "int64", size: 8, kind: GoKind.Int64 },
  }],
};
assert(
  "one-register structs retain their source aggregate identity",
  goHasAggregate({ name: "main.wrap", parameters: [], results: [single] }) &&
    goSlots(single)?.length === 1,
);
assert(
  "header kinds require the complete ABI header size",
  goSlots({ name: "string", kind: GoKind.String, size: 8 }) === undefined &&
    goSlots({ name: "[]byte", kind: GoKind.Slice, size: 16 }) === undefined,
);

for (const name of ["[]uint8", "[]uint32"]) {
  const type = { name, kind: GoKind.Slice, size: 24 };
  const b = new VarRefExpr(r, "b", goTypeInfo(type));
  const [data, len, cap] = goValueWords(b, type);
  const other = goValueWords(new VarRefExpr(r, "b", b.typeInfo), type);
  const n = new VarRefExpr(r, "n", new TypeInfo("int", 64));
  const prefix = goAggregate(type, [data, n, cap], {});
  assert(
    "preserve backing storage for a changed length",
    prefix instanceof CallExpr && prefix.args[0] === b && prefix.args[1] === n,
  );
  const mixed = goAggregate(type, [data, n, other[2]], {});
  assert(
    "a different capacity cannot prove a prefix slice",
    mixed instanceof CallExpr && mixed.args[0] !== b,
  );
  for (const size of [len, cap, other[1]]) {
    const span = new CallExpr(r, "unsafe.Slice", [
      new CastExpr(r, TypeInfo.pointer(new TypeInfo("byte", 8)), data),
      size,
    ]);
    for (const op of ["clear", "copy", "escape"]) {
      const call = new CallExpr(r, op, op === "copy" ? [span, b] : [span]);
      const fn = new FunctionNode(r, "f", {
        name: "f",
        parameters: [],
        returnType: new TypeInfo("void", 0),
      }, new BlockNode(r, [new ReturnNode(r, call)]));
      finishGoValues(fn, new IRFunction("f", 1));
      assert(
        op + " recovers only corresponding byte slice lengths",
        call.args[0] ===
          (name === "[]uint8" && size === len && op !== "escape" ? b : span),
      );
    }
  }
}
