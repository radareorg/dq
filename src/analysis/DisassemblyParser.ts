// src/analysis/DisassemblyParser.ts
// -----------------------------------------------------------------------------
// Parses radare2 basic-block op JSON (agfj/aoj) into IRInstruction instances.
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
} from "../ir/IR.ts";
import type {
  DecodedOperand,
  DecodedOperandDetails,
  InstructionInfo,
} from "../r2/RadareInterface.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import {
  implicitUnitStep,
  isCompareBranchMnemonic,
  isLeaMnemonic,
  mnemonicToIROpcode,
  normalizeMnemonic,
} from "../arch/Instructions.ts";
import { parseCSharpMethodSignature } from "../semantics/CSharpTypes.ts";

const operandBytes: Record<string, number> = {
  byte: 1,
  word: 2,
  dword: 4,
  qword: 8,
};

/**
 * DisassemblyParser
 * Parses each op JSON object (agfj/aoj) into an IRInstruction.
 */
export class DisassemblyParser {
  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  /**
   * Convert a single op JSON into an IRInstruction.
   * @param opJson JSON object with fields: offset, size, disasm, esil, jump/fail (optional)
   */
  parseOp(opJson: Partial<InstructionInfo>): IRInstruction {
    const addr = (opJson.offset ?? opJson.addr) as number;
    const size = opJson.size as number;
    const endAddr = addr + size;

    const disasm: string = opJson.disasm || opJson.opcode || "";
    const packet = opJson.opex?.packet !== undefined;
    const fallbackParts = packet
      ? { mnemonic: "packet", operands: "" }
      : this.splitMnemonic(disasm);
    const mnemonicRaw = String(
      packet ? "packet" : opJson.mnemonic || fallbackParts.mnemonic || "",
    );
    const mnemonic = normalizeMnemonic(mnemonicRaw);

    // Prefer radare2's operation class where it carries more information than
    // a mnemonic table.  Some architectures have several call mnemonics: for
    // example, NDS32 `jral lp, ta` is classified as `rcall`, not `call`.
    // Keeping it as a Call also prevents its ESIL link-register write from
    // being emitted as a bogus indirect call.
    const irOp = this.opcodeFromOperationType(opJson) ??
      mnemonicToIROpcode(mnemonic);

    const displayOperands = this.parseOperands(fallbackParts.operands);
    const structuredOperands = this.parseStructuredOperands(
      opJson.opex,
      String(opJson.disasm ?? opJson.opcode ?? ""),
    );
    // Prefer r2's structured opex operands for every opcode; the comma-split
    // of display text shreds memory operands like "[rbp + rcx*4]" and is only
    // kept as a low-confidence fallback when opex is absent or malformed
    // (an operand entry that fails to parse marks the whole list malformed).
    const opexOperandCount = Array.isArray(opJson.opex?.operands)
      ? opJson.opex.operands.length
      : 0;
    const useStructured = structuredOperands.length > 0 &&
      structuredOperands.length === opexOperandCount;
    const inst = new IRInstruction(
      addr,
      endAddr,
      irOp,
      useStructured ? structuredOperands : displayOperands,
      undefined,
      undefined,
      mnemonic,
    );
    if (
      !useStructured && (implicitUnitStep(inst) ||
        displayOperands.length === 2 &&
          (isLeaMnemonic(mnemonic) || irOp === IROpcode.Cmov))
    ) {
      const last = displayOperands.at(-1);
      if (last instanceof IRRegister) {
        const memory = this.fixedMemoryOperand(last.name);
        if (memory) inst.operands = [...displayOperands.slice(0, -1), memory];
      }
    }

    // The comma-split display list separates a trailing [base, offset].
    // Recover only a complete fixed address. Keep the display list intact.
    if (
      !useStructured && !opJson.esil && fallbackParts.operands.includes("[")
    ) {
      const slot = fallbackParts.operands.match(
        /(?:^|,\s*)\[\s*([a-z]\w*)\s*,\s*#?(-?(?:0x[\da-f]+|\d+))\s*\]$/i,
      );
      if (slot) {
        const offset = this.numericValue(slot[2]);
        if (offset !== undefined && Number.isSafeInteger(offset)) {
          const base = this.registerOperand(slot[1]);
          inst.operands = [
            ...displayOperands.slice(0, -2),
            new IRMemoryRef(base, offset),
          ];
        }
      }
    }

    // Attach ESIL expression if present
    if (opJson.esil) {
      // Will be wired later by IRBuilder using EsilParser
      inst.esil = opJson.esil;
    }
    inst.disasm = disasm;
    if (typeof opJson.bytes === "string") inst.bytes = opJson.bytes;
    inst.displayOperands = displayOperands;
    const explicitCallArgs = this.explicitCallRegisters(
      mnemonic,
      fallbackParts.operands,
    );
    if (explicitCallArgs) {
      inst.explicitCallArgRegisters = explicitCallArgs;
    }
    const javaCallTarget = this.javaCallTarget(
      mnemonic,
      fallbackParts.operands,
    );
    if (javaCallTarget) inst.callTarget = javaCallTarget;
    const csharpCallTarget = this.csharpCallTarget(
      mnemonic,
      fallbackParts.operands,
    );
    if (csharpCallTarget) inst.callTarget = csharpCallTarget;
    // Provenance: "opex" operands are structured facts from r2; "text"
    // operands came from the comma-split fallback and are low-confidence.
    inst.operandSource = useStructured ? "opex" : "text";
    if (opJson.opex) {
      inst.opex = opJson.opex;
    }
    const condCode = this.directBranchConditionCode(mnemonic) ||
      this.conditionCode(opJson);
    if (condCode) {
      inst.condCode = condCode;
    }
    const opType = this.operationType(opJson);
    if (opType) inst.opType = opType;
    if (typeof opJson.jump === "number") inst.jump = opJson.jump;
    if (typeof opJson.fail === "number") inst.fail = opJson.fail;
    if (typeof opJson.ptr === "number") {
      inst.ptr = opJson.ptr;
    }
    if (typeof opJson.ptrsize === "number") {
      inst.ptrsize = opJson.ptrsize;
    }
    if (Array.isArray(opJson.refs)) {
      inst.refs = opJson.refs;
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

  private conditionCode(opJson: Partial<InstructionInfo>): string | undefined {
    // Some decoders report "always" even when opex carries the predicate.
    for (const raw of [opJson.cond, opJson.opex?.cc]) {
      if (typeof raw !== "string") continue;
      const code = raw.toLowerCase();
      if (code && code !== "al") return code;
    }
  }

  private directBranchConditionCode(mnemonic: string): string | undefined {
    return isCompareBranchMnemonic(mnemonic) ? mnemonic : undefined;
  }

  private parseStructuredOperands(
    opex: DecodedOperandDetails | undefined,
    text = "",
  ): IROperand[] {
    if (!Array.isArray(opex?.operands)) return [];
    return opex.operands
      .map((operand) => this.parseStructuredOperand(operand, text))
      .filter((operand: IROperand | undefined): operand is IROperand =>
        operand !== undefined
      );
  }

  private parseStructuredOperand(
    operand: DecodedOperand,
    text = "",
  ): IROperand | undefined {
    if (!operand || typeof operand !== "object") return undefined;
    switch (operand.type) {
      case "reg":
        return this.registerOperand(operand.value);
      case "imm": {
        const value = this.numericValue(operand.value);
        return value === undefined
          ? undefined
          : new IRConstant(this.exactImmediate(value, text), 64);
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

  private operationType(opJson: Partial<InstructionInfo>): string | undefined {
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

  private opcodeFromOperationType(
    opJson: Partial<InstructionInfo>,
  ): IROpcode | undefined {
    const type = typeof opJson.type === "string"
      ? opJson.type.toLowerCase()
      : "";
    switch (type) {
      case "nop":
        // A disabled transfer can still display a branch mnemonic.
        return IROpcode.Nop;
      case "call":
      case "rcall":
      case "ucall":
      case "ccall":
        return IROpcode.Call;
      case "ret":
        return IROpcode.Ret;
      case "jmp":
      case "rjmp":
      case "ujmp":
        return IROpcode.Jmp;
      case "cjmp":
      case "ucjmp":
        return IROpcode.CJmp;
      case "cmov":
        return IROpcode.Cmov;
      default:
        return undefined;
    }
  }

  private structuredOperandJson(
    opJson: Partial<InstructionInfo>,
  ): DecodedOperand[] {
    return Array.isArray(opJson.opex?.operands) ? opJson.opex.operands : [];
  }

  private memoryOperand(operand: DecodedOperand): IRMemoryRef | undefined {
    const base = this.registerOperand(operand.base);
    const index = this.registerOperand(operand.index);
    const offset = this.numericValue(operand.disp ?? operand.offset) ?? 0;
    let scale = this.numericValue(operand.scale) ?? 1;
    // ARM64 spells the index scaling as a shift ("[x1, x12, lsl 3]"); a left
    // shift by n multiplies the index by 2^n.
    const shift = operand.shift;
    if (
      index && scale === 1 && shift && typeof shift === "object" &&
      String(shift.type).toLowerCase() === "lsl"
    ) {
      const amount = this.numericValue(shift.value);
      if (amount !== undefined && amount >= 0 && amount < 32) {
        scale = 2 ** amount;
      }
    }
    const size = this.numericValue(
      operand.ptrsize ?? operand.refptr ?? operand.size,
    );
    if (!base && !index && offset === 0) return undefined;
    return new IRMemoryRef(
      base,
      Number(offset),
      index,
      Number(scale),
      size,
      undefined,
      "bytes",
    );
  }

  private registerOperand(value: unknown): IRRegister | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    return new IRRegister(value, this.arch.registerBitWidth(value));
  }

  /**
   * JSON numbers past 2^53 lose their low bits (`tst x1, 0x2000000000000000`
   * reads back as 2305843009213694000). The disassembly text keeps the exact
   * literal: use it when it rounds to the same double.
   */
  private exactImmediate(value: number, text: string): number | bigint {
    if (Number.isSafeInteger(value)) return value;
    for (const token of text.match(/-?(?:0x[0-9a-f]+|\d+)/gi) ?? []) {
      const negative = token.startsWith("-");
      const exact = BigInt(negative ? token.slice(1) : token);
      const signed = negative ? -exact : exact;
      if (Number(signed) === value) return signed;
      if (Number(BigInt.asIntN(64, signed)) === value) {
        return BigInt.asIntN(64, signed);
      }
    }
    return value;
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

  /** Text fallback for a complete fixed address. Never discard index terms. */
  private fixedMemoryOperand(text: string): IRMemoryRef | undefined {
    const match = text.match(
      /^(?:(byte|word|dword|qword)\s+(?:ptr\s+)?)?\[\s*([a-z][a-z0-9]*)\s*(?:([+-])\s*(0x[0-9a-f]+|\d+))?\s*\]$/i,
    );
    if (!match) return;
    const [, width, base, sign, displacement] = match;
    const offset = Number(displacement ?? 0);
    if (!Number.isSafeInteger(offset)) return;
    return this.memoryOperand({
      base,
      disp: sign === "-" ? -offset : offset,
      size: width && operandBytes[width.toLowerCase()],
    });
  }

  /** Split operand string by commas and map to IRRegister/IRConstant. */
  private parseOperands(text: string): IROperand[] {
    if (!text) return [];
    return text.split(",")
      .map((tok) => tok.trim())
      .filter((tok) => tok.length > 0)
      .map((tok) => {
        const value = this.numericValue(
          tok.startsWith("#") ? tok.slice(1) : tok,
        );
        if (value !== undefined) {
          return new IRConstant(value, 64);
        }
        return this.registerOperand(tok) ?? new IRRegister(tok, 64);
      });
  }

  /**
   * Dalvik invokes carry their argument registers in the instruction itself,
   * independent of a platform calling convention. Preserve that authoritative
   * ordered list for call-site analysis. Both `{v0, v2}` and the `/range`
   * spelling `{v0 .. v4}` are accepted.
   */
  private explicitCallRegisters(
    mnemonic: string,
    operands: string,
  ): string[] | undefined {
    if (!/^invoke-/.test(mnemonic)) return undefined;
    const match = operands.match(/^\s*\{([^}]*)\}/);
    if (!match) return undefined;
    const body = match[1].trim();
    if (!body) return [];

    const range = body.match(/^([vp])(\d+)\s*\.\.\s*\1(\d+)$/i);
    if (range) {
      const start = Number(range[2]);
      const end = Number(range[3]);
      if (end < start || end - start > 255) return undefined;
      return Array.from(
        { length: end - start + 1 },
        (_, index) => `${range[1]}${start + index}`,
      );
    }

    const registers = body.split(",").map((value) => value.trim());
    return registers.every((value) => /^[vp]\d+$/i.test(value))
      ? registers
      : undefined;
  }

  /** Exact descriptor embedded in a Dalvik invoke, including interface calls. */
  private javaCallTarget(
    mnemonic: string,
    operands: string,
  ): string | undefined {
    if (!/^invoke-/.test(mnemonic)) return undefined;
    const match = operands.match(
      /^\s*\{[^}]*\}\s*,\s*(L.+\)[^\s]+)\s+;\s+0x[0-9a-f]+\s*$/i,
    );
    if (!match) return undefined;
    const raw = match[1];
    const open = raw.indexOf("(");
    const separator = open >= 0 ? raw.lastIndexOf(".", open) : -1;
    if (separator < 1) return undefined;
    return `${raw.slice(0, separator)}.method.${raw.slice(separator + 1)}`;
  }

  /** Canonical CLR signature embedded in call/callvirt/newobj instructions. */
  private csharpCallTarget(
    mnemonic: string,
    operands: string,
  ): string | undefined {
    if (!/^(?:call|callvirt|newobj)$/.test(mnemonic)) return undefined;
    const target = operands.trim();
    return parseCSharpMethodSignature(target) ? target : undefined;
  }
}
