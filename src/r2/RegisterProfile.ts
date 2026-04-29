// src/r2/RegisterProfile.ts
// -----------------------------------------------------------------------------
// Parses radare2 register profile JSON (drpj) into a structured map of registers
// Each register has name, size (bits), role (SP/BP/Argument/ReturnValue/Flags/General),
// bit-offset within parent register, optional parent and alias names.
// -----------------------------------------------------------------------------

import { RegisterInfo, RegisterRole } from "../ir/IRTypes.ts";

interface DrpjAlias {
  role: number;
  role_str: string;
  reg: string;
}

interface DrpjReg {
  type: number;
  type_str: string;
  name: string;
  size: number; // bits
  offset: number; // bit offset in parent register
  parent?: string;
  aliases?: string[];
}

interface DrpjProfile {
  alias_info: DrpjAlias[];
  reg_info: DrpjReg[];
}

export class RegisterProfile {
  private regs: Map<string, RegisterInfo>;

  private constructor(regs: Map<string, RegisterInfo>) {
    this.regs = regs;
  }

  /**
   * Construct a RegisterProfile from parsed drpj JSON.
   */
  static fromJson(json: DrpjProfile): RegisterProfile {
    const roleMap = new Map<string, RegisterRole>();
    // Map each alias_info entry to a RegisterRole
    for (const a of json.alias_info) {
      roleMap.set(a.reg, parseRole(a.role_str));
    }
    // Build RegisterInfo entries
    const regs = new Map<string, RegisterInfo>();
    for (const r of json.reg_info) {
      const role = roleMap.get(r.name) ?? RegisterRole.General;
      const info: RegisterInfo = {
        name: r.name,
        size: r.size,
        role,
        offset: r.offset,
        parent: r.parent,
        aliases: r.aliases,
      };
      regs.set(r.name, info);
    }
    return new RegisterProfile(regs);
  }

  /** Get RegisterInfo by register name. */
  get(name: string): RegisterInfo | undefined {
    return this.regs.get(name);
  }

  /** List all registers in this profile. */
  list(): RegisterInfo[] {
    return Array.from(this.regs.values());
  }
}

/** Translate role_str from drpj to our RegisterRole enum. */
function parseRole(roleStr: string): RegisterRole {
  switch (roleStr) {
    case "SP":
      return RegisterRole.StackPointer;
    case "BP":
      return RegisterRole.BasePointer;
    case "A0":
    case "A1":
    case "A2":
    case "A3":
    case "A4":
    case "A5":
    case "A6":
    case "A7":
      return RegisterRole.Argument;
    case "R0":
    case "R1":
    case "R2":
    case "R3":
      return RegisterRole.ReturnValue;
    case "ZF":
    case "SF":
    case "CF":
    case "OF":
      return RegisterRole.Flags;
    default:
      return RegisterRole.General;
  }
}
