import { IRInstruction } from "../ir/IR";
/**
 * DisassemblyParser
 * Parses each 'op' JSON object from pdrj into an IRInstruction.
 */
export declare class DisassemblyParser {
  /**
   * Convert a single op JSON from pdrj into IRInstruction.
   * @param opJson JSON object with fields: offset, size, disasm, esil, jump/fail (optional)
   */
  parseOp(opJson: any): IRInstruction;
  /** Split operand string by commas and map to IRRegister/IRConstant. */
  private parseOperands;
}
