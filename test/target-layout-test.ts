import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  ArrayAccessExpr,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  IRMemoryRef,
  IRRegister,
  MemoryExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { rewriteTypedMemoryAccess } from "../src/structurer/TypedMemoryAccess.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";

function check(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log("PASS " + name);
}

function client(pointer: number, long?: number) {
  const commands: string[] = [];
  const data = new Map([
    [
      "tj",
      JSON.stringify({
        types: [
          { type: "void *", size: pointer },
          { type: "long", size: long },
          { type: "broken", size: 1.5 },
        ],
      }),
    ],
    [
      "tsj",
      JSON.stringify([{
        name: "Listed",
        fields: [{ name: "ptr", type: "void *", offset: 0, size: 4 }],
      }]),
    ],
    ["tej", "{}"],
    [
      "k anal/types/*",
      [
        "struct.Record=next,count,words",
        "struct.Record.next=struct Record *,0,0",
        `struct.Record.count=unsigned long int,${pointer / 8},0`,
        `struct.Record.words=size_t,${pointer / 4},2`,
        "struct.Outer=items",
        "struct.Outer.items=struct Record,0,2",
        "struct.Incomplete=first,last",
        "struct.Incomplete.first=int,0,0",
        "struct.Incomplete.last=UnknownType,4,0",
        "struct.Wrapper=inner",
        "struct.Wrapper.inner=struct Listed,0,2",
        "struct.Listed=ptr",
        "struct.Listed.ptr=void *,0,0",
      ].join("\n"),
    ],
  ]);
  const r2 = new Radare2Client(
    new MetadataContext({
      cmd(command: string) {
        commands.push(command);
        return data.get(command) ?? "";
      },
      fload: () => "",
    }),
  );
  return { r2, commands };
}

const range: [number, number] = [0, 4];
function indexed(
  r2: Radare2Client,
  type: string,
  bits: number,
  scale?: number,
) {
  const pointer = new VarRefExpr(range, "items", r2.parseCType(type));
  const displacement = scale === undefined
    ? new ConstExpr(range, 8)
    : new BinaryExpr(
      range,
      BinaryOperator.Mul,
      new VarRefExpr(range, "i"),
      new ConstExpr(range, scale),
    );
  const load = new MemExpr(
    range,
    new BinaryExpr(range, BinaryOperator.Add, pointer, displacement),
    TypeInfo.integer(bits),
  );
  const ret = new ReturnNode(range, load);
  rewriteTypedMemoryAccess(
    new BlockNode(range, [ret]),
    r2.getStructLayouts(),
    r2.getBaseTypeSizes(),
  );
  return ret.expr;
}

for (const [pointer, long] of [[32, 32], [64, 32], [64, 64]]) {
  const { r2, commands } = client(pointer, long);
  for (
    const [name, bits] of [["long", long], ["char *", pointer], [
      "size_t",
      pointer,
    ]] as const
  ) {
    const type = name + " *";
    check(
      `${bits}-bit ${name} vector uses the same fixed and scaled stride`,
      indexed(r2, type, bits)?.toString() === `items[${64 / bits}]` &&
        indexed(r2, type, bits, bits / 8)?.toString() === "items[i]",
    );
    check(
      "mismatched accesses and scales stay raw",
      indexed(r2, type, bits / 2) instanceof MemExpr &&
        indexed(r2, type, bits, bits / 4) instanceof MemExpr,
    );
    const arch = ArchModel.fromRegisterProfile({
      alias_info: [{ role_str: "SP", reg: "stack" }],
      reg_info: [{ name: "stack", size: pointer }],
    });
    const mapper = new ExprMapper({
      arch,
      r2,
      currentInsts: [],
      getArgRegisters: () => [],
      localVarMap: new StackSlotNameMap(arch),
      localVarFacts: [{
        name: "items",
        type: new TypeInfo(name + "[8]", bits * 8),
        kind: "local",
        confidence: "high",
        source: "afvj",
        storage: { kind: "stack", baseRole: "stack", base: "stack", offset: 0 },
      }],
    });
    const read = mapper.mapExpr(
      new MemoryExpression(
        new IRMemoryRef(
          new IRRegister("stack", pointer),
          8,
          undefined,
          1,
          bits,
        ),
      ),
    );
    check(
      "a stack array uses the same target stride",
      read instanceof ArrayAccessExpr &&
        read.toString() === `items[${64 / bits}]`,
    );
  }
  const fields = r2.getStructLayouts().get("Record")!;
  check(
    `type store uses ${pointer}-bit pointers and ${long}-bit long`,
    fields[0].size === pointer / 8 && fields[1].size === long / 8 &&
      fields[2].size === pointer / 4,
  );
  check(
    "named and embedded arrays agree on the complete record size",
    r2.parseCType("Record")?.size === pointer * 4 &&
      r2.parseCType("Outer")?.size === pointer * 8,
  );
  check(
    "explicit tsj field widths win",
    r2.getStructLayouts().get("Listed")?.[0].size === 4 &&
      r2.parseCType("Wrapper")?.size === 64,
  );
  check(
    "missing fields cannot prove a partial stride",
    r2.parseCType("Incomplete")?.size === 0,
  );
  check(
    "invalid widths cannot enter the base type table",
    !r2.getBaseTypeSizes().has("broken"),
  );
  check(
    "one decode per command",
    ["tj", "tsj", "k anal/types/*"].every((key) =>
      commands.filter((cmd) => cmd === key).length === 1
    ),
  );
}
const missing = client(64).r2;
check(
  "a missing long width cannot prove a nested layout",
  missing.parseCType("Record")?.size === 0 &&
    missing.parseCType("Outer")?.size === 0,
);
check(
  "an unknown element width does not license a subscript",
  indexed(missing, "long *", 64) instanceof MemExpr,
);
