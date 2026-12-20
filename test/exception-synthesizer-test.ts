import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { splitCatchSelectorDispatch } from "../src/semantics/CPlusPlus.ts";
import { ExceptionSynthesizer } from "../src/structurer/ExceptionSynthesizer.ts";
import {
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  GotoNode,
  IfNode,
  ReturnNode,
  ThrowNode,
  TryNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { IRInstruction, IROpcode } from "../src/ir/IR.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const statements: AstNode[] = [
  new AssignmentNode(
    [0x110, 0x114],
    new VarRefExpr([0x110, 0x114], "r4"),
    new CallExpr([0x110, 0x114], "work", []),
  ),
  new GotoNode([0x114, 0x116], 0x130),
  new AssignmentNode(
    [0x116, 0x118],
    new VarRefExpr([0x116, 0x118], "r7"),
    new VarRefExpr([0x116, 0x118], "__exception"),
  ),
  new ExprStmtNode(
    [0x118, 0x120],
    new CallExpr([0x118, 0x120], "report", [
      new VarRefExpr([0x118, 0x120], "r7"),
    ]),
  ),
  new AssignmentNode(
    [0x130, 0x134],
    new VarRefExpr([0x130, 0x134], "done"),
    new VarRefExpr([0x130, 0x134], "r4"),
  ),
];
const jump = new IRInstruction(0x114, 0x116, IROpcode.Jmp, []);
jump.jump = 0x130;
new ExceptionSynthesizer().synthesize(
  statements,
  [{ index: 0, from: 0x110, to: 0x114, handler: 0x116, filter: 0 }],
  [jump],
);

assert("exception region becomes one structured node", statements.length === 2);
assert("structured node is try/catch", statements[0].kind === AstKind.Try);
const node = statements[0] as TryNode;
assert(
  "protected statements stay in try block",
  node.tryBlock.statements.length === 1,
);
assert("catch opcode supplies the binding", node.catchVariable === "r7");
assert(
  "catch binding assignment is consumed",
  node.catchBlock?.statements.length === 1,
);
assert(
  "normal join remains after try/catch",
  statements[1].addrRange[0] === 0x130,
);

const terminalStatements: AstNode[] = [
  new ExprStmtNode(
    [0x210, 0x214],
    new CallExpr([0x210, 0x214], "work", []),
  ),
  new AssignmentNode(
    [0x214, 0x215],
    new VarRefExpr([0x214, 0x215], "done"),
    new VarRefExpr([0x214, 0x215], "result"),
  ),
  new ReturnNode([0x215, 0x216]),
  new AssignmentNode(
    [0x216, 0x218],
    new VarRefExpr([0x216, 0x218], "caught"),
    new VarRefExpr([0x216, 0x218], "__exception"),
  ),
  new ExprStmtNode(
    [0x218, 0x21a],
    new CallExpr([0x218, 0x21a], "cleanup", []),
  ),
  new ExprStmtNode(
    [0x21a, 0x21c],
    new CallExpr([0x21a, 0x21c], "throw_marker", []),
  ),
];
const thrown = new IRInstruction(0x21a, 0x21c, IROpcode.Invalid, []);
thrown.mnemonic = "throw";
new ExceptionSynthesizer().synthesize(
  terminalStatements,
  [{ index: 1, from: 0x210, to: 0x214, handler: 0x216, filter: 0 }],
  [thrown],
);
assert(
  "terminal catch does not require a jump-over-handler join",
  terminalStatements.length === 1 &&
    terminalStatements[0].kind === AstKind.Try,
);
assert(
  "terminal instruction bounds the catch body",
  (terminalStatements[0] as TryNode).catchBlock?.addrRange[1] === 0x21c,
);
assert(
  "normal continuation between protected end and handler stays in try body",
  (terminalStatements[0] as TryNode).tryBlock.statements.length === 3,
);

