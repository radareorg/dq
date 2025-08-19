import { IRFunction } from "../ir/IR";
import { FunctionNode } from "../ast/HighLevelAst";
export declare class Structurer {
  /**
   * Entry: build a high-level AST FunctionNode from IRFunction.
   */
  structure(irf: IRFunction): FunctionNode;
  /** Map a single IRInstruction to an AST statement. */
  private mapInstruction;
  /** Map IRExpression to AST ExprNode. */
  private mapExpr;
  /** Map IROperand to AST ExprNode if possible. */
  private mapOperand;
}
