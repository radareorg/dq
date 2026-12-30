import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { UnaryOperator } from "../src/ir/IRTypes.ts";
import { removeForwardedLoads } from "../src/structurer/ForwardedLoad.ts";
const r: [number, number] = [4, 8], type = TypeInfo.integer(64);
const v = (s = "tmp") => new VarRefExpr(r, s, type);
for (
  const mode of [
    "shared",
    "distinct",
    "used",
    "other",
    "second",
    "escape",
    "narrow",
    "call",
  ]
) {
  const read = () =>
    new MemExpr(
      r,
      v("ptr"),
      TypeInfo.integer(mode === "narrow" ? 32 : 64, false),
    );
  const load = read(), prep = new AssignmentNode(r, v(), load);
  const call = new CallExpr(r, "update", [
    mode === "distinct" ? read() : load,
    mode === "used"
      ? v()
      : mode === "second"
      ? load
      : mode === "call"
      ? new CallExpr(r, "next", [])
      : new ConstExpr(r, 8),
  ]);
  const save = new AssignmentNode(
    r,
    mode === "other" ? v("result") : v(),
    call,
  );
  const decl = new VariableDeclNode(r, "tmp", type);
  const body = new BlockNode(r, [decl, prep, save]);
  if (mode === "escape") {
    body.statements.unshift(
      new AssignmentNode(
        r,
        v("out"),
        new UnaryExpr(r, UnaryOperator.AddressOf, v()),
      ),
    );
  }
  const fn = new FunctionNode(r, "foo", {
    name: "foo",
    parameters: [],
    returnType: type,
  }, body);
  removeForwardedLoads(fn);
  if (
    body.statements.includes(prep) === (mode === "shared") ||
    body.statements.at(-1) !== save
  ) throw Error(mode);
}
console.log(
  "PASS remove only a single forwarded load killed by the call result",
);
