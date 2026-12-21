// Regression coverage for the ESIL lift completeness contract and its AST
// boundary. Unsupported semantics must remain visible, while conditional
// effects must retain both branches.

import { EsilParser } from "../src/r2/esil.ts";
import {
  AssignExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnknownEffectExpression,
} from "../src/ir/IR.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { InstructionMapper } from "../src/structurer/InstructionMapper.ts";
import { CallArgRecovery } from "../src/structurer/CallArgRecovery.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { DeadCodeElimPass } from "../src/passes/DeadCodeElimPass.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { countAst, walkAst } from "../src/ast/AstTraversal.ts";
import { AstFixup } from "../src/structurer/AstFixup.ts";
import { Structurer } from "../src/analysis/Structurer.ts";

const arch = ArchModel.fromRegisterProfile({
  alias_info: [{ role_str: "R0", reg: "x0" }],
  reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }],
});

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const parser = new EsilParser();
const callArgRecovery = new CallArgRecovery();
const currentInsts: IRInstruction[] = [];
const exprMapper = new ExprMapper({
  currentInsts,
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => callArgRecovery.getArgRegisters(),
});
const mapper = new InstructionMapper({
  currentInsts,
  exprMapper,
  callArgRecovery,
});

const conditionalExpr = parser.parse(
  "zf,?{,1,rax,=,}{,2,rax,=,}",
);
const conditionalInst = new IRInstruction(
  0x1000,
  0x1004,
  IROpcode.CJmp,
  [],
  conditionalExpr,
);
currentInsts.push(conditionalInst);
const conditionalStmt = mapper.mapInstruction(conditionalInst);
assert(
  "conditional ESIL maps to an if with both effect branches",
  conditionalExpr instanceof ConditionalEffectExpression &&
    conditionalStmt instanceof IfNode &&
    conditionalStmt.thenBlock.statements[0] instanceof AssignmentNode &&
    conditionalStmt.elseBlock?.statements[0] instanceof AssignmentNode,
);

const cilBranch = new IRInstruction(
  0x1004,
  0x1006,
  IROpcode.CJmp,
  [],
  parser.parse("8,sp,+="),
);
cilBranch.jump = 0x1100;
cilBranch.sourceCondition = new BinaryExpr(
  [0x1004, 0x1006],
  BinaryOperator.Ne,
  new VarRefExpr([0x1004, 0x1006], "l0"),
  new ConstExpr([0x1004, 0x1006], 0),
);
currentInsts.push(cilBranch);
const cilStmt = mapper.mapInstruction(cilBranch) as IfNode;
assert(
  "CIL conditions survive the trailing evaluation-stack pop",
  cilStmt instanceof IfNode &&
    cilStmt.thenBlock instanceof BlockNode &&
    cilStmt.thenBlock.statements[0] instanceof GotoNode &&
    (cilStmt.thenBlock.statements[0] as GotoNode).target === 0x1100,
);

const unknownLift = parser.liftAll("1,rax,=,0,GOTO");
const unknownInst = new IRInstruction(
  0x1004,
  0x1008,
  IROpcode.Invalid,
  [],
  unknownLift.effects[0],
);
currentInsts.push(unknownInst);
const unknownStmt = mapper.mapInstruction(unknownInst);
assert(
  "unknown machine effect remains a visible pseudo-call in the AST",
  unknownLift.effects[0] instanceof UnknownEffectExpression &&
    unknownStmt instanceof ExprStmtNode &&
    unknownStmt.expr instanceof CallExpr &&
    unknownStmt.expr.func === "__reflow_unknown_effect" &&
    unknownStmt.expr.args[0]?.toString().includes("GOTO") === true,
);

for (const opcode of [IROpcode.Call, IROpcode.Ret, IROpcode.CJmp]) {
  const unknown = new IRInstruction(
    0x1100,
    0x1104,
    opcode,
    [],
    new UnknownEffectExpression("unproven transfer", ["SETJT"]),
  );
  const statement = mapper.mapInstruction(unknown);
  assert(
    `opaque ${opcode} semantics survive opcode-specific dispatch`,
    statement instanceof ExprStmtNode && statement.expr instanceof CallExpr &&
      statement.expr.callKind === "opaque-effect" &&
      statement.expr.typeInfo?.name === "void",
  );
}