const nestedFrameStatements: AstNode[] = [
  new ExprStmtNode(
    [0x310, 0x314],
    new CallExpr([0x310, 0x314], "work", []),
  ),
  new ReturnNode([0x314, 0x316]),
  new AssignmentNode(
    [0x316, 0x318],
    new VarRefExpr([0x316, 0x318], "caught"),
    new VarRefExpr([0x316, 0x318], "__exception"),
  ),
  new ExprStmtNode(
    [0x318, 0x31a],
    new CallExpr([0x318, 0x31a], "cleanup", []),
  ),
  new ThrowNode(
    [0x31a, 0x31c],
    new VarRefExpr([0x31a, 0x31c], "caught"),
  ),
  new AssignmentNode(
    [0x31c, 0x31e],
    new VarRefExpr([0x31c, 0x31e], "outer"),
    new VarRefExpr([0x31c, 0x31e], "__exception"),
  ),
  new ThrowNode(
    [0x31e, 0x320],
    new VarRefExpr([0x31e, 0x320], "outer"),
  ),
];
const sourceThrow = new IRInstruction(0x31a, 0x31c, IROpcode.Invalid, []);
sourceThrow.mnemonic = "throw";
const frameThrow = new IRInstruction(0x31e, 0x320, IROpcode.Invalid, []);
frameThrow.mnemonic = "throw";
new ExceptionSynthesizer().synthesize(
  nestedFrameStatements,
  [
    { index: 2, from: 0x310, to: 0x314, handler: 0x316, filter: 0 },
    { index: 3, from: 0x310, to: 0x314, handler: 0x31c, filter: 0 },
    { index: 4, from: 0x316, to: 0x31c, handler: 0x31c, filter: 0 },
  ],
  [sourceThrow, frameThrow],
);
assert(
  "shared protected range retains the nearest source catch",
  nestedFrameStatements.length === 1 &&
    nestedFrameStatements[0].kind === AstKind.Try &&
    (nestedFrameStatements[0] as TryNode).catchVariable === "caught",
);
assert(
  "compiler identity-rethrow frame is collapsed",
  (nestedFrameStatements[0] as TryNode).tryBlock.statements.length === 2 &&
    (nestedFrameStatements[0] as TryNode).catchBlock?.statements.length === 2,
);

const typedStatements: AstNode[] = [
  new ExprStmtNode(
    [0x410, 0x414],
    new CallExpr([0x410, 0x414], "may_throw", []),
  ),
  new GotoNode([0x414, 0x418], 0x430),
  new ExprStmtNode(
    [0x418, 0x41c],
    new CallExpr([0x418, 0x41c], "recover", []),
  ),
  new GotoNode([0x41c, 0x420], 0x430),
  new ReturnNode([0x430, 0x434]),
];
new ExceptionSynthesizer().synthesize(
  typedStatements,
  [{
    index: 4,
    from: 0x410,
    to: 0x414,
    handler: 0x418,
    filter: 1,
    kind: "catch",
    typeFilter: 1,
    type: "std::invalid_argument",
  }],
  [],
  false,
);
const typedNode = typedStatements[0] as TryNode;
assert(
  "native exception synthesis retains typed LSDA actions",
  typedNode.kind === AstKind.Try &&
    typedNode.catchClauses[0]?.kind === "catch" &&
    typedNode.catchClauses[0]?.typeFilter === 1 &&
    typedNode.catchClauses[0]?.type === "std::invalid_argument",
);

const padRange: [number, number] = [20, 24];
const dispatch = new IfNode(
  padRange,
  new BinaryExpr(
    padRange,
    BinaryOperator.Eq,
    new VarRefExpr(padRange, "selector"),
    new ConstExpr(padRange, 1),
  ),
  new BlockNode(padRange, [new ReturnNode(padRange)]),
);
const regions: AstNode[] = [
  new ReturnNode([10, 12]),
  new GotoNode([12, 14], 24),
  dispatch,
  new ReturnNode([30, 32]),
  new ReturnNode([40, 42]),
];
new ExceptionSynthesizer().synthesize(
  regions,
  [[10, 20], [30, 20], [40, 28]].flatMap(([from, handler], index) => {
    const region = { index, from, to: from + 2, handler, filter: 1 };
    return [{ ...region, typeFilter: 1, type: "Error" }, {
      ...region,
      catchAll: true,
    }];
  }),
  [],
  false,
);
splitCatchSelectorDispatch(new BlockNode([10, 42], regions));
const [owner, shared, unrelated] = regions as TryNode[];
assert(
  "shared catch dispatch requires the same handler even with identical clauses",
  !!owner.catchClauses[0].body && !!shared.catchClauses[0].body &&
    !unrelated.catchClauses[0].body,
);
