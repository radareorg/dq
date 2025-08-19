import {
  FunctionCFG,
  FunctionInfo,
  Radare2Interface,
} from "./Radare2Interface";
export declare class Radare2Client implements Radare2Interface {
  private r2;
  private log;
  /** Open a binary (file path) in radare2. */
  openBinary(path: string): void;
  /** Run full analysis (`aaa`). */
  analyzeAll(): void;
  /** List all functions via `aflj` (JSON). */
  getFunctions(): FunctionInfo[];
  /**
   * Get a function's CFG via `agfj @ addr` (JSON).
   * Returns basic blocks with their ops and successors.
   */
  getFunctionCFG(addr: number): FunctionCFG;
  /** Fetch register profile (`drpj` JSON). */
  getRegisterProfile(): any;
  /** Fetch function variables & types (`afvj @ addr` JSON). */
  getFunctionVars(addr: number): any;
  /** Fetch all strings (`izj` JSON). */
  getStrings(): { vaddr: number; string: string }[];
  /** Fetch comments (`CCj` JSON). */
  getComments(): { addr: number; comment: string }[];
  /** Execute a radare2 command, returning raw string output. */
  private cmd(cmd: string): string;
  /** Execute a radare2 JSON command and parse the result. */
  private cmdJson(cmd: string): any;
}
