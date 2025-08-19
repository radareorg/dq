import { Radare2Interface } from "../r2/Radare2Interface";
import { FunctionNode } from "../ast/HighLevelAst";
export declare class R2Exporter {
  private r2;
  private log;
  constructor(r2: Radare2Interface);
  /**
   * Export all metadata for a function: rename, signature, variables, comments
   */
  exportFunction(fn: FunctionNode): void;
  /** Execute a radare2 command via underlying interface */
  private exec;
  /** Format FunctionType into radare2 signature string */
  private formatSignature;
  /** Recursively collect VariableDeclNode from AST */
  private collectVariables;
  /** Recursively collect annotations and invoke callback(text, addrRange) */
  private collectAnnotations;
}
