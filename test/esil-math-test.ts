import { EsilParser } from "../src/r2/esil.ts";
import { ConversionExpression, UnknownEffectExpression } from "../src/ir/IR.ts";
import { FunctionType } from "../src/ir/IRTypes.ts";
import {
  BlockNode,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { PythonCodeGenerator } from "../src/codegen/PythonCodeGenerator.ts";

const p = new EsilParser();
const mapper = new ExprMapper({
  currentInsts: [],
  localVarMap: new StackSlotNameMap(),
  getArgRegisters: () => [],
});
for (
  const [op, cText, pyText] of [
    ["LOG2", "log2(x)", "math.log2(x)"],
    ["EXP2", "exp2(x)", "math.exp2(x)"],
    ["LOG2P1", "log1p(x) /", "math.log1p(x)"],
    ["EXP2M1", "expm1(x *", "math.expm1(x *"],
    ["FSCALE", "scalbn(x, shift)", "math.ldexp(x, int(s))"],
  ]
) {
  const scale = op === "FSCALE";
  const parsed = p.parse((scale ? "s,x," : "x,") + op);
  if (
    !(parsed instanceof ConversionExpression) || parsed.operation !== op ||
    String(parsed.value) !== "x" ||
    parsed.size?.toString() !== (scale ? "s" : undefined)
  ) throw Error(String(parsed));
  const signature = {
    name: "sample",
    returnType: { name: "double" },
    parameters: ["x", "s"].map((name) => ({ name, type: { name: "double" } })),
  } as FunctionType;
  const fn = new FunctionNode(
    [0, 1],
    "sample",
    signature,
    new BlockNode([0, 1], [new ReturnNode([0, 1], mapper.mapExpr(parsed))]),
  );
  const c = new CCodeGenerator().generateFunction(fn);
  const py = new PythonCodeGenerator().generateFunction(fn);
  if (
    !c.includes("#include <math.h>") || !c.includes(cText) ||
    !py.includes("import math") || !py.includes(pyText) ||
    scale &&
      (!c.includes("__reflow_esil_fscale(x, s)") || !py.includes(")(x, s)"))
  ) throw Error(c + py);
  if (!(p.parse((scale ? "x," : "") + op) instanceof UnknownEffectExpression)) {
    throw Error("underflow " + op);
  }
}
console.log("PASS ESIL log, exponent and scale operations");
