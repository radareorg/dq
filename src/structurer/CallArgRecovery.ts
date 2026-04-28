// src/analysis/structurer/CallArgRecovery.ts
// Extracted from Structurer.ts - handles recovery of function call arguments

import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import {
  AddrRange,
  AstKind,
  ConstExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { altWidthReg, getDefaultArgRegisters } from "../arch/ArchUtils.js";
import { Radare2Interface } from "../r2/RadareInterface.js";
import { Logger } from "../utils/Logger.js";

/**
 * Handles recovery of function call arguments by analyzing register and stack assignments.
 */
export class CallArgRecovery {
  private log = new Logger("CallArgRecovery");
  private cachedArgRegs: string[] | null = null;
  private r2?: Radare2Interface;

  constructor(r2?: Radare2Interface) {
    this.r2 = r2;
  }

  /**
   * Get the argument registers for the current architecture
   */
  getArgRegisters(): string[] {
    if (this.cachedArgRegs) return this.cachedArgRegs;
    try {
      const prof = (this.r2 as any)?.getRegisterProfile?.();
      const alias = prof?.alias_info as Array<{
        role_str: string;
        reg: string;
      }>;
      if (Array.isArray(alias)) {
        const args = alias
          .filter((a) => /^A(\d+)$/.test(a.role_str))
          .map((a) => ({ idx: parseInt(a.role_str.slice(1), 10), reg: a.reg }))
          .sort((a, b) => a.idx - b.idx)
          .map((a) => a.reg);
        if (args.length > 0) {
          this.cachedArgRegs = args;
          return args;
        }
      }
    } catch (e) {}
    this.cachedArgRegs = getDefaultArgRegisters();
    return this.cachedArgRegs;
  }

  /**
   * Check if we have found at least N arguments in order
   */
  haveAtLeastNArgs(
    found: Map<string, any>,
    order: string[],
    n: number,
  ): boolean {
    let count = 0;
    for (const r of order) {
      const altR = altWidthReg(r);
      if (found.has(r) || (altR && found.has(altR))) count++;
      else break;
      if (count >= n) return true;
    }
    return false;
  }

  /**
   * Recover call arguments for i386/x86 by scanning stack stores
   */
  recoverStackStoreArgs(
    insts: IRInstruction[],
    callIdx: number,
    mapExprFn: (expr: any) => any,
  ): any[] {
    const stores: Array<{ off: number; mapped: any }> = [];

    for (let k = callIdx - 1; k >= Math.max(0, callIdx - 12); k--) {
      try {
        const pi = insts[k];
        if (!pi) continue;

        // Direct pattern match: 'mov dword [esp], str.NAME'
        try {
          const raw = pi.toString();
          if (/dword\s*\[esp/.test(raw)) {
            const m = raw.match(/(str\.[A-Za-z0-9_:\$]+)/);
            if (m && m[1]) {
              return [new VarRefExpr([0, 0], m[1])];
            }
            const mh = raw.match(/0x[0-9a-fA-F]+/);
            if (mh) {
              const addr = Number(mh[0]);
              try {
                const nm = (this.r2 as any)?.getNameAt?.(addr);
                if (nm && typeof nm === "string" && /^str\./.test(nm)) {
                  return [new VarRefExpr([0, 0], nm)];
                }
                const ps = (this.r2 as any)?.getStringAt?.(addr);
                if (ps && ps.string) {
                  return [new ConstExpr([0, 0], ps.string)];
                }
              } catch (e) {}
            }
          }
        } catch (e) {}

        let dst: any, src: any;
        if (pi.expr instanceof AssignExpression) {
          dst = (pi.expr as AssignExpression).dst;
          src = (pi.expr as AssignExpression).src;
        } else if (pi.operands && pi.operands.length >= 2) {
          dst = pi.operands[0];
          src = pi.operands[1];
        } else continue;

        let mr: any = undefined;
        if (dst instanceof MemoryExpression) mr = dst.memref;
        else if (
          dst &&
          (dst as any).base !== undefined &&
          (dst as any).offset !== undefined
        ) {
          mr = dst as any;
        }
        if (!mr || !mr.base || mr.base.name === undefined) continue;

        const bname = String(mr.base.name).toLowerCase();
        if (!/^(sp|esp|rsp)$/.test(bname)) continue;

        let mapped: any = undefined;
        try {
          if (src instanceof ConstantExpression) mapped = mapExprFn(src);
          else if (src instanceof IRConstant) {
            mapped = mapExprFn(new ConstantExpression(src as any));
          } else {
            const sname = src &&
              (src.name ||
                (src.register && src.register.name) ||
                (typeof src.toString === "function"
                  ? src.toString()
                  : undefined));
            if (sname && /^str\./.test(String(sname))) {
              mapped = new VarRefExpr([0, 0], String(sname));
            }
          }
        } catch (e) {}

        if (mapped) {
          const off = Number(mr.offset) || 0;
          stores.push({ off, mapped });
        }
      } catch (e) {}
    }

    if (stores.length > 0) {
      stores.sort((a, b) => a.off - b.off);
      return stores.map((s) => s.mapped);
    }
    return [];
  }

  /**
   * Recover call arguments by scanning backward for register assignments
   */
  recoverRegisterArgs(
    insts: IRInstruction[],
    callIdx: number,
    mapExprFn: (expr: any) => any,
    mapOperandFn: (op: any) => any,
  ): Map<string, any> {
    const argRegNames = this.getArgRegisters();
    const limit = 500;
    const regsToFind = [
      ...argRegNames,
      ...(argRegNames.map((r) => altWidthReg(r)).filter(Boolean) as string[]),
    ];
    const found = new Map<string, any>();

    for (let j = callIdx - 1; j >= 0 && j >= callIdx - limit; j--) {
      const prev = insts[j];
      if (prev.opcode === IROpcode.Cmov) continue;

      if (prev.expr instanceof AssignExpression) {
        const dst = (prev.expr as AssignExpression).dst;
        const src = (prev.expr as AssignExpression).src;
        if (dst instanceof RegisterExpression) {
          const rname = dst.register.name;
          if (regsToFind.includes(rname) && !found.has(rname)) {
            // Special-case x86-64 'lea rdi, str.X'
            if (
              (prev as any).mnemonic === "lea" &&
              prev.operands &&
              prev.operands.length >= 2
            ) {
              found.set(rname, mapOperandFn(prev.operands[1]));
            } else {
              found.set(rname, mapExprFn(src));
            }
            if (this.haveAtLeastNArgs(found, argRegNames, 2)) break;
          }
        }
      }

      // Handle operands-based assignments
      if (
        (!prev.expr || !(prev.expr instanceof AssignExpression)) &&
        prev.operands &&
        prev.operands.length >= 2 &&
        prev.opcode === IROpcode.Assign
      ) {
        const dstOp = prev.operands[0];
        const srcOp = prev.operands[1];
        if (
          dstOp &&
          (dstOp as any).name &&
          regsToFind.includes((dstOp as any).name) &&
          !found.has((dstOp as any).name)
        ) {
          found.set((dstOp as any).name, mapOperandFn(srcOp));
          if (this.haveAtLeastNArgs(found, argRegNames, 2)) break;
        }
      }
    }

    return found;
  }

  /**
   * Build ordered argument list from found register mappings
   */
  buildArgList(found: Map<string, any>): any[] {
    const argRegNames = this.getArgRegisters();
    const args: any[] = [];

    for (const r of argRegNames) {
      if (found.has(r)) args.push(found.get(r));
      else {
        const alt = altWidthReg(r);
        if (alt && found.has(alt)) args.push(found.get(alt));
        else break;
      }
    }

    return args;
  }
}
