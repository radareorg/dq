import { hardwareFromSvd } from "../src/semantics/Hardware.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  BinaryOperator as B,
  FunctionType,
  TypeKind,
} from "../src/ir/IRTypes.ts";
import {
  AssignExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../src/ir/IR.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { ReachingDefsPass } from "../src/passes/ReachingDefsPass.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const svd =
  `<?xml version="1.0"?><device><size>8</size><access>read-write</access><peripherals>
<peripheral><name>TIMER</name><baseAddress>0x5100</baseAddress><registers>
<register><name>CTRL</name><addressOffset>2</addressOffset><fields>
<field><name>ENABLE</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
<field><name>MODE</name><bitRange>[5:3]</bitRange></field>
<field><name>BAD</name><bitOffset>7</bitOffset><bitWidth>2</bitWidth></field>
</fields></register>
<register><name>STATUS</name><addressOffset>3</addressOffset><access>read-only</access></register>
<register><name>WIDE</name><addressOffset>4</addressOffset><size>32</size><fields>
<field><name>TOP</name><lsb>31</lsb><msb>31</msb></field></fields></register>
</registers></peripheral></peripherals></device>`;
const hardware = hardwareFromSvd(svd);
const control = hardware.get(0x5102)!;
assert(
  "SVD resolves device address, inherited size, access and qualified names",
  control.name === "TIMER_CTRL" && control.bits === 8 &&
    control.access === "read-write" &&
    hardware.get(0x5103)?.access === "read-only",
);
assert(
  "field layouts support offsets, ranges and high bits without signed masks",
  control.fields.length === 2 && control.fields[1].mask === 0x38 &&
    hardware.get(0x5104)?.fields[0].mask === 0x80000000,
);
assert(
  "external entities are rejected",
  (() => {
    try {
      hardwareFromSvd("<!DOCTYPE device><device></device>");
    } catch {
      return true;
    }
    return false;
  })(),
);
const duplicate =
  `<register><name>ALIAS</name><addressOffset>2</addressOffset></register>`;
assert(
  "ambiguous aliases remain unnamed even with more than two aliases",
  !hardwareFromSvd(
    svd.replace("</registers>", duplicate + duplicate + "</registers>"),
  ).has(0x5102),
);
let loads = 0;
GlobalConfig.set("hardware.svd", "/tmp/synthetic device.svd");
const client = new Radare2Client(
  new MetadataContext({
    cmd: () => "",
    cmdj: () => ({}),
    fload: () => {
      loads++;
      return svd;
    },
  } as any),
);
assert(
  "SVD file paths use fload and exact access widths",
  client.getHardwareRegisterAt(0x5102, 8)?.name === "TIMER_CTRL" &&
    !client.getHardwareRegisterAt(0x5102, 16) && loads === 1,
);
client.beginInvocation();
client.getHardwareRegisterAt(0x5102, 8);
assert("a new invocation refreshes SVD facts", loads === 2);
GlobalConfig.set("hardware.svd", "");

const range: [number, number] = [0x1000, 0x1002];
const memory = () => {
  const m = new MemExpr(
    range,
    new ConstExpr(range, 0x5102),
    TypeInfo.integer(8, false),
  );
  m.hardwareRegister = control;
  return m;
};
const body = new BlockNode(range, [
  new AssignmentNode(
    range,
    memory(),
    new BinaryExpr(range, B.Or, memory(), new ConstExpr(range, 1)),
  ),
  new AssignmentNode(
    range,
    memory(),
    new BinaryExpr(range, B.And, memory(), new ConstExpr(range, 0xfe)),
  ),
]);
const signature: FunctionType = {
  kind: TypeKind.Function,
  name: "configure",
  returnType: { kind: TypeKind.Primitive, name: "void" },
  parameters: [],
};
const fn = new FunctionNode(range, "configure", signature, body);
const generator = new CCodeGenerator();
const code = generator.generateFunction(fn);
assert(
  "C output names volatile hardware lvalues and field masks",
  code.includes("#define TIMER_CTRL (*(volatile uint8_t *)0x5102)") &&
    code.includes("#define TIMER_CTRL_ENABLE_Msk 0x1u") &&
    code.includes("TIMER_CTRL & ~TIMER_CTRL_ENABLE_Msk") &&
    code.includes("TIMER_CTRL | TIMER_CTRL_ENABLE_Msk"),
);
assert(
  "register definitions do not leak to subsequent functions",
  !generator.generateFunction(
    new FunctionNode(range, "empty", signature, new BlockNode(range)),
  ).includes("TIMER"),
);

const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "R0", reg: "a" }],
  reg_info: [{ name: "a", size: 8, offset: 0, type_str: "gpr" }],
});
const statements = [
  new AssignmentNode(range, new VarRefExpr(range, "a"), memory()),
  new ReturnNode(range, new VarRefExpr(range, "a")),
];
new AstFixup().propagateRegisterTemporaries(statements, arch);
assert(
  "a device read is sampled once instead of substituted into its uses",
  statements.length === 2 &&
    (statements[1] as ReturnNode).expr instanceof VarRefExpr,
);
const unread = [
  new AssignmentNode(range, new VarRefExpr(range, "a"), memory()),
];
new AstFixup().propagateRegisterTemporaries(unread, arch);
assert(
  "an unread device load remains observable in AST cleanup",
  unread.length === 1,
);
const ir = new IRFunction("sample", 0x1000);
const mr = new IRMemoryRef(undefined, 0x5102, undefined, 1, 8);
mr.hardwareRegister = control;
const block = ir.createBlock(0x1000);
block.addInstruction(
  new IRInstruction(
    0x1000,
    0x1002,
    IROpcode.Assign,
    [],
    new AssignExpression(
      new RegisterExpression(new IRRegister("a", 8)),
      new MemoryExpression(mr),
    ),
  ),
);
new DeadCodeElimPass(arch).apply(ir);
assert("DCE preserves an unread device load", block.instructions.length === 1);
new ReachingDefsPass(arch).analyze(ir);
assert(
  "hardware facts survive reaching definitions",
  mr.hardwareRegister === control,
);
