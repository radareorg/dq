import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import {
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
} from "../src/ir/IR.ts";
import {
  ArrayAccessExpr,
  MemberAccessExpr,
  MemExpr,
} from "../src/ast/HighLevelAST.ts";

function assert(ok: boolean, message: string) {
  if (!ok) throw Error(message);
}
const rows: Record<string, unknown> = {
  tuj: [{
    name: "Word",
    fields: [{ name: "byte", type: "char", offset: 0, size: 1 }, {
      name: "i",
      type: "int",
      offset: 0,
      size: 4,
    }, { name: "f", type: "float", offset: 0, size: 4 }],
  }],
  avgj: [
    { addr: 0x20000, name: "points", type: "Point[2]", size: 16 },
    { addr: 1280, name: "pairs", type: "Point[2]", size: 16 },
    { addr: 1536, name: "batch", type: "Batch", size: 20 },
    { addr: 1024, name: "word", type: "Word", size: 4 },
    { addr: 256, name: "point", type: "Point", size: 8 },
    {
      addr: 512,
      name: "values",
      type: "int[4]",
      size: 16,
    },
  ],
  tlj: {
    types: [{ "0x100": "int" }, { "0x300": "Point" }, { "0x30000": "Point" }, {
      "0x30010": "Point",
    }, { "bad": "Point" }],
  },
  "fdj @ 0x30000": { name: "section.1.data", addr: 0x2ffff },
  "isj": [{ name: "origin", flagname: "obj.origin", vaddr: 0x30000 }],
  "fdj @ 0x30010": { name: "obj.origin", addr: 0x30000 },
  "fdj @ 0x300": { name: "linked" },
  tj: { types: [{ type: "int", size: 32 }, { type: "char", size: 8 }] },
  tsj: [{
    name: "Batch",
    fields: [{
      name: "points",
      type: "struct Point",
      offset: 4,
      size: 16,
      array_size: 2,
    }],
  }, {
    name: "Point",
    fields: [{ name: "x", type: "int", offset: 0, size: 4 }, {
      name: "y",
      type: "int",
      offset: 4,
      size: 4,
    }],
  }],
};
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd: (cmd: string) => JSON.stringify(rows[cmd] ?? null),
  }),
);
const mapper = new ExprMapper({
  r2: client,
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
function address(offset: number) {
  return mapper.mapExpr(
    new ConstantExpression(new IRConstant(0x20000 + offset, 64)),
  );
}
assert(
  address(12).toString() === "(&points[1].y)" &&
    address(12).address?.absolute === 0x2000c &&
    address(8).toString() === "(&points[1])",
  "address constants use the declared array and embedded field",
);
assert(
  !address(13).toString().includes(".y"),
  "an interior byte is not the field address",
);
function load(addr: number, bits = 32) {
  return mapper.mapExpr(
    new MemoryExpression(new IRMemoryRef(undefined, addr, undefined, 1, bits)),
  );
}
assert(
  load(256).toString() === "point.x" && load(260).toString() === "point.y",
  "avg overrides tl, including first field",
);
assert(
  mapper.mapExpr(new ConstantExpression(new IRConstant(0x30000, 64)))
        .toString() === "(&origin)" &&
    load(0x30004).toString() === "origin.y" &&
    load(0x30014).toString() === "global_30010.y",
  "linked objects use an exact symbol consistently, never a covering name",
);
assert(load(772).toString() === "linked.y", "type link without avg");
assert(
  !(load(261) instanceof MemberAccessExpr) &&
    !(load(260, 16) instanceof MemberAccessExpr),
  "no crossing or partial field",
);
const partial = load(260, 16);
assert(
  partial instanceof MemExpr && partial.expr.address?.absolute === 260 &&
    partial.typeInfo?.size === 16 && partial.toString().includes("point"),
  "partial field keeps its object, displacement and access width",
);
assert(
  !load(261).toString().includes("point"),
  "crossing the object end cannot claim a field",
);
assert(
  load(524).toString() === "values[3]" &&
    !(load(513) instanceof ArrayAccessExpr) && !client.getGlobalContaining(528),
  "bounded aligned array access",
);
assert(
  load(1024, 8).toString() === "word.byte",
  "one union member matches the width",
);
assert(
  !(load(1024) instanceof MemberAccessExpr),
  "equal-width union alternatives remain ambiguous",
);

for (const source of ["afvxj", "axvj"]) {
  const fn = source === "afvxj" ? "0x400" : "0x500";
  rows["afvj @ " + fn] = [{ name: "old" }, { name: "next" }];
  rows[source + " @ " + fn] = {
    reads: [{ name: "old", addrs: [7, 7, -1] }, {
      name: "missing",
      addrs: [7],
    }],
    writes: [{ name: "next", addrs: [7] }],
  };
  const sites = client.getVariableAccesses(Number(fn));
  const inst = new IRInstruction(7, 8, IROpcode.Assign, []);
  inst.variableAccess = sites.get(7);
  assert(
    sites.size === 1 && inst.variableAccess?.source === source &&
      inst.variableAccess.reads.join() === "old",
    "valid unique site names from " + source,
  );
  mapper.updateContext({
    currentInstruction: inst,
    localVarFacts: ["old", "next"].map((name) => ({
      name,
      kind: "local",
      source: "afvj",
      confidence: "high",
      storage: {
        kind: "stack",
        base: "rbp",
        baseRole: "frame",
        offset: -4,
        width: 32,
      },
    })),
  });
  const mem = new MemoryExpression(
    new IRMemoryRef(new IRRegister("rbp", 64), -4, undefined, 1, 32),
  );
  assert(
    mapper.mapExpr(mem).toString() === "old" &&
      mapper.mapAssignmentTarget(mem).toString() === "next",
    "separate read/write names for a reused slot",
  );
  mem.memref.offset = -8;
  assert(
    mapper.mapExpr(mem).toString() !== "old",
    "site cannot override storage",
  );
}
assert(
  load(1292).toString() === "pairs[1].y" &&
    load(1552).toString() === "batch.points[1].y",
  "arrays of records and nested array fields",
);
assert(
  !(load(1540 + 6) instanceof MemberAccessExpr),
  "no crossing array members",
);
