import { outputResidue } from "../src/analysis/OutputCheck.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

const at: [number, number] = [0x1000, 0x1004];
const v = (name: string) => new VarRefExpr(at, name);
const arch = ArchModel.fromRegisterProfile({
  reg_info: ["x0", "x8", "zf"].map((name, i) => ({
    name,
    size: name === "zf" ? 1 : 64,
    offset: i * 64,
    type_str: name === "zf" ? "flg" : "gpr",
  })),
});

function residue(...body: AstNode[]) {
  return outputResidue(
    new FunctionNode(
      at,
      "probe",
      {
        name: "probe",
        returnType: TypeInfo.integer(64),
        parameters: [{ name: "x0", type: TypeInfo.integer(64) }],
      },
      new BlockNode(at, body),
    ),
    arch,
  );
}
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const leaked = residue(
  new AssignmentNode(at, v("local"), v("zf")),
  new AssignmentNode(at, v("local"), v("x0")),
);
assert(
  "a flag without a definition is reported, a parameter is not",
  [...leaked.machineState].join() === "zf",
);
assert(
  "an assigned register is bound",
  !residue(
    new AssignmentNode(at, v("x8"), new ConstExpr(at, 1)),
    new AssignmentNode(at, v("local"), v("x8")),
  ).machineState.size,
);
const sum = new BinaryExpr(
  at,
  BinaryOperator.Add,
  v("x0"),
  new ConstExpr(at, 1),
);
assert(
  "a sum is not storage",
  residue(new AssignmentNode(at, sum, v("x0"))).invalidStores.has(0x1000),
);

const spin = (condition: ConstructorParameters<typeof IfNode>[1]) =>
  residue(
    new LabelNode(at, labelNameForAddr(0x1000)),
    new IfNode(
      at,
      condition,
      new BlockNode(at, [new GotoNode(at, 0x1000)]),
    ),
    new ExprStmtNode(at, v("x0")),
  ).stuckBranches.size;
assert("a jump back to an unchanged condition is stuck", spin(v("x0")) === 1);
assert(
  "a condition with a call can change",
  spin(new CallExpr(at, "ready", [])) === 0,
);
