import { CodeGenerator } from "./codegen.js";
import { FunctionNode } from "../ast/HighLevelAst.js";
export declare class CCodeGenerator implements CodeGenerator {
  private indentSize;
  generateFunction(fn: FunctionNode): string;
  private generateBlock;
  private generateStatement;
  private wrapBlockOrStmt;
  private stripTrailingSemicolon;
  private generateExpression;
}
