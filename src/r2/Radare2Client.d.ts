import { FunctionCFG, FunctionInfo, Radare2Interface } from "./RadareInterface";
export declare class Radare2Client implements Radare2Interface {
  private r2;
  private log;
  /**
   * Read a radare2 variable/value using the `%` command, e.g. `%ENVNAME`.
   * Returns the trimmed string or undefined if unavailable.
   */
  getVar(name: string): string | undefined;
  /** Open a binary (file path) in radare2. */
  openBinary(path: string): void;
  constructor();
  /** Run full analysis (`aaa`). */
  analyzeAll(): void;
  /** List all functions via `aflj` (JSON). */
  getFunctions(): FunctionInfo[];
  /**
   * Get a function's CFG via `agfj @ addr` (JSON).
   * Returns basic blocks with their ops and successors.
   */
  getFunctionCFG(addr: number): FunctionCFG;
  getOpsAt(addr: number, count: number): any[];
  readHex(addr: number, size: number): string;
  private enrichOpsWithStructuredOperands;
  private structuredOpsByAddress;
  private mergeStructuredOp;
  /** Fetch register profile (`drpj` JSON). */
  getRegisterProfile(): any;
  /** Fetch function variables & types (`afvj @ addr` JSON). */
  getFunctionVars(addr: number): any[];
  /** Fetch all strings (`izj` JSON). */
  getStrings(): { vaddr: number; string: string }[];
  /** Get the string at a specific address (psj @ addr) or from cached strings. */
  getStringAt(addr: number): { string: string; offset?: number } | null;
  /** Try to resolve a symbol or flag name at a given address (fd. / isq.). */
  getNameAt(addr: number): string | null;
  /** Fetch comments (`CCj` JSON). */
  getComments(): { addr: number; comment: string }[];
  /** Fetch function type metadata via 'tfj' (JSON). */
  getFunctionTypesJson(): any;
  /** Fetch C declarations for function types via 'tfc'. */
  getFunctionTypesC(): string;
  /** Lookup a function type by name (using loaded tfj). */
  getFunctionType(name: string | number): any;
  /** Fetch struct metadata via 'tsj' (JSON). */
  getStructsJson(): any;
  /** Fetch struct declarations as C via 'tsc'. */
  getStructsC(): string;
  /** Fetch enum metadata via 'tej' (JSON). */
  getEnumsJson(): any;
  /** Fetch enum declarations as C via 'tec'. */
  getEnumsC(): string;
  /** Lookup enum member name for a numeric value if available. */
  getEnumNameForValue(value: number | bigint): string | undefined;
  /** Execute a radare2 command, returning raw string output. */
  private cmd(cmd: string): string;
  /** Execute a radare2 JSON command and parse the result. */
  private cmdJson(cmd: string): any;
  /** Return current seek/offset as number (or null on failure). */
  getCurrentOffset(): number | null;
}