{
  const instruction = new IRInstruction(0x1110, 0x1114, IROpcode.Ret);
  instruction.exprs = [
    new AssignExpression(
      new RegisterExpression(new IRRegister("x0", 64)),
      new ConstantExpression(new IRConstant(9, 64)),
    ),
    new UnknownEffectExpression("partial custom lift", []),
  ];
  instruction.expr = instruction.exprs[1];
  const statements = mapper.mapInstructionStmts(instruction);
  assert(
    "ordered partial effects retain their opaque transfer barrier",
    statements.length === 2 && statements[0] instanceof AssignmentNode &&
      statements[1] instanceof ExprStmtNode &&
      statements[1].expr instanceof CallExpr &&
      statements[1].expr.callKind === "opaque-effect",
  );
}

{
  const filter = new PrologueEpilogueFilter(arch);
  const effect = mapper.mapInstruction(unknownInst)!;
  const declaration = new VariableDeclNode(
    [0x1010, 0x1014],
    "saved",
    new TypeInfo("int64_t", 0),
    new VarRefExpr([0x1010, 0x1014], "x0"),
  );
  const statements = [effect, declaration];
  filter.foldCallResultsIntoAssignments(statements);
  assert(
    "unknown effects are not invented ABI return values in declarations",
    statements[0] === effect && declaration.initializer instanceof VarRefExpr,
  );
}

{
  const filter = new PrologueEpilogueFilter(arch);
  const effect = mapper.mapInstruction(unknownInst)!;
  const returned = new ReturnNode(
    [0x1020, 0x1024],
    new MemExpr(
      [0x1020, 0x1024],
      new VarRefExpr([0x1020, 0x1024], "x0"),
    ),
  );
  const statements = [effect, returned];
  filter.foldReturnRegisterUses(statements);
  assert(
    "unknown effects stay standalone instead of becoming memory addresses",
    statements[0] === effect && returned.expr instanceof MemExpr &&
      returned.expr.expr instanceof VarRefExpr &&
      countAst(statements, (node) => node instanceof CallExpr) === 1,
  );
}

{
  const effect = mapper.mapInstruction(unknownInst)!;
  const filter = new PrologueEpilogueFilter(arch);
  const definition = new AssignmentNode(
    [0x1000, 0x1004],
    new VarRefExpr([0x1000, 0x1004], "x0"),
    new ConstExpr([0x1000, 0x1004], 42),
  );
  const statements = [definition, effect];
  filter.removeCallConsumedArgAssignments(statements, () => 0);
  const uses = [
    definition,
    new ExprStmtNode(
      [0x1004, 0x1008],
      new CallExpr([0x1004, 0x1008], "use", [
        definition.value as ConstExpr,
        definition.target as VarRefExpr,
      ]),
    ),
  ];
  filter.removeCallConsumedArgAssignments(uses, () => 0);
  assert(
    "a matching first literal does not kill a later register argument",
    uses.includes(definition),
  );
  new AstFixup().propagateRegisterTemporaries(statements, arch);
  const reduced = filter.reduceToMeaningful(filter.filter(statements));
  filter.eliminateDeadCode(reduced);
  assert(
    "opaque effects retain register setup that their unmodeled semantics may read",
    reduced.includes(definition) && reduced.includes(effect),
  );
}

{
  const effect = mapper.mapInstruction(unknownInst)!;
  const returned = new ReturnNode(
    [0x1020, 0x1024],
    new VarRefExpr([0, 0], "x0"),
  );
  const definition = new AssignmentNode(
    [0x1000, 0x1004],
    new VarRefExpr([0, 0], "x0"),
    new ConstExpr([0, 0], 42),
  );
  new AstFixup().propagateRegisterTemporaries(
    [definition, effect, returned],
    arch,
  );
  assert(
    "opaque effects kill cached register values",
    returned.expr instanceof VarRefExpr && returned.expr.name === "x0",
  );
  new AstFixup().renameInputRegisters(
    [effect, returned],
    [{ name: "argument", storage: "x0" }],
    arch,
  );
  assert(
    "reads after opaque effects do not regain entry-parameter names",
    returned.expr instanceof VarRefExpr && returned.expr.name === "x0",
  );
}

