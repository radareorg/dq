import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { IRFunction } from "../src/ir/IR.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import {
  recoverSwiftSlotGetter,
  recoverSwiftWitnessGetter,
} from "../src/semantics/SwiftWitnessGetter.ts";

const pair = ["ldp x9, x0, [x20]", "stp x9, x0, [x8]", "b 0x3000"];
const byte = ["ldrb w9, [x20]", "strb w9, [x8]", "ret"];
function recover({
  code = pair,
  type = "String",
  alias = "",
  requirement = "$ss12IdentifiableP2id2IDQzvgTq",
  next = 0x2000,
  retain = "sym.imp.swift_bridgeObjectRetain",
  sig = {},
  names = [] as string[],
  self = "x20",
  payload = false,
  field = "",
  fieldName = "title",
  offset = 0 as number | null,
  local = false,
  shared = false,
  conflict = false,
  async = false,
  relocation = "$s10Foundation4UUIDVMa",
} = {}) {
  const ir = new IRFunction("sym.func.1000", 0x1000);
  ir.createBlock(ir.addr);
  if (local) ir.entryBlock.endAddr = ir.addr + 4 * code.length;
  ir.callingConvention = { name: "swift", args: [], self, ret: "x0" };
  const fn = new FunctionNode([0x1000, 0x1004], ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    parameters: [],
    returnType: { name: "int" },
  }, new BlockNode([0x1000, 0x1004]));
  fn.swiftWitnesses = field && !shared ? ["A.S"] : ["A.S", "A.T"];
  const host = {
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "PC", reg: "pc" }],
      reg_info: ["pc", "x16"].map((name, i) => ({
        name,
        size: 64,
        offset: i * 64,
        type_str: "gpr",
      })),
    }),
    getRelocNameAt: (slot: number) => slot === 0x5010 ? relocation : undefined,
    getOpsAt: (at: number, n: number) =>
      at === 0x3000
        ? [
          { addr: at, size: 4, type: "lea", esil: "20480,x16,=" },
          { addr: at + 4, size: 4, type: "load", esil: "16,x16,+,[8],x16,=" },
          { addr: at + 8, size: 4, type: "rjmp", esil: "x16,pc,:=" },
        ]
        : (!local && at === 0x1000 ? ["b 0x2000"] : code).slice(0, n).map((
          opcode,
          i,
        ) => ({
          opcode,
          addr: at + 4 * i,
          size: 4,
          mnemonic: opcode.split(" ")[0],
          jump: at === 0x1000 ? next : 0x3000,
          type: opcode.startsWith("b ") ? "jmp" : "other",
        })),
    getFunctionSignature: () => sig,
    getMangledNames: () => names,
    getNameAt: () => retain,
    getClassFacts: () =>
      fn.swiftWitnesses!.map((name) =>
        field
          ? {
            name,
            swiftKind: "struct",
            swiftLayoutConflict: conflict,
            fields: [{
              name: fieldName,
              type: field,
              offset: offset ?? undefined,
            }],
          }
          : ({
            name,
            swiftKind: "enum",
            fields: [{ name: "a" }, {
              name: "b",
              type: payload ? "Int" : undefined,
            }],
          })
      ),
    getSwiftProtocolSlots: () =>
      fn.swiftWitnesses!.map((owner) => ({
        owner,
        protocol: "A.P",
        slot: 1,
        kind: "getter",
        instance: true,
        async,
      })),
    getSwiftWitnesses: () =>
      fn.swiftWitnesses!.map((owner, i) => ({
        owner,
        member: swiftSymbolInfo(requirement)?.path.slice(2).join("."),
        requirement: swiftSymbolInfo(requirement),
        associatedResult: i && alias ? alias : type,
      })),
  } as unknown as Radare2Interface;
  const changed = local
    ? recoverSwiftSlotGetter(fn, ir, host)
    : recoverSwiftWitnessGetter(fn, ir, host);
  if (
    !changed &&
    (fn.signature.returnType.name !== "int" || fn.body.statements.length)
  ) {
    throw Error("changed rejected getter");
  }
  return changed ? new SwiftCodeGenerator().generateFunction(fn) : "";
}
const direct = {
  local: true,
  field: "Swift.Int",
  fieldName: "count",
  offset: 8,
  code: ["ldr x0, [x20, 8]", "ret"],
};
const directBody = recover(direct);
if (
  !directBody.includes("func func_1000(_ value: A.S) -> Int") ||
  !directBody.includes("return value.count")
) throw Error(directBody);
if (
  !recover({
    ...direct,
    code: ["ldrb w0, [x20]", "ret"],
    offset: 0,
    field: "Swift.UInt8",
  }).includes("-> UInt8")
) throw Error("byte getter");
for (
  const bad of [
    { async: true },
    { shared: true },
    { conflict: true },
    { offset: 0 },
    { offset: null, code: ["ldr x0, [x20]", "ret"] },
    { code: ["ldr x0, [x20, 8]!", "ret"] },
    { code: ["ldr x0, [x21, 8]", "ret"] },
    { code: ["ldr w0, [x20, 8]", "ret"] },
    { code: ["ldr x0, [x20, 8]", "bl 0x3000", "ret"] },
    { sig: { ret: "String" } },
    { names: ["_$s1A1aSiyF"] },
  ]
) {
  if (recover({ ...direct, ...bad })) {
    throw Error("unverified local field getter");
  }
}
const address = {
  code: ["ldr x9, [x20]", "str x9, [x8]", "ret"],
  type: "UInt64",
  field: "Swift.UInt64",
  fieldName: "address",
};
const getter = recover(address);
if (
  recover({ ...address, sig: { ret: "UInt64" } }) !== getter ||
  recover({ ...address, sig: { ret: "String" } }) ||
  recover({ ...address, sig: { ret: "UInt64", reflowExactSignature: true } })
) throw Error("witness and prototype agreement");
if (
  !getter.includes("var id: UInt64") || !getter.includes("return self.address")
) {
  throw Error("missing unsigned field " + getter);
}
for (
  const options of [
    { offset: 8 },
    { field: "Swift.Int" },
    { field: "" },
  ]
) {
  const result = recover({ ...address, ...options });
  if (
    !result.includes("UnsafePointer<UInt64>) -> UInt64") ||
    result.includes("self.")
  ) {
    throw Error("unverified field " + result);
  }
}
const stored = recover({ ...address, fieldName: "id" });
if (
  !stored.includes("func func_1000(_ value: A.S) -> UInt64") ||
  !stored.includes("return value.id") || stored.includes("var id:")
) throw Error("stored id would recurse " + stored);
const stream = {
  requirement: "$sSt4next7ElementQzSgyFTq",
  fieldName: "item",
  type: "Int16?",
  field: "Swift.Int16?",
  offset: 2,
  code: [
    "ldrh w9, [x20, 2]",
    "ldrb w10, [x20, 4]",
    "strh w9, [x8]",
    "strb w10, [x8, 2]",
    "ret",
  ],
};
for (const names of [[], ["_$s1A1SVStAASt4next7ElementQzSgyFTW"]]) {
  const body = recover({ ...stream, names });
  if (
    !body.includes("func func_1000(_ value: A.S) -> Int16?") ||
    !body.includes("return value.item")
  ) throw Error("iterator copy " + body);
}
for (
  const [i, op] of [
    [0, "ldrh w8, [x20, 2]"],
    [0, "ldr w9, [x20, 2]"],
    [1, "ldrb w10, [x20, 3]"],
    [1, "ldrb w9, [x20, 4]"],
    [2, "strh w10, [x8]"],
    [3, "strb w9, [x8, 2]"],
    [3, "strb w10, [x8, 4]"],
    [4, "b 0x3000"],
  ] as const
) {
  if (recover({ ...stream, code: stream.code.with(i, op) })) throw Error(op);
}
for (
  const bad of [
    { field: "Swift.Int16" },
    { offset: 0 },
    { offset: null },
    { code: stream.code.slice(0, 3) },
    { shared: true },
    { conflict: true },
    { sig: { ret: "Int16" } },
    { type: "Int16??" },
  ]
) {
  if (recover({ ...stream, ...bad })) throw Error("ambiguous iterator");
}
const packed = recover({
  type: "Int8?",
  field: "Swift.Int8?",
  fieldName: "id",
  code: ["ldrh w9, [x20]", "strh w9, [x8]", "ret"],
});
if (!packed.includes("-> Int8?") || !packed.includes("return value.id")) {
  throw Error("packed optional " + packed);
}
const maybeText = {
  type: "String?",
  field: "Swift.String?",
  fieldName: "id",
  offset: 8,
  code: ["ldr x0, [x20, 0x10]", "ldur q0, [x20, 8]", "str q0, [x8]", pair[2]],
};
const numbers = {
  type: "[Int16]",
  field: "[Swift.Int16]",
  fieldName: "id",
  code: ["ldr x0, [x20]", "str x0, [x8]", pair[2]],
};
for (const example of [numbers, maybeText]) {
  const out = recover(example);
  if (
    !out.includes("-> " + example.type) || !out.includes("return value.id") ||
    recover({ ...example, retain: "sym.imp.swift_release" }) ||
    recover({ ...example, offset: null }) ||
    recover({ ...example, shared: true }) ||
    recover({ ...example, field: "Swift.String" })
  ) throw Error(out);
}
if (
  recover({ ...maybeText, code: maybeText.code.with(0, "ldr x0, [x20, 8]") }) ||
  recover({ ...maybeText, code: maybeText.code.with(2, "str d0, [x8]") }) ||
  recover({ ...numbers, code: numbers.code.with(1, "str x1, [x8]") }) ||
  recover({ ...numbers, field: "[Swift.UInt16]" })
) throw Error("unverified retain");
const endIndex = {
  requirement: "$sSl8endIndex0B0QzvgTq",
  fieldName: "endIndex",
  type: "Int",
  field: "Swift.Int",
  offset: 8,
  code: ["ldr x9, [x20, 8]", "str x9, [x8]", "ret"],
};
const endSymbol = "_$s1A1SVSlAASl8endIndex0B0QzvgTW";
const startSymbol = "_$s1A1SVSlAASl10startIndex0B0QzvgTW";
if (
  !recover(endIndex).includes("return value.endIndex") ||
  !recover({ ...endIndex, names: [endSymbol] }).includes(
    "return value.endIndex",
  ) ||
  !recover({ ...endIndex, fieldName: "limit" }).includes("var endIndex: Int") ||
  recover({ ...endIndex, requirement: "$sSl5countSivgTq" }) ||
  recover({ ...endIndex, requirement: "$sSl5index5after5IndexQzAD_tFTq" })
) throw Error("collection result");
for (const names of [[endSymbol, startSymbol], [startSymbol, endSymbol]]) {
  if (recover({ ...endIndex, names })) {
    throw Error("conflicting getter symbols");
  }
}
const padded = {
  type: "Int16",
  field: "Swift.Int16",
  fieldName: "number",
  offset: 2,
  code: ["ldrh w9, [x20, 2]", "strh w9, [x8]", "ret"],
};
const paddedBody = recover(padded);
if (
  !paddedBody.includes("var id: Int16") ||
  !paddedBody.includes("return self.number")
) throw Error("padded getter " + paddedBody);
for (
  const options of [
    { field: "Swift.UInt16" },
    { offset: null },
    { offset: 0 },
    { shared: true },
    { conflict: true },
    { field: "" },
    { code: ["ldrh w9, [x20, 2]!", ...padded.code.slice(1)] },
  ]
) {
  if (recover({ ...padded, ...options })) throw Error("unverified offset");
}
const secondWord = {
  field: "Swift.String",
  offset: 16,
  code: [
    "ldp x9, x0, [x20, 0x10]",
    ...pair.slice(1),
  ],
};
if (
  !recover(secondWord).includes("return self.title") ||
  recover({ ...secondWord, offset: 8 })
) throw Error("displaced String");
if (
  recover({ ...address, code: ["ldr w9, [x20]", ...address.code.slice(1)] })
) {
  throw Error("truncated UInt64");
}
const string = recover();
if (
  !string.includes("UnsafePointer<String>) -> String") ||
  !string.includes("return value.pointee")
) {
  throw Error("wrong String result " + string);
}
if (!recover({ code: byte, type: "Self" }).includes("<T>(_ value: T) -> T")) {
  throw Error("missing Self identity");
}
if (
  !recover({ code: [byte[0], "str x9, [x8]", "ret"], type: "Int" }).includes(
    "Int(value.pointee)",
  )
) throw Error("tag extension");
if (
  !recover({ code: ["ldrh w3, [x20]", "strh w3, [x8]", "ret"], type: "UInt16" })
    .includes("-> UInt16")
) throw Error("word transfer");
for (
  const [type, suffix, register] of [
    ["Int8", "b", "w9"],
    ["UInt8", "b", "w9"],
    ["Bool", "b", "w0"],
    ["Int16", "h", "w9"],
    ["UInt16", "h", "w9"],
    ["Int32", "", "w9"],
    ["UInt32", "", "w9"],
    ["Int", "", "x9"],
    ["UInt", "", "x9"],
    ["Int64", "", "x9"],
    ["UInt64", "", "x9"],
    ["Float", "", "s0"],
    ["Double", "", "d0"],
    ["CGFloat", "", "d17"],
  ]
) {
  const code = [
    "ldr" + suffix + " " + register + ", [x20]",
    "str" + suffix + " " + register + ", [x8]",
    "ret",
  ];
  const swift = recover({ type, code });
  if (
    !swift.includes("UnsafePointer<" + type + ">) -> " + type) ||
    !swift.includes("return value.pointee")
  ) throw Error(type + ": " + swift);
}
for (const [type, alias] of [["Bool", "Int8"], ["Int8", "Bool"]]) {
  if (recover({ type, alias, code: byte })) throw Error("ambiguous byte");
}
for (
  const [type, load, store] of [
    ["UInt32", "ldr w8, [x20]", "str w8, [x8]"],
    ["UInt32", "ldr w9, [x20]", "str w10, [x8]"],
    ["UInt32", "ldr w9, [x20]", "str w9, [x8, 4]"],
    ["Int32", "ldr s0, [x20]", "str s0, [x8]"],
    ["Float", "ldr w9, [x20]", "str w9, [x8]"],
    ["Float", "ldr d0, [x20]", "str d0, [x8]"],
    ["Double", "ldr d8, [x20]", "str d8, [x8]"],
    ["Bool", "ldrh w0, [x20]", "strh w0, [x8]"],
    ["Int", "ldr x20, [x20]", "str x20, [x8]"],
  ]
) {
  if (recover({ type, code: [load, store, "ret"] })) throw Error(load);
}
for (
  const [reason, bad] of Object.entries({
    different: { alias: "Int" },
    wrongBase: { code: ["ldp x9, x0, [x21]", ...pair.slice(1)] },
    swapped: { code: [pair[0], "stp x0, x9, [x8]", pair[2]] },
    overwrite: { code: ["ldp x8, x0, [x20]", "stp x8, x0, [x8]", pair[2]] },
    sideEffect: { retain: "sym.imp.log" },
    cycle: { next: 0x1000 },
    wrongWidth: { type: "Int", code: byte },
    payload: { type: "Self", code: byte, payload: true },
    receiver: { self: "x21" },
    prototype: { sig: { ret: "void" } },
    exact: { sig: { reflowExactSignature: true } },
    nonWitness: { names: ["_$s1A1aSiyF"] },
  })
) if (recover(bad)) throw Error("unexpected getter for " + reason);
const frame = [
  "stp x20, x19, [sp, -0x20]!",
  "stp x29, x30, [sp, 0x10]",
  "add x29, sp, 0x10",
  "mov x19, x8",
];
const restore = ["ldp x29, x30, [sp, 0x10]", "ldp x20, x19, [sp], 0x20"];
const uuid = {
  type: "UUID",
  code: [
    ...frame,
    "mov x0, 0",
    "bl 0x3000",
    "mov x2, x0",
    "ldur x8, [x0, -8]",
    "ldr x3, [x8, 0x10]",
    "mov x0, x19",
    "mov x1, x20",
    ...restore,
    "br x3",
  ],
  names: ["_$s1A1SVs12IdentifiableAAsADP2id2IDQzvgTWTm"],
};
if (!recover(uuid).includes("UnsafePointer<UUID>) -> UUID")) {
  throw Error("missing UUID copy");
}
if (recover({ ...uuid, relocation: "$s10Foundation4DateVMa" })) {
  throw Error("wrong accessor");
}
for (
  const [i, opcode] of [[3, "mov x19, x7"], [8, "ldr x3, [x8, 0x20]"], [
    10,
    "mov x1, x19",
  ]] as const
) {
  const code = uuid.code.slice();
  code[i] = opcode;
  if (recover({ ...uuid, code })) throw Error("invalid UUID copy " + opcode);
}
const transform = {
  code: [
    ...frame,
    "ldp x0, x1, [x20]",
    "bl 0x3000",
    "stp x0, x1, [x19]",
    ...restore,
    "ret",
  ],
  field: "Swift.String",
  relocation: "$sSS10uppercasedSSyF",
};
const upper = recover(transform);
if (
  !upper.includes("var id: String") ||
  !upper.includes("return self.title.uppercased()")
) throw Error("lost String method " + upper);
if (
  recover({ ...transform, field: "Swift.Int" }) ||
  recover({ ...transform, offset: null }) ||
  recover({ ...transform, relocation: "$sSS5countSivg" })
) throw Error("missing type agreement");
