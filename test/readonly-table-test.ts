import { recoverReadOnlyTables } from "../src/passes/ReadOnlyTablePass.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConstExpr,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  SwitchNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
const r: [number, number] = [0, 4];
const signed = TypeInfo.integer(64), unsigned = TypeInfo.integer(64, false);
function assert(name: string, ok: boolean) {
  if (!ok) throw new Error(name);
  console.log(`PASS ${name}`);
}
function fixture(bits = 64) {
  const index = new VarRefExpr(r, "n", signed);
  const condition = new BinaryExpr(
    r,
    BinaryOperator.Le,
    new CastExpr(r, TypeInfo.integer(bits, false) as any, index),
    new ConstExpr(r, 1),
  );
  const address = new BinaryExpr(
    r,
    BinaryOperator.Add,
    new VarRefExpr(r, "base"),
    new BinaryExpr(r, BinaryOperator.Mul, index, new ConstExpr(r, 8)),
  );
  const body = new BlockNode(r, [
    new AssignmentNode(r, new VarRefExpr(r, "base"), new ConstExpr(r, 0x1000)),
    new ReturnNode(r, new MemExpr(r, address, unsigned)),
  ]);
  return new FunctionNode(
    r,
    "lookup",
    {} as any,
    new BlockNode(r, [new IfNode(r, condition, body)]),
  );
}
const reader = {
  getByteOrder: () => "little",
  readReadOnlyBytes: () => [11, 0, 0, 0, 0, 0, 0, 0, 22, 0, 0, 0, 0, 0, 0, 0],
} as any;
const fn = fixture();
recoverReadOnlyTables(fn, reader);
assert(
  "bounded read-only value lookup recovers switch cases",
  fn.body.statements[0] instanceof SwitchNode &&
    (fn.body.statements[0] as SwitchNode).cases.length === 3,
);
const mutable = fixture();
recoverReadOnlyTables(mutable, {
  ...reader,
  readReadOnlyBytes: () => undefined,
});
assert(
  "mutable memory is never frozen into constants",
  mutable.body.statements[0] instanceof IfNode,
);
const truncated = fixture(8);
recoverReadOnlyTables(truncated, reader);
assert(
  "a truncating unsigned guard does not prove the original index bounded",
  truncated.body.statements[0] instanceof IfNode,
);

for (
  const [bits, signedOrder, expectSwitch] of [
    [64, false, true],
    [64, true, false],
    [32, false, false],
  ] as const
) {
  const lookup = fixture();
  const condition = (lookup.body.statements[0] as IfNode)
    .condition as BinaryExpr;
  condition.left = (condition.left as CastExpr).expr;
  condition.integer = integerSemantics(bits, signedOrder);
  recoverReadOnlyTables(lookup, reader);
  assert(
    `table bounds use the branch width and signedness (${bits}, ${signedOrder})`,
    (lookup.body.statements[0] instanceof SwitchNode) === expectSwitch,
  );
}

const symbolic = fixture();
const definition = (symbolic.body.statements[0] as IfNode).thenBlock
  .statements[0] as AssignmentNode;
const symbol = new UnaryExpr(r, "&" as any, new VarRefExpr(r, "global.table"));
symbol.address = { bits: 64, unit: "bytes", absolute: 0x1000 };
definition.value = symbol;
recoverReadOnlyTables(symbolic, reader);
assert(
  "symbol presentation preserves an immutable table's numeric identity",
  symbolic.body.statements[0] instanceof SwitchNode,
);
