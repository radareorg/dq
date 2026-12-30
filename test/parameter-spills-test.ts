import { recoverNarrowSpills } from "../src/analysis/ParameterSpills.ts";
import {
  BinaryExpr,
  BlockNode,
  ConstExpr,
  FunctionNode,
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
    recoverNarrowSpills(fn, [{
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
    }]);
    if (
      mode === "valid"
        ? (param.type.name !== "uint" + bits + "_t" ||
          read.typeInfo !== param.type || slot.typeInfo !== param.type)
        : param.type !== word
    ) throw Error(mode + fn.toString());
  }
}