{
  const effect = mapper.mapInstruction(unknownInst)!;
  const call = new CallExpr(effect.addrRange, "real_call", []);
  const returned = new ReturnNode([0x1020, 0x1024], call);
  const statements = [effect, returned];
  const filter = new PrologueEpilogueFilter(arch);
  filter.foldReturnRegisterUses(statements);
  filter.removeCallsConsumedByLaterExpressions(statements);
  assert(
    "unknown effects cannot be removed by another call sharing its source range",
    statements[0] === effect,
  );
}

{
  const filter = new PrologueEpilogueFilter(arch);
  const producer = new ExprStmtNode(
    [0x1000, 0x1004],
    new CallExpr(
      [0x1000, 0x1004],
      "original",
      [],
      TypeInfo.integer(64),
    ),
  );
  const effect = mapper.mapInstruction(unknownInst)!;
  const returned = new ReturnNode(
    [0x1020, 0x1024],
    new VarRefExpr([0, 0], "x0"),
  );
  const statements = [producer, effect, returned];
  filter.foldReturnRegisterUses(statements);
  assert(
    "return recovery stops at opaque effects instead of reaching an older call",
    returned.expr instanceof VarRefExpr,
  );
}

{
  const fn = new IRFunction("opaque_pipeline", 0x1800, TypeInfo.integer(64));
  const register = new IRRegister("x0", 64);
  fn.addInstruction(
    new IRInstruction(
      0x1800,
      0x1804,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(register),
        new ConstantExpression(new IRConstant(42, 64)),
      ),
    ),
    0x1800,
  );
  fn.addInstruction(
    new IRInstruction(
      0x1804,
      0x1808,
      IROpcode.Invalid,
      [],
      new UnknownEffectExpression("unknown branch state", ["SETJT"]),
    ),
    0x1800,
  );
  fn.addInstruction(
    new IRInstruction(
      0x1808,
      0x180c,
      IROpcode.Assign,
      [],
      new AssignExpression(
        new RegisterExpression(new IRRegister("x8", 64)),
        new MemoryExpression(new IRMemoryRef(register, 0, undefined, 1, 64)),
      ),
    ),
    0x1800,
  );
  fn.addInstruction(new IRInstruction(0x180c, 0x1810, IROpcode.Ret), 0x1800);
  const r2: any = {
    getRegisterProfile: () => ({
      alias_info: [{ role_str: "R0", reg: "x0" }],
      reg_info: [
        { name: "x0", size: 64, offset: 0, type_str: "gpr" },
        { name: "x8", size: 64, offset: 64, type_str: "gpr" },
      ],
    }),
    getFunctionType: () => ({ name: fn.name, ret: "int64_t", args: [] }),
    getFunctionSignature: () => undefined,
    getStrings: () => [],
    getVars: () => ({ reg: [], sp: [], bp: [] }),
    getNameAt: () => undefined,
  };
  const ast = new Structurer(r2).structure(fn);
  let standalone = false;
  walkAst(ast, (node, parent) => {
    if (node instanceof CallExpr && node.callKind === "opaque-effect") {
      standalone = parent instanceof ExprStmtNode;
    }
  });
  assert(
    "complete structuring preserves a standalone opaque barrier with register setup",
    standalone && countAst(ast, (node) => node instanceof CallExpr) === 1 &&
      countAst(
          ast,
          (node) => node instanceof ConstExpr && node.value === 42,
        ) === 1,
  );
}

{
  const fn = new IRFunction("opaque_barrier", 0x2000);
  const register = new IRRegister("r1", 64);
  const definition = new IRInstruction(
    0x2000,
    0x2002,
    IROpcode.Assign,
    [register],
    new AssignExpression(
      new RegisterExpression(register),
      new ConstantExpression(new IRConstant(42, 64)),
    ),
  );
  const barrier = new IRInstruction(
    0x2002,
    0x2004,
    IROpcode.Invalid,
    [],
    new UnknownEffectExpression("custom VM operation", ["CALL1"]),
  );
  fn.addInstruction(definition, 0x2000);
  fn.addInstruction(barrier, 0x2000);
  new DeadCodeElimPass().apply(fn);
  assert(
    "opaque effects keep register definitions they may observe",
    fn.entryBlock.instructions.includes(definition),
  );
}
