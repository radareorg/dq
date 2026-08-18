// test/ast-fixup-test.ts
// Focused tests for non-semantic AST fixups.

import {
  AssignmentNode,
  AstKind,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const fixup = new AstFixup();
const stmts: any[] = [];
fixup.ensureReturn(stmts, 0x200);
const synthetic = stmts[0] as ReturnNode;
assert("ensureReturn inserts a return", synthetic.kind === AstKind.Return);
assert(
  "ensureReturn marks synthetic return",
  synthetic.annotation === "synthetic low-confidence default return" &&
    (synthetic as any).synthetic === true &&
    (synthetic as any).confidence === "low" &&
    (synthetic as any).provenance.includes("synthetic-default-return"),
);

const bareReturn = new ReturnNode([0x300, 0x304]);
new PrologueEpilogueFilter().fixReturnExpression([bareReturn]);
assert(
  "return fixup marks defaulted return expression",
  bareReturn.expr instanceof ConstExpr &&
    bareReturn.annotation === "synthetic low-confidence default return" &&
    (bareReturn as any).synthetic === true,
);

const conditionalArg = new ConditionalExpr(
  [0x400, 0x404],
  new BinaryExpr(
    [0x400, 0x404],
    BinaryOperator.Gt,
    new VarRefExpr([0, 0], "argc"),
    new ConstExpr([0, 0], 1),
  ),
  new VarRefExpr([0, 0], "argv[1]"),
  new ConstExpr([0, 0], "World"),
);
const call = new CallExpr([0x400, 0x404], "printf", [
  conditionalArg,
  new VarRefExpr([0, 0], "arg"),
]);
const callStmt = new ExprStmtNode([0x400, 0x404], call);
const callStmts: any[] = [callStmt];

fixup.ensureLocalDeclarations(callStmts, new Map());
assert(
  "ast fixups do not rewrite conditional call arguments",
  callStmts[0] === callStmt &&
    call.args.length === 2 &&
    call.args[0] === conditionalArg &&
    call.args[1] instanceof VarRefExpr,
);

const parameterRef = new ExprStmtNode(
  [0, 1],
  new CallExpr([0, 1], "puts", [new VarRefExpr([0, 0], "s")]),
);
const parameterLocals = new Map([["frame:rbp:8", "s"]]);
const parameterStmts: any[] = [parameterRef];
fixup.ensureLocalDeclarations(
  parameterStmts,
  parameterLocals,
  undefined,
  new Set(["s"]),
);
assert(
  "local declarations never duplicate function parameters",
  parameterStmts.length === 1 && parameterStmts[0] === parameterRef,
);

const registerStmts: any[] = [
  new AssignmentNode(
    [0x500, 0x504],
    new VarRefExpr([0, 0], "x9", TypeInfo.integer(64)),
    new ConstExpr([0, 0], 1),
  ),
  new ReturnNode([0x504, 0x508], new VarRefExpr([0, 0], "x9")),
];
const registerArch = ArchModel.fromRegisterProfile({
  alias_info: [],
  reg_info: [{ name: "x9", size: 64, offset: 0 }],
});
fixup.ensureRegisterDeclarations(registerStmts, new Set(), registerArch);
assert(
  "surviving register temporaries are declared",
  registerStmts[0].kind === AstKind.VariableDecl &&
    registerStmts[0].name === "x9" &&
    registerStmts[0].typeDesc.name === "int64_t",
);
