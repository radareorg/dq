import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  recoverNestedGuards,
  recoverSharedReturnGuards,
} from "../src/structurer/NestedGuard.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
const r: [number, number] = [0, 4],
  v = (s: string) => new VarRefExpr(r, s),
  int = TypeInfo.integer(32);
for (
  const mode of [
    "plain",
    "fallback",
    "different",
    "unpaired",
    "alias",
    "indirect",
    "other",
    "nonlocal",
  ]
) {
  const set = new AssignmentNode(
    r,
    v("tmp"),
    new CallExpr(r, "read_value", []),
  );
  set.indirectStore = mode === "indirect";
  const test = new BinaryExpr(
    r,
    BinaryOperator.Le,
    v(mode === "other" ? "flag" : "tmp"),
    new ConstExpr(r, 17),
  );
  test.integer = integerSemantics(32);
  const fallback = (n: number) =>
    new BlockNode(r, [new AssignmentNode(r, v("flag"), new ConstExpr(r, n))]);
  const inner = new IfNode(r, test, fallback(1));
  const guard = new IfNode(
    r,
    new CallExpr(r, "ready", []),
    new BlockNode(r, [set, inner]),
  );
  if (mode !== "plain") {
    guard.elseBlock = fallback(0);
    if (mode !== "unpaired") {
      inner.elseBlock = fallback(mode === "different" ? 1 : 0);
    }
  }
  const fn = new FunctionNode(
    r,
    "sample",
    { name: "sample", parameters: [], returnType: int },
    new BlockNode(r, [
      ...(mode === "nonlocal"
        ? []
        : [new VariableDeclNode(r, "tmp", TypeInfo.integer(64))]),
      new VariableDeclNode(r, "flag", int),
      ...(mode === "alias"
        ? [
          new ExprStmtNode(
            r,
            new CallExpr(r, "keep", [
              new UnaryExpr(r, UnaryOperator.AddressOf, v("tmp")),
            ]),
          ),
        ]
        : []),
      guard,
      new ReturnNode(r, v("tmp")),
    ]),
  );
  const before = fn.toString();
  recoverNestedGuards(fn);
  if (mode === "plain" || mode === "fallback") {
    const c = new CCodeGenerator();
    c.casts = false;
    const code = c.generateFunction(fn);
    if (
      !code.includes("ready() && ((uint32_t)(tmp = read_value()) <= 17)") ||
      code.split("read_value()").length !== 2 ||
      code.split("flag = 0").length !== (mode === "plain" ? 1 : 2) ||
      !code.includes("return tmp;")
    ) throw Error(code);
  } else if (before !== fn.toString()) throw Error(mode);
}

for (
  const mode of [
    "direct",
    "single",
    "pair",
    "address",
    "volatile",
    "different",
    "exit",
    "duplicate",
    "effect",
    "indirect",
    "store",
    "unknown",
    "self",
  ]
) {
  const block = (n: number) =>
    new BlockNode(r, [
      new ReturnNode(
        mode === "exit" && n ? [4, 8] : r,
        new ConstExpr(r, mode === "different" && n ? 2 : 1),
      ),
    ]);
  const first = new IfNode(r, v("stop"), block(0));
  const test = new BinaryExpr(
    r,
    BinaryOperator.Gt,
    v("sum"),
    new ConstExpr(r, 17),
  );
  test.integer = integerSemantics(32);
  const second = new IfNode(r, test, block(1));
  if (mode === "unknown") {
    (second.thenBlock.statements[0] as ReturnNode).markUnknownValue();
  }
  const x = mode === "self" ? "sum" : "x";
  const set = new AssignmentNode(r, v(x), new CallExpr(r, "read_value", []));
  set.indirectStore = mode === "indirect";
  const other = mode === "effect"
    ? new CallExpr(r, "read_other", [])
    : v(mode === "duplicate" ? x : "base");
  const add = new AssignmentNode(
    r,
    v("sum"),
    new BinaryExpr(r, BinaryOperator.Add, other, v(x)),
  );
  add.indirectStore = mode === "store";
  const work = mode === "direct" ? [] : mode === "single" ? [add] : [set, add];
  const fn = new FunctionNode(
    r,
    "sample",
    { name: "sample", parameters: [], returnType: int },
    new BlockNode(r, [
      new VariableDeclNode(
        r,
        "x",
        mode === "volatile" ? new TypeInfo("volatile int", 32) : int,
      ),
      new VariableDeclNode(r, "base", int),
      new VariableDeclNode(r, "sum", int),
      ...(mode === "address"
        ? [
          new ExprStmtNode(
            r,
            new UnaryExpr(r, UnaryOperator.AddressOf, v("x")),
          ),
        ]
        : []),
      first,
      ...work,
      second,
      new ReturnNode(r, v("sum")),
    ]),
  );
  const before = fn.toString();
  recoverSharedReturnGuards(fn);
  if (["direct", "single", "pair"].includes(mode)) {
    const c = new CCodeGenerator();
    c.casts = false;
    const code = c.generateFunction(fn);
    if (
      !code.includes("stop ||") || !code.includes("return sum;") ||
      mode === "pair" &&
        (!code.includes("(sum = (base + (x = read_value())))") ||
          code.split("read_value()").length !== 2)
    ) throw Error(code);
  } else if (before !== fn.toString()) throw Error(mode);
}
console.log("PASS short-circuit guards keep dependent writes and shared exits");
