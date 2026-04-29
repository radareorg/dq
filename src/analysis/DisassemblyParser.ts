// src/analysis/DisassemblyParser.ts
// -----------------------------------------------------------------------------
// Parses radare2 basic-block JSON (e.g. pdrj output) into IRInstruction instances.
// Handles ARM64, x86, and other architectures by mapping mnemonics to IROpcode,
// splitting operands, and creating IRRegister/IRConstant operands.
// -----------------------------------------------------------------------------

import {
  IRConstant,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IROperand,
  IRRegister,
} from "../ir/IR.js";
import { registerSizeFromName } from "../arch/ArchUtils.js";

/** Mapping from instruction mnemonic to our coarse IR opcodes. */
const OPCODE_MAP: Record<string, IROpcode> = {
  // Data movement
  mov: IROpcode.Assign,
  movabs: IROpcode.Assign,
  lea: IROpcode.Assign,
  ldr: IROpcode.Assign,
  ldrb: IROpcode.Assign,
  ldrh: IROpcode.Assign,
  ldrsw: IROpcode.Assign,
  ldrd: IROpcode.Assign,
  str: IROpcode.Assign,
  strb: IROpcode.Assign,
  strh: IROpcode.Assign,
  strd: IROpcode.Assign,

  // Arithmetic
  add: IROpcode.Add,
  sub: IROpcode.Sub,
  mul: IROpcode.Mul,
  smull: IROpcode.Mul,
  umull: IROpcode.Mul,
  sdiv: IROpcode.Div,
  udiv: IROpcode.Div,
  mod: IROpcode.Mod,

  // Bitwise
  and: IROpcode.And,
  orr: IROpcode.Or,
  eor: IROpcode.Xor,
  bic: IROpcode.And,
  lsl: IROpcode.Shl,
  lsr: IROpcode.Shr,
  asr: IROpcode.Shr,

  // Comparison
  cmp: IROpcode.Cmp,
  cmn: IROpcode.Cmp,
  tst: IROpcode.Cmp,
  teq: IROpcode.Cmp,

  // Conditional move
  csel: IROpcode.Cmov,
  cset: IROpcode.Cmov,
  cinc: IROpcode.Cmov,
  cinv: IROpcode.Cmov,
  cneg: IROpcode.Cmov,

  // Control flow
  b: IROpcode.Jmp,
  jmp: IROpcode.Jmp,
  bl: IROpcode.Call,
  blr: IROpcode.Call,
  call: IROpcode.Call,
  jal: IROpcode.Call,
  jalr: IROpcode.Call,
  jsr: IROpcode.Call,
  br: IROpcode.Jmp,
  ret: IROpcode.Ret,
  beq: IROpcode.CJmp,
  bne: IROpcode.CJmp,
  bhs: IROpcode.CJmp,
  bhi: IROpcode.CJmp,
  bls: IROpcode.CJmp,
  blo: IROpcode.CJmp,
  bgt: IROpcode.CJmp,
  bge: IROpcode.CJmp,
  blt: IROpcode.CJmp,
  ble: IROpcode.CJmp,
  cbz: IROpcode.CJmp,
  cbnz: IROpcode.CJmp,
  tbz: IROpcode.CJmp,
  tbnz: IROpcode.CJmp,
  // x86 conditional jumps
  je: IROpcode.CJmp,
  jne: IROpcode.CJmp,
  jz: IROpcode.CJmp,
  jnz: IROpcode.CJmp,
  ja: IROpcode.CJmp,
  jae: IROpcode.CJmp,
  jb: IROpcode.CJmp,
  jbe: IROpcode.CJmp,
  jg: IROpcode.CJmp,
  jge: IROpcode.CJmp,
  jl: IROpcode.CJmp,
  jle: IROpcode.CJmp,
};

/**
 * DisassemblyParser
 * Parses each 'op' JSON object from pdrj into an IRInstruction.
 */
export class DisassemblyParser {
  /**
   * Convert a single op JSON from pdrj into IRInstruction.
   * @param opJson JSON object with fields: offset, size, disasm, esil, jump/fail (optional)
   */
  parseOp(opJson: any): IRInstruction {
    const addr = (opJson.offset ?? opJson.addr) as number;
    const size = opJson.size as number;
    const endAddr = addr + size;

    const disasm: string = opJson.disasm || opJson.opcode || "";
    const fallbackParts = this.splitMnemonic(disasm);
    const mnemonicRaw = String(opJson.mnemonic || fallbackParts.mnemonic || "");
    const mnemonic = this.normalizeMnemonic(mnemonicRaw);

    let irOp = OPCODE_MAP[mnemonic] ?? IROpcode.Invalid;
    if (irOp === IROpcode.Invalid && mnemonic.startsWith("cmov")) {
      irOp = IROpcode.Cmov;
    }
    if (irOp === IROpcode.Invalid && mnemonic.startsWith("mov")) {
      irOp = IROpcode.Assign;
    }

    const displayOperands = this.parseOperands(fallbackParts.operands);
    const structuredOperands = this.parseStructuredOperands(opJson.opex);
    const operands = this.shouldUseStructuredOperands(irOp, opJson) &&
        structuredOperands.length > 0
      ? structuredOperands
      : displayOperands;

    const inst = new IRInstruction(
      addr,
      endAddr,
      irOp,
      operands,
      undefined,
      undefined,
      mnemonic,
    );

    // Attach ESIL expression if present
    if (opJson.esil) {
      // Will be wired later by IRBuilder using EsilParser
      (inst as any).esil = opJson.esil;
    }
    (inst as any).disasm = disasm;
    (inst as any).displayOperands = displayOperands;
    if (opJson.opex) {
      (inst as any).opex = opJson.opex;
    }
    const condCode = this.directBranchConditionCode(mnemonic) ||
      this.conditionCode(opJson);
    if (condCode) {
      (inst as any).condCode = condCode;
    }
    const opType = this.operationType(opJson);
    if (opType) (inst as any).opType = opType;
    if (typeof opJson.jump === "number") (inst as any).jump = opJson.jump;
    if (typeof opJson.fail === "number") (inst as any).fail = opJson.fail;
    if (typeof opJson.ptr === "number") {
      (inst as any).ptr = opJson.ptr;
    }
    if (Array.isArray(opJson.refs)) {
      (inst as any).refs = opJson.refs;
    }
    return inst;
  }

