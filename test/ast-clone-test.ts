import {
  BlockNode,
  cloneAst,
  ConstExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";

const guard = new ConstExpr([1, 2], 1, TypeInfo.boolean());
const arm = new SwitchCase(
  [2, 4],
  0,
  new BlockNode([2, 4], [new ReturnNode([3, 4], guard)]),
);
arm.whereCondition = guard;
const tree = new SwitchNode([1, 4], guard, [arm]);
tree.exhaustive = true;
const copy = cloneAst(tree);
const first = copy.cases[0];
if (
  !(copy instanceof SwitchNode && copy.exhaustive &&
    first instanceof SwitchCase &&
    first.whereCondition instanceof ConstExpr &&
    first.whereCondition !== guard &&
    first.whereCondition === copy.expr &&
    (first.body.statements[0] as ReturnNode).expr === copy.expr)
) throw Error("clone lost node identity");
if (
  copy.expr.typeInfo !== guard.typeInfo ||
  copy.expr.addrRange !== guard.addrRange
) throw Error("immutable facts should be shared");
first.whereCondition.value = 0;
first.body.statements.pop();
copy.cases.pop();
if (
  tree.cases.length !== 1 || arm.body.statements.length !== 1 ||
  Number(guard.value) !== 1
) throw Error("mutation escaped clone");
console.log("PASS AST clone preserves aliases and owns mutable structure");
