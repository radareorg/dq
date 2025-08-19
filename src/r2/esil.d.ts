import { IRExpression } from "../ir/IR";
export declare class EsilParser {
  /**
   * Parse a comma-separated ESIL string into an IRExpression tree.
   * Returns the top of the stack, or undefined if empty.
   */
  parse(esil: string): IRExpression | undefined;
  /** Split ESIL string into meaningful tokens. */
  private tokenize;
  /** Process tokens in postfix manner, mutating stack. */
  private parseTokens;
}
