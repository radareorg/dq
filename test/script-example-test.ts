import { ScriptSession } from "../src/api/Script.ts";
import { ast, ir } from "../src/api/index.ts";
import type { ASTContext, R2Pipe } from "../src/api/index.ts";

const range: [number, number] = [0x1000, 0x1004];
const script = new ScriptSession(
  "recover-rotate.js",
  Deno.readTextFileSync(
    new URL("../examples/scripts/recover-rotate.js", import.meta.url),
  ),
  {} as R2Pipe,
);
const variable = (name = "value", bits = 64) =>
  new ast.VarRefExpr(range, name, ir.TypeInfo.integer(bits, false));
const number = (value: number) => new ast.ConstExpr(range, value);
const binary = (
  op: ir.BinaryOperator,
  left: ast.ExprNode,
  right: ast.ExprNode,
) => new ast.BinaryExpr(range, op, left, right, left.typeInfo);
const pair = (
  left: ast.ExprNode,
  right: ast.ExprNode,
  n = 13,
  m = 51,
  shift = ir.BinaryOperator.Shr,
) =>
  binary(
    ir.BinaryOperator.Or,
    binary(ir.BinaryOperator.Shl, left, number(n)),
    binary(shift, right, number(m)),
  );
function rewrite(expr: ast.ExprNode): ast.ExprNode {
  const returned = new ast.ReturnNode(range, expr);
  const fn = new ast.FunctionNode(range, "rotate", {
    kind: ir.TypeKind.Function,
    name: "rotate",
    parameters: [],
    returnType: ir.TypeInfo.integer(64, false) as any,
  }, new ast.BlockNode(range, [returned]));
  script.hooks.beforeRender!(
    {
      ast: fn,
      ir: new ir.IRFunction("rotate", range[0]),
      snapshots: new Map(),
      loops: [],
      r2: {},
      language: "c",
    } as ASTContext,
  );
  return returned.expr!;
}
for (
  const [expr, expected] of [
    [pair(variable(), variable()), "rotl64"],
    [pair(variable("value", 32), variable("value", 32), 5, 27), "rotl32"],
    [binary(ir.BinaryOperator.RotR, variable(), number(51)), "rotr64"],
  ] as const
) {
  expr.annotation = "original";
  const result = rewrite(expr);
  if (
    !(result instanceof ast.CallExpr) || result.func !== expected ||
    result.addrRange !== expr.addrRange || result.annotation !== "original" ||
    result.typeInfo !== expr.typeInfo
  ) throw Error("rotate rewrite lost its shape or metadata");
}
const producer = () =>
  new ast.CallExpr(range, "produce", [], ir.TypeInfo.integer(64, false));
const volatile = variable();
volatile.typeInfo = new ir.TypeInfo("volatile uint64_t", 64);
for (
  const expr of [
    pair(producer(), producer()),
    pair(volatile, volatile),
    pair(variable(), variable("other")),
    pair(variable(), variable(), 13, 50),
    pair(variable(), variable(), 0, 64),
    pair(variable(), variable(), 13, 51, ir.BinaryOperator.Sar),
    pair(
      new ast.VarRefExpr(range, "value"),
      new ast.VarRefExpr(range, "value"),
    ),
    binary(
      ir.BinaryOperator.RotL,
      variable(),
      new ast.VarRefExpr(range, "count"),
    ),
  ]
) {
  if (rewrite(expr) !== expr) {
    throw Error("unproved rotate pattern was rewritten");
  }
}
const effectful = rewrite(
  binary(ir.BinaryOperator.RotR, producer(), number(7)),
);
if (
  ast.countAst(
    effectful,
    (node) => node instanceof ast.CallExpr && node.func === "produce",
  ) !== 1
) throw Error("rotate duplicates an effectful operand");
console.log(
  "PASS rotate script preserves effects and metadata and rejects unproved patterns",
);
