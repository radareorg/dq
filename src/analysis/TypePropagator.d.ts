import { FunctionNode } from "../ast/HighLevelAst";
export declare class TypePropagator {
  private log;
  private varTypes;
  private fnType?;
  propagate(fn: FunctionNode): void;
  private inferBlock;
  private inferStmt;
  private inferExpr;
  private inferConstType;
  private inferReturnType;
  private collectVarDecls;
}
