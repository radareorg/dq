import { statementTerminates } from "../src/ast/AstTraversal.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import type { CPlusPlusClassFact } from "../src/semantics/CPlusPlusTypes.ts";
import { swiftSymbolInfo } from "../src/semantics/SwiftDemangler.ts";
import { recoverSwiftEnumSwitch } from "../src/semantics/SwiftEnumSwitch.ts";

const info = swiftSymbolInfo("$s5Cases6decideySiAA4ModeO_SitF")!;
const fact: CPlusPlusClassFact = {
  name: "Cases.Mode",
  swiftKind: "enum",
  methods: [],
  bases: [],
  vtables: [],
  fields: ["start", "end", "mirror", "late"].map((name) => ({ name })),
};
const other = {
  ...fact,
  name: "Cases.Other",
  fields: ["a", "b", "c", "d"].map((name) => ({ name })),
};
const range: [number, number] = [8, 12];
const int = TypeInfo.integer(64) as any;
const ref = (name: string) => new VarRefExpr(range, name, int);
const constant = (v: number) => new ConstExpr(range, v);
function tail(addr: number, target: number) {
  const call = new CallExpr([addr, addr + 4], "f" + target, [ref("value")]);
  call.targetAddr = target;
  return new ReturnNode([addr, addr + 4], call);
}
function match(tag: number, arm: AstNode, name = "tag") {
  return new IfNode(
    range,
    new BinaryExpr(range, BinaryOperator.Eq, ref(name), constant(tag)),
    new BlockNode(range, [arm]),
  );
}
function decide(body: AstNode[]) {
  const params = ["mode", "value"].map((name, i) => ({
    name,
    storage: "x" + i,
    type: int,
  }));
  const mask = new BinaryExpr(
    range,
    BinaryOperator.And,
    ref("mode"),
    constant(255),
  );
  return new FunctionNode(
    range,
    "decide",
    { parameters: params } as any,
    new BlockNode(range, [
      new VariableDeclNode(range, "tag", int, mask),
      ...body,
    ]),
  );
}
function tree() {
  return [
    match(0, tail(12, 40)),
    match(1, tail(16, 44)),
    match(2, tail(12, 40)),
    tail(20, 48),
  ];
}
function numeric(keys: (number | string)[]) {
  return new SwitchNode(
    range,
    ref("tag"),
    keys.map((key, i) =>
      new SwitchCase(
        range,
        key,
        new BlockNode(range, [tail(16 + i * 4, 64 + i * 4)]),
      )
    ),
  );
}

{
  const fn = decide(tree());
  if (!recoverSwiftEnumSwitch(fn, info, [other, fact])) {
    throw Error("missing tree");
  }
  const [sw] = fn.body.statements;
  if (
    !(sw instanceof SwitchNode) || !sw.exhaustive || !statementTerminates(sw) ||
    fn.signature.parameters[0].type.name !== "Mode" ||
    sw.expr.toString() !== "mode" ||
    sw.cases.map((c) => c.label).join() !== ".start,.mirror,.end,.late" ||
    sw.cases.map((c) => c.tagValue).join() !== "0,2,1,3" ||
    sw.cases[0].body.statements.length ||
    sw.cases[0].entryAddr !== sw.cases[1].entryAddr ||
    !sw.cases[1].body.toString().includes("f40(value)")
  ) throw Error(fn.toString());
}
{
  const source = numeric([2, "default", 0]);
  const original = source.cases[1].body;
  const fn = decide([source]);
  if (!recoverSwiftEnumSwitch(fn, info, [fact])) {
    throw Error("missing numeric switch");
  }
  const [sw] = fn.body.statements;
  if (
    !(sw instanceof SwitchNode) || sw.exhaustive || !statementTerminates(sw) ||
    sw.cases.map((c) => c.label).join() !== ".mirror,default,.start" ||
    sw.cases[1].body !== original || sw.cases[1].tagValue !== undefined
  ) throw Error(sw.toString());
}
function reject(
  reason: string,
  body: AstNode[],
  facts = [fact],
  symbol = info,
) {
  const fn = decide(body);
  const before = JSON.stringify(fn);
  if (
    recoverSwiftEnumSwitch(fn, symbol, facts) || JSON.stringify(fn) !== before
  ) throw Error(reason);
}
reject("unknown layout", tree(), [other]);
reject("ambiguous layout", tree(), [fact, fact]);
reject(
  "wrong module",
  tree(),
  [fact],
  swiftSymbolInfo("$s5Cases6decideySi5Other4ModeO_SitF")!,
);
reject("payload", tree(), [{
  ...fact,
  fields: [{ name: "start", type: "Swift.Int" }, ...fact.fields.slice(1)],
}]);
reject("duplicate name", tree(), [{
  ...fact,
  fields: [...fact.fields, fact.fields[0]],
}]);
reject("changed selector", [
  tree()[0],
  new AssignmentNode(range, ref("tag"), constant(1)),
  ...tree().slice(1),
]);
reject("independent test", [
  match(0, tail(12, 40), "value"),
  ...tree().slice(1),
]);
reject("missing terminal", tree().slice(0, -1));
reject("unreachable tag", [match(31, tail(12, 40)), ...tree()]);
reject("residual jump", [
  match(0, new GotoNode(range, 20)),
  ...tree().slice(1),
]);
reject("external entry", [...tree(), new LabelNode(range, "other")]);
for (
  const keys of [[0, 1, 2], [0, 2, 2, 3], [0, 1, 31, "default"], [
    0,
    "default",
    "default",
  ]]
) {
  reject("incomplete or conflicting switch " + keys, [numeric(keys)]);
}
