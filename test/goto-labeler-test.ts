// test/goto-labeler-test.ts
// Unstructured intra-function jumps get explicit labels.

import {
  AstKind,
  BlockNode,
  BreakNode,
  GotoNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { GotoLabeler } from "../src/structurer/GotoLabeler.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const switchNode = new SwitchNode(
  [0x1000, 0x1100],
  new VarRefExpr(
    [0x1000, 0x1004],
    "selector",
  ),
  [
    new SwitchCase(
      [0x1020, 0x1030],
      0,
      new BlockNode([0x1020, 0x1030], [
        new GotoNode([0x1028, 0x102c], 0x1000),
      ]),
    ),
    new SwitchCase(
      [0x1040, 0x1050],
      1,
      new BlockNode([0x1040, 0x1050], [new BreakNode([0x1048, 0x1048])]),
    ),
  ],
);
const root = new BlockNode([0x1000, 0x1200], [switchNode]);

new GotoLabeler().labelGotos(root);

assert("label is inserted before switch target", root.statements.length === 2);
assert(
  "inserted statement is label",
  root.statements[0].kind === AstKind.Label,
);
assert(
  "goto target label names match",
  (root.statements[0] as any).name === "label_1000" &&
    ((switchNode.cases[0].body.statements[0] as GotoNode).label ===
      "label_1000"),
);
