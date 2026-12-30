import {
  BlockNode,
  CallExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { PrologueEpilogueFilter } from "../src/structurer/PrologueEpilogueFilter.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { JavaScriptCodeGenerator } from "../src/codegen/JavaScriptCodeGenerator.ts";
import {
  JSONCodeGenerator,
  SExpressionCodeGenerator,
} from "../src/codegen/StructuredCodeGenerator.ts";
import { TypePropagator } from "../src/analysis/TypePropagator.ts";
for (const mode of ["missing", "partial", "void", "zero"]) {
  const r: [number, number] = [32, 36];
  const result = mode === "void"
    ? new TypeInfo("void", 0)
    : TypeInfo.integer(32);
  const ret = new ReturnNode(
    r,
    mode === "zero" ? new ConstExpr(r, 0) : undefined,
  );
  const fn = new FunctionNode(r, "sample", {
    name: "sample",
    parameters: [],
    returnType: result,
  }, new BlockNode(r, [ret]));
  new PrologueEpilogueFilter().fixReturnExpression(fn.body.statements, result);
  const reason = mode === "partial"
    ? "eax == 0, upper bits of rax unknown"
    : "undefined return value";
  if (mode === "partial") ret.markUnknownValue(reason);
  new TypePropagator({}).propagate(fn);
  const c = new CCodeGenerator().generateFunction(fn);
  const js = new JavaScriptCodeGenerator().generateFunction(fn);
  const json = new JSONCodeGenerator().generateFunction(fn);
  const sexp = new SExpressionCodeGenerator().generateFunction(fn);
  if (mode === "missing" || mode === "partial") {
    if (
      !(ret.expr instanceof CallExpr) ||
      ret.expr.callKind !== "unknown-value" || !ret.synthetic ||
      !c.includes("__reflow_unknown_value(") ||
      !c.includes(reason) ||
      c.includes("return 0;") ||
      !js.includes("return __reflow_unknown_value(") || !js.includes(reason) ||
      !json.includes("unknown-value") || !sexp.includes("unknown-value") ||
      !json.includes("unknown-return-value")
    ) throw Error([c, js, json, sexp].join("\n"));
  } else if (
    ret.synthetic || !c.includes(mode === "zero" ? "return 0;" : "return;") ||
    json.includes("unknown-value")
  ) throw Error(c);
}
