import { recoverParameterSpills } from "../src/analysis/ParameterSpills.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

const r: [number, number] = [0, 4], word = TypeInfo.integer(32);
const v = (name: string) => new VarRefExpr(r, name);
for (const bits of [8, 16]) {
  for (
    const mode of ["valid", "partial", "other use", "no mask", "typed", "width"]
  ) {
    const param = { name: "in", type: word, weakType: mode !== "typed" };
    const slot = new VariableDeclNode(
      r,
      "slot",
      TypeInfo.integer(bits),
      v("in"),
    );
    slot.weakType = true;
    const read = v("slot");
    const body = new BlockNode(r, [
      slot,
      ...mode === "other use"
        ? [new VariableDeclNode(r, "second", word, v("in"))]
        : [],
      new ReturnNode(
        r,
        mode === "no mask" ? read : new BinaryExpr(
          r,
          BinaryOperator.And,
          read,
          new ConstExpr(r, 2 ** bits - (mode === "partial" ? 2 : 1)),
        ),
      ),
    ]);
    const fn = new FunctionNode(r, "unpack", {
      name: "unpack",
      parameters: [param],
      returnType: word,
    }, body);
    recoverParameterSpills(fn, [{
      name: "slot",
      kind: "local",
      source: "afvj",
      confidence: "high",
      storage: {
        kind: "stack",
        base: "sp",
        baseRole: "stack",
        offset: 4,
        width: mode === "width" ? 32 : bits,
      },
    }], 32);
    if (
      mode === "valid"
        ? (param.type.name !== "uint" + bits + "_t" ||
          read.typeInfo !== param.type || slot.typeInfo !== param.type)
        : param.type !== word
    ) throw Error(mode + fn.toString());
  }
}
for (
  const mode of [
    "left",
    "right",
    "mixed",
    "stride",
    "width",
    "different",
    "unbounded",
    "known",
  ]
) {
  const param = { name: "data", type: word, weakType: mode !== "known" };
  const slot = new VariableDeclNode(r, "base", word, v("data"));
  slot.weakType = true;
  const index = () => v("i");
  const plus = (a: VarRefExpr, b: VarRefExpr | ConstExpr) =>
    new BinaryExpr(r, BinaryOperator.Add, a, b);
  const addr = mode === "right"
    ? plus(index(), v("base"))
    : plus(v("base"), index());
  const read = new MemExpr(
    r,
    addr,
    TypeInfo.integer(mode === "width" ? 16 : 8, false),
  );
  const entry = new VariableDeclNode(r, "item", word, read);
  const step = new AssignmentNode(
    r,
    index(),
    plus(index(), new ConstExpr(r, mode === "stride" ? 2 : 1)),
  );
  const test = new BinaryExpr(
    r,
    BinaryOperator.Lt,
    v(mode === "different" ? "j" : "i"),
    v("n"),
  );
  const loop = new LoopNode(
    r,
    LoopType.While,
    undefined,
    mode === "unbounded" ? undefined : test,
    undefined,
    new BlockNode(r, [entry, step]),
  );
  const fn = new FunctionNode(
    r,
    "scan",
    { name: "scan", parameters: [param], returnType: word },
    new BlockNode(r, [
      slot,
      loop,
      new ReturnNode(r, v(mode === "mixed" ? "base" : "i")),
    ]),
  );
  recoverParameterSpills(fn, [{
    name: "base",
    kind: "local",
    source: "afvj",
    confidence: "high",
    storage: {
      kind: "stack",
      base: "sp",
      baseRole: "stack",
      offset: 0,
      width: 32,
    },
  }], 32);
  const matched = ["left", "right"].includes(mode);
  if (
    (entry.initializer instanceof ArrayAccessExpr) !== matched ||
    param.type.isPointer !== matched || slot.typeInfo !== param.type
  ) throw Error(mode + fn.toString());
}
