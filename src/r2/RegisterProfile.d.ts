import { RegisterInfo } from "../ir/IRTypes";
interface DrpjAlias {
  role: number;
  role_str: string;
  reg: string;
}
interface DrpjReg {
  type: number;
  type_str: string;
  name: string;
  size: number;
  offset: number;
  parent?: string;
  aliases?: string[];
}
interface DrpjProfile {
  alias_info: DrpjAlias[];
  reg_info: DrpjReg[];
}
export declare class RegisterProfile {
  private regs;
  private constructor();
  /**
   * Construct a RegisterProfile from parsed drpj JSON.
   */
  static fromJson(json: DrpjProfile): RegisterProfile;
  /** Get RegisterInfo by register name. */
  get(name: string): RegisterInfo | undefined;
  /** List all registers in this profile. */
  list(): RegisterInfo[];
}
export {};
