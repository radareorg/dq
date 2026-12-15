import { recoverSwiftEnums } from "../src/semantics/SwiftEnums.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
const r: [number, number] = [0, 4], t = TypeInfo.integer(64) as any;
const ref = (name: string) => new VarRefExpr(r, name, t);
const bin = (v: string, op: BinaryOperator, n: number) =>
  new BinaryExpr(r, op, ref(v), new ConstExpr(r, n));
const info = swiftSymbolInfo(
  "_$s6Digues11PowerSavingC6allowsySbAA0B7FeatureOF",
)!;
const facts = [{
  name: "Digues.PowerSaving",
  fields: [{ name: "active", type: "Swift.Bool", offset: 24 }],
}, {
  name: "Digues.PowerFeature",
  swiftKind: "enum",
  fields: [{ name: "first" }, { name: "second" }],
}];
function render(layout: any[]) {
  const fn = new FunctionNode(
    r,
    "allows",
    { parameters: [{ name: "feature", storage: "x0", type: t }] } as any,
    new BlockNode(r, [
      new VariableDeclNode(r, "x19", t, ref("self")),
      new VariableDeclNode(r, "x22", t, ref("feature")),
      new VariableDeclNode(r, "x8", t, bin("x22", BinaryOperator.And, 255)),
      new VariableDeclNode(
        r,
        "value",
        t,
        new MemExpr(r, bin("x19", BinaryOperator.Add, 24)),
      ),
      new ReturnNode(r, bin("x8", BinaryOperator.Eq, 1)),
    ]),
  );
  recoverSwiftEnums(fn, info, layout);
  return fn.body.toString();
}
const named = render(facts);
if (!named.includes("self.active") || !named.includes("feature == .second")) {
  throw Error(named);
}
const raw = render([{ ...facts[0], fields: [{ name: "active" }] }, {
  ...facts[1],
  fields: [{ name: "first", type: "Int" }, { name: "second" }],
}]);
if (raw.includes("self.active") || raw.includes(".second")) throw Error(raw);