  private splitMnemonic(text: string): { mnemonic: string; operands: string } {
    const trimmed = text.trim();
    if (!trimmed) return { mnemonic: "", operands: "" };
    const firstSpace = trimmed.search(/\s/);
    if (firstSpace < 0) return { mnemonic: trimmed, operands: "" };
    return {
      mnemonic: trimmed.slice(0, firstSpace),
      operands: trimmed.slice(firstSpace).trim(),
    };
  }

  private normalizeMnemonic(mnemonic: string): string {
    return mnemonic.split(".").join("").toLowerCase();
  }

  private conditionCode(opJson: any): string | undefined {
    const raw = opJson.cond ?? opJson.opex?.cc;
    return typeof raw === "string" && raw.length > 0
      ? raw.toLowerCase()
      : undefined;
  }

  private directBranchConditionCode(mnemonic: string): string | undefined {
    return ["cbz", "cbnz", "tbz", "tbnz"].includes(mnemonic)
      ? mnemonic
      : undefined;
  }

  private parseStructuredOperands(opex: any): IROperand[] {
    if (!Array.isArray(opex?.operands)) return [];
    return opex.operands
      .map((operand: any) => this.parseStructuredOperand(operand))
      .filter((operand: IROperand | undefined): operand is IROperand =>
        operand !== undefined
      );
  }

  private parseStructuredOperand(operand: any): IROperand | undefined {
    if (!operand || typeof operand !== "object") return undefined;
    switch (operand.type) {
      case "reg":
        return this.registerOperand(operand.value);
      case "imm": {
        const value = this.numericValue(operand.value);
        return value === undefined ? undefined : new IRConstant(value, 64);
      }
      case "mem":
        return this.memoryOperand(operand);
      default: {
        const value = this.numericValue(operand.value);
        if (value !== undefined) return new IRConstant(value, 64);
        return this.registerOperand(operand.value);
      }
    }
  }

  private shouldUseStructuredOperands(irOp: IROpcode, opJson: any): boolean {
    return irOp === IROpcode.Cmp ||
      irOp === IROpcode.Cmov ||
      this.operationType(opJson) === "store";
  }

  private operationType(opJson: any): string | undefined {
    const rawType = typeof opJson.type === "string"
      ? opJson.type.toLowerCase()
      : undefined;
    if (rawType === "store") return "store";

    const operands = this.structuredOperandJson(opJson);
    const hasMem = operands.some((operand) => operand?.type === "mem");
    const writesMem = operands.some((operand) =>
      operand?.type === "mem" && (operand.rw === 2 || operand.rw === 3)
    );
    if (hasMem && (opJson.direction === "write" || writesMem)) {
      return "store";
    }
    return rawType;
  }

  private structuredOperandJson(opJson: any): any[] {
    return Array.isArray(opJson.opex?.operands) ? opJson.opex.operands : [];
  }

  private memoryOperand(operand: any): IRMemoryRef | undefined {
    const base = this.registerOperand(operand.base);
    const index = this.registerOperand(operand.index);
    const offset = this.numericValue(operand.disp ?? operand.offset) ?? 0;
    const scale = this.numericValue(operand.scale) ?? 1;
    const size = this.numericValue(operand.ptrsize ?? operand.refptr);
    if (!base && !index && offset === 0) return undefined;
    return new IRMemoryRef(base, Number(offset), index, Number(scale), size);
  }

  private registerOperand(value: unknown): IRRegister | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    let regSize = 64;
    try {
      regSize = registerSizeFromName(value);
    } catch (e) {
      regSize = 64;
    }
    return new IRRegister(value, regSize);
  }

  private numericValue(value: unknown): number | undefined {
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === "bigint") return Number(value);
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return undefined;
    const sign = trimmed.startsWith("-") ? -1 : 1;
    const body = trimmed.startsWith("-") ? trimmed.slice(1) : trimmed;
    const parsed = body.startsWith("0x")
      ? parseInt(body.slice(2), 16)
      : Number(body);
    return Number.isFinite(parsed) ? sign * parsed : undefined;
  }

  /** Split operand string by commas and map to IRRegister/IRConstant. */
  private parseOperands(text: string): IROperand[] {
    if (!text) return [];
    return text.split(",")
      .map((tok) => tok.trim())
      .filter((tok) => tok.length > 0)
      .map((tok) => {
        const value = this.numericValue(tok);
        if (value !== undefined) {
          return new IRConstant(value, 64);
        }
        return this.registerOperand(tok) ?? new IRRegister(tok, 64);
      });
  }
}
