// src/analysis/DisassemblyParser.ts
// -----------------------------------------------------------------------------
// Parses radare2 basic-block JSON (e.g. pdrj output) into IRInstruction instances.
// Handles ARM64, x86, and other architectures by mapping mnemonics to IROpcode,
// splitting operands, and creating IRRegister/IRConstant operands.
// -----------------------------------------------------------------------------

import { IRConstant, IRInstruction, IROpcode, IRRegister } from "../ir/IR.js";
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

    // Extract mnemonic and operand text from 'disasm'
    const disasm: string = opJson.disasm || opJson.opcode || "";
    const [mnemonicRaw, ...restParts] = disasm.trim().split(/\s+/);
    const mnemonic = mnemonicRaw.replace(".", "").toLowerCase();

    let irOp = OPCODE_MAP[mnemonic] ?? IROpcode.Invalid;
    // Fallback heuristics: treat any mnemonic starting with 'mov' as Assign
    if (irOp === IROpcode.Invalid && mnemonic.startsWith("mov")) {
      irOp = IROpcode.Assign;
    }
    const operandText = restParts.join(" ");
    const operands = this.parseOperands(operandText);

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
    if (typeof opJson.ptr === "number") {
      (inst as any).ptr = opJson.ptr;
    }
    if (Array.isArray(opJson.refs)) {
      (inst as any).refs = opJson.refs;
    }
    return inst;
  }

  /** Split operand string by commas and map to IRRegister/IRConstant. */
  private parseOperands(text: string): (IRRegister | IRConstant)[] {
    if (!text) return [];
    return text.split(",")
      .map((tok) => tok.trim())
      .filter((tok) => tok.length > 0)
      .map((tok) => {
        // Hex or decimal constant?
        if (/^0x[0-9a-f]+$/i.test(tok) || /^-?\d+$/.test(tok)) {
          const val = tok.startsWith("0x")
            ? parseInt(tok, 16)
            : parseInt(tok, 10);
          return new IRConstant(val, 64);
        }
        // Register (e.g., x0, w1, eax, rax)
        // Use centralized heuristic for register size
        let regSize = 64;
        try {
          regSize = registerSizeFromName(tok || "");
        } catch (e) {
          regSize = 64;
        }
        return new IRRegister(tok, regSize);
      });
  }
}
