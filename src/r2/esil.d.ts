import { IRExpression } from "../ir/IR";
export declare class EsilParser {
  /** Tokens of the last parse() that could not be lifted to IR. */
  unliftedTokens: string[];
  constructor(registerSizes?: Map<string, number>);
  /**
   * Parse a comma-separated ESIL string into an IRExpression tree.
   * Returns the primary effect expression, or undefined if empty.
   */
  parse(esil: string, addr?: number): IRExpression | undefined;
  /** Split ESIL string into meaningful tokens. */
  private tokenize;
  /** Process tokens in postfix manner, mutating stack. */
  private parseTokens;
}
