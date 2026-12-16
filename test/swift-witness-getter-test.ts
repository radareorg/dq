import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { IRFunction } from "../src/ir/IR.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import type { Radare2Interface } from "../src/r2/RadareInterface.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftWitnessGetter } from "../src/semantics/SwiftWitnessGetter.ts";

const pair = ["ldp x9, x0, [x20]", "stp x9, x0, [x8]", "b 0x3000"];
const byte = ["ldrb w9, [x20]", "strb w9, [x8]", "ret"];
function recover({
  code = pair,
  type = "String",
  alias = "",
  next = 0x2000,
  retain = "sym.imp.swift_bridgeObjectRetain",
  sig = {},
  names = [] as string[],
  self = "x20",
  payload = false,
} = {}) {
  const ir = new IRFunction("sym.func.1000", 0x1000);
  ir.createBlock(ir.addr);
  ir.callingConvention = { name: "swift", args: [], self, ret: "x0" };
  const fn = new FunctionNode([0x1000, 0x1004], ir.name, {
    name: ir.name,
    kind: TypeKind.Function,
    parameters: [],
    returnType: { name: "int" },
  }, new BlockNode([0x1000, 0x1004]));
  fn.swiftWitnesses = ["A.S", "A.T"];
  const host = {
    getOpsAt: (at: number) =>
      (at === 0x1000 ? ["b 0x2000"] : code).map((opcode, i) => ({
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
      fn.swiftWitnesses!.map((name) => ({
        name,
        swiftKind: "enum",
        fields: [{ name: "a" }, {
          name: "b",
          type: payload ? "Int" : undefined,
        }],
      })),
    getSwiftWitnesses: () =>
      fn.swiftWitnesses!.map((owner, i) => ({
        owner,
        member: "id.getter",
        requirement: swiftSymbolInfo("$ss12IdentifiableP2id2IDQzvgTq"),
        associatedResult: i && alias ? alias : type,
      })),
  } as unknown as Radare2Interface;
  const changed = recoverSwiftWitnessGetter(fn, ir, host);
  if (
    !changed &&
    (fn.signature.returnType.name !== "int" || fn.body.statements.length)
  ) {
    throw Error("changed rejected getter");
  }
  return changed ? new SwiftCodeGenerator().generateFunction(fn) : "";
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
