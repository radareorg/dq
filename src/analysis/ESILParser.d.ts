import { AddrRange, AssignmentNode, ExprNode } from "../ast/HighLevelAst";
type ESILContext = {
  flags?: Record<string, ExprNode>;
  address?: number;
};
export declare class ESILParser {
  context: ESILContext;
  constructor(context?: ESILContext);
  /**
   * Main entrypoint.
   * @param esil - ESIL string from radare2 (e.g. "eax,1,+,ebx,=")
   * @returns AST root node(s) or undefined if empty.
   */
  parse(
    esil: string,
    addrRange?: AddrRange,
  ): ExprNode | AssignmentNode | undefined;
  /**
   * Parse an ESIL code block (used for ?{ ... }), starting at ops[start]
   * Returns the block node and the new index after end.
   */
  private parseBlock;
  /**
   * Wrap an ESIL ?{ block as an 'if' AST node.
   */
  private wrapIf;
  /**
   * Handle ESIL flag operations ($z, $s, etc.)
   */
  private handleFlag;
}
export {};
