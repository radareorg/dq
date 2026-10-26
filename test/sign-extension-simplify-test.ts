import { GlobalConfig } from "../src/utils/Config.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { countAst } from "../src/ast/AstTraversal.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { BinaryOperator, TypeKind } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Logger } from "../src/utils/Logger.ts";
Logger.setLevel("ERROR");
GlobalConfig.set("casts", true);

const range: [number, number] = [0, 4];
function assert(name: string, condition: boolean): void {
  if (!condition) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const extend = (value: any, width = 32) =>
  new BinaryExpr(
    range,
    BinaryOperator.SignExt,
    value,
    new ConstExpr(range, width),
  );
function simplify(expression: any) {
  const returned = new ReturnNode(range, expression);
  const fn = new FunctionNode(range, "word_value", {
    kind: TypeKind.Function,
    name: "word_value",
    returnType: TypeInfo.integer(64) as any,
    parameters: [{ name: "value", type: TypeInfo.integer(64) as any }],
  }, new BlockNode(range, [returned]));
  new TypePropagator({ pointerBits: 32 }).propagate(fn);
  return {
    expression: returned.expr!,
    source: new CCodeGenerator().generateFunction(fn),
  };
}
for (
  const [value, width, expected] of [
    [5242880, 32, 5242880],
    [0xfff0000, 32, 0xfff0000],
    [0xffffffffn, 32, -1],
    [0x100000001n, 32, 1],
    [255, 8, -1],
    [-129, 8, 127],
  ] as const
) {
  const result = simplify(
    extend(extend(new ConstExpr(range, value as any), width), width),
  );
  assert(
    `exact constant ${value} sign-extended from${width} bits folds to${expected}`,
    result.expression instanceof ConstExpr &&
      result.expression.value === expected,
  );
}
for (const width of [8, 16, 32, 64]) {
  const result = simplify(
    extend(extend(new VarRefExpr(range, "value"), width), width),
  );
  assert(
    `repeated identical ${width}-bit sign extension keeps one boundary`,
    countAst(
      result.expression,
      (n) => n instanceof BinaryExpr && n.op === BinaryOperator.SignExt,
    ) === 1,
  );
}
const load = () =>
  new MemExpr(
    range,
    new VarRefExpr(range, "address", TypeInfo.pointer(TypeInfo.integer(32))),
    TypeInfo.integer(32),
  );
const loadAndAdd = extend(
  new BinaryExpr(
    range,
    BinaryOperator.Add,
    extend(load()),
    new ConstExpr(range, 4),
  ),
);
const preserved = simplify(loadAndAdd);
assert(
  "separate load and word-add truncation/sign extension remain visible",
  countAst(
        preserved.expression,
        (n) => n instanceof BinaryExpr && n.op === BinaryOperator.SignExt,
      ) === 2 &&
    preserved.source.match(/\(int32_t\)/g)?.length === 2,
);
const sideEffect = simplify(
  extend(extend(new CallExpr(range, "produce", [], TypeInfo.integer(64)))),
);
assert(
  "collapsing repeated extension preserves the producer exactly once",
  countAst(sideEffect.expression, (n) => n instanceof CallExpr) === 1 &&
    countAst(
        sideEffect.expression,
        (n) => n instanceof BinaryExpr && n.op === BinaryOperator.SignExt,
      ) === 1,
);
for (
  const [name, value, width] of [
    ["unsafe Number", Number.MAX_SAFE_INTEGER + 1, 32],
    ["fractional Number", 1.5, 32],
    ["64-bit constant", 0x8000000000000000n, 64],
    ["invalid zero width", 42, 0],
    ["invalid oversized width", 42, 65],
  ] as const
) {
  const result = simplify(extend(new ConstExpr(range, value as any), width));
  assert(
    `${name} retains its explicit conversion`,
    result.expression instanceof BinaryExpr,
  );
}
const pointer = simplify(
  extend(new ConstExpr(range, 0xffffffff, new TypeInfo("void *", 32, true))),
);
assert(
  "pointer constants are not folded through an assumed integer layout",
  pointer.expression instanceof BinaryExpr,
);
const floating = simplify(
  extend(new ConstExpr(range, 1, new TypeInfo("float", 32))),
);
assert(
  "floating constants are not treated as integer bit patterns",
  floating.expression instanceof BinaryExpr,
);
const different = simplify(
  extend(extend(new VarRefExpr(range, "value"), 8), 32),
);
assert(
  "different-width conversions are retained by the bounded cleanup",
  countAst(
    different.expression,
    (n) => n instanceof BinaryExpr && n.op === BinaryOperator.SignExt,
  ) === 2,
);
