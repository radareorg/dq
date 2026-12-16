import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { swiftWitnesses } from "../src/r2/SwiftWitnesses.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { Logger } from "../src/utils/Logger.ts";
import { decompileFunction } from "../src/engine/Decompiler.ts";
import {
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { Structurer } from "../src/analysis/Structurer.ts";
import { SwiftCodeGenerator } from "../src/codegen/SwiftCodeGenerator.ts";
import { IRFunction, IRInstruction, IROpcode, TypeInfo } from "../src/ir/IR.ts";

Logger.setLevel("error");
function check(ok: unknown, what: string) {
  if (!ok) throw Error(what);
}

// Both the table and the implementation use signed backwards references.
// Protocol and requirement imports point forwards through relocation slots.
const bytes = new Uint8Array(0x500);
const view = new DataView(bytes.buffer);
function word(at: number, value: number) {
  view.setInt32(at, value, true);
}
const sections = [
  { name: "0.__TEXT.__text", vaddr: 0x100, size: 0x80 },
  { name: "1.__TEXT.__const", vaddr: 0x200, size: 0x100 },
  { name: "2.__TEXT.__swift5_proto", vaddr: 0x300, size: 8 },
];
const classes = ["A.S", "A.T"].map((classname, i) => ({
  classname,
  addr: 0x280 + i * 4,
  lang: "swift",
}));
const imports = new Map([
  [0x400, "_$sSQMp"],
  [0x408, "_$sSQ2eeoiySbx_xtFZTq"],
]);
function descriptor(i: number, impl: number) {
  const at = 0x200 + i * 0x20, slot = 0x300 + i * 4;
  word(slot, at - slot);
  word(at, 0x401 - at);
  word(at + 4, classes[i].addr - (at + 4));
  word(at + 12, 0x30000);
  word(at + 16, 1);
  word(at + 20, 0x409 - (at + 20));
  word(at + 24, impl - (at + 24));
}
descriptor(0, 0x100);
descriptor(1, 0x110);
const read = (at: number, n: number) => bytes.subarray(at, at + n);
const scan = () =>
  swiftWitnesses(sections, () => classes, read, (at) => imports.get(at));
const first = scan().get(0x100)?.[0];
check(
  first?.member === "==" && first.owner === "A.S" &&
    first.requirement.result === "Bool",
  "wrong requirement",
);
check(
  !swiftWitnesses(sections.slice(1), () => classes, read, () => undefined).size,
  "missing code section",
);
check(
  !swiftWitnesses(
    sections,
    () => classes,
    (at, n) => read(at, n - 1),
    (at) => imports.get(at),
  ).size,
  "truncated table",
);
check(
  !swiftWitnesses(
    sections,
    () => classes,
    (at, n) => read(at, at === 0x200 ? n - 1 : n),
    (at) => imports.get(at),
  ).size,
  "truncated data",
);
for (
  const [at, n] of [
    [0x300, -255], // unaligned
    [0x200, 0x200], // direct protocol
    [0x204, 0], // missing type
    [0x20c, 0x30100], // conditional requirements
    [0x210, 0x7fffffff], // oversized list
    [0x214, 0], // missing method descriptor
    [0x218, 0x80 - 0x218], // outside code
  ]
) {
  word(at, n);
  check(!scan().has(0x100), "bad field at " + at);
  descriptor(0, 0x100);
}
imports.set(0x400, "$sSHMp");
check(!scan().size, "mismatched protocol");
imports.set(0x400, "$sSQMp");
descriptor(1, 0x100);
check(scan().get(0x100)?.length === 2, "lost alias");
word(0x234, 0);
check(!scan().has(0x100), "incomplete aliases");
descriptor(1, 0x110);

let reads = 0;
const context = new MetadataContext({
  cmd(command: string) {
    if (command === "iSj") return JSON.stringify(sections);
    if (command === "icj") return JSON.stringify(classes);
    if (command === "irj") {
      return JSON.stringify(
        [...imports].map(([vaddr, name]) => ({ vaddr, name })),
      );
    }
    const m = command.match(/^p8 (\d+) @ (0x[\da-f]+)$/);
    if (m) {
      reads++;
      return [...read(Number(m[2]), Number(m[1]))].map((b) =>
        b.toString(16).padStart(2, "0")
      ).join("");
    }
    return "[]";
  },
} as any);
const client = new Radare2Client(context);
context.beginInvocation();
const before = client.getSwiftWitnesses(0x100);
check(
  before.length === 1 && client.getSwiftWitnesses(0x110).length === 1 &&
    reads === 2,
  "repeated transport",
);
context.beginInvocation();
check(
  client.getSwiftWitnesses(0x100) === before && reads === 4,
  "unchanged bytes should reuse index",
);
descriptor(1, 0x100);
context.beginInvocation();
check(
  client.getSwiftWitnesses(0x100).length === 2 &&
    !client.getSwiftWitnesses(0x110).length,
  "stale index",
);

function render(name: string, ret?: TypeInfo, mangled?: string) {
  const fn = new IRFunction(name, 0x100, ret);
  fn.addInstruction(new IRInstruction(0x100, 0x104, IROpcode.Ret), 0x100);
  const node = new Structurer({
    getMangledName: () => mangled,
    getSwiftWitnesses: () => scan().get(0x100),
  } as any).structure(fn);
  return new SwiftCodeGenerator().generateFunction(node);
}
GlobalConfig.set("lang", "swift");
const shared = render("sym.func.100");
check(
  shared.includes("2 protocol witnesses") &&
    shared.includes("func func_100() -> Bool") &&
    !shared.includes("extension "),
  "shared owner",
);
descriptor(1, 0x110);
const unique = render("fcn.00000100");
check(
  unique.includes("extension A.S") &&
    unique.includes("static func ==() -> Bool"),
  "unique owner",
);
check(!render("renamed").includes("Witness for"), "renamed symbol");
check(
  !render("sym.func.100", undefined, "_$s1A1aSiyF").includes("Witness for"),
  "existing symbol",
);
check(
  !render("sym.func.100", TypeInfo.integer(64)).includes("-> Bool"),
  "explicit return",
);
// The engine used to normalize Boolean selects only on the symbol path.
// Model the structured output of an ARM64 equality select at the AST hook.
function selected(ret?: TypeInfo, lang = "swift") {
  const fn = new IRFunction("sym.func.100", 0x100, ret);
  fn.addInstruction(new IRInstruction(0x100, 0x104, IROpcode.Ret), 0x100);
  const result = decompileFunction(fn, client, lang, {
    ast({ ast }) {
      const r = ast.addrRange;
      const eq = new BinaryExpr(
        r,
        BinaryOperator.Eq,
        new VarRefExpr(r, "a"),
        new VarRefExpr(r, "b"),
      );
      ast.body.statements = [
        new ReturnNode(
          r,
          new ConditionalExpr(r, eq, new ConstExpr(r, 1), new ConstExpr(r, 0)),
        ),
      ];
    },
  });
  if (lang === "c") {
    check(!result.ast.swiftWitnesses, "Swift witness in explicit C");
  }
  return result.renderer.generateFunction(result.ast);
}
check(
  selected().includes("return (a == b)"),
  "witness returned an integer select",
);
check(
  selected(TypeInfo.integer(32)).includes("? 1 : 0"),
  "integer return changed",
);
selected(undefined, "c");
GlobalConfig.set("lang", "c");
check(!render("sym.func.100").includes("Witness for"), "non-Swift backend");
check(
  selected().includes("return (a == b)"),
  "explicit Swift language ignored",
);
