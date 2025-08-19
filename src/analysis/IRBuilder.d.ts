import { Radare2Interface } from "../r2/Radare2Interface";
import { IRFunction } from "../ir/IR";
export declare class IRBuilder {
  private r2;
  private log;
  private regProfile;
  private disasm;
  private esil;
  constructor(r2: Radare2Interface);
  /** Initialize register profile from radare2 once. */
  private init;
  /**
   * Build IR for every function in the binary.
   * Runs global analysis, enumerates functions, then builds each one.
   */
  buildProgramIR(): IRFunction[];
  /**
   * Build IRFunction for one function: parse its CFG, instructions, ESIL,
   * attach expressions, variables, and comments.
   */
  private buildFunction;
}
