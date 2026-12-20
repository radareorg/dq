import { ArchModel } from "../arch/ArchUtils.ts";
import type {
  DelayedTransferAdapter,
  DelayedTransferFact,
} from "../analysis/DelayedControlFlow.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";

const unsigned32 = TypeInfo.integer(32, false);
const callStorage = {
  argumentRegisters: ["o0", "o1", "o2", "o3", "o4", "o5"],
  returnRegister: "o0",
};
const registers = Array.from(
  { length: 32 },
  (_, i) =>
    i === 14
      ? "sp"
      : i === 30
      ? "fp"
      : `${["g", "o", "l", "i"][i >> 3]}${i & 7}`,
);

/** This adapter models SPARC V8 integer views, not register-window rotation. */
export function isSparc32(arch: ArchModel): boolean {
  return ["g0", "o0", "o7", "i0", "i7", "psr", "pc", "npc"].every((name) =>
    arch.isRegister(name) && arch.registerBitWidth(name) === 32
  );
}

function word(op: InstructionInfo): number | undefined {
  return op.size === 4 && typeof op.bytes === "string" &&
      /^[0-9a-f]{8}$/i.test(op.bytes)
    ? Number.parseInt(op.bytes, 16)
    : undefined;
}
const bits = (value: number, offset: number, width: number) =>
  Math.floor(value / 2 ** offset) % 2 ** width;
const signed = (value: number, width: number) =>
  value >= 2 ** (width - 1) ? value - 2 ** width : value;
const constant = (value: number, width = 32) =>
  new ConstantExpression(
    new IRConstant(value, width, TypeInfo.integer(width, false)),
  );
const register = (index: number) =>
  new IRRegister(registers[index], 32, unsigned32);
const value = (index: number): IRExpression =>
  index === 0 ? constant(0) : new RegisterExpression(register(index));
const binary = (op: BinaryOperator, left: IRExpression, right: IRExpression) =>
  new BinaryOpExpression(op, left, right);
const truncate = (expression: IRExpression, width = 32) =>
  binary(BinaryOperator.And, expression, constant(2 ** width - 1, width));
function rhs(instruction: number): IRExpression {
  return bits(instruction, 13, 1)
    ? constant(signed(bits(instruction, 0, 13), 13))
    : value(bits(instruction, 0, 5));
}
function operandMatches(operand: any, index: number, arch: ArchModel): boolean {
  return operand?.type === "reg" && typeof operand.value === "string" &&
    arch.sameRegister(operand.value, registers[index]);
}
function rhsMatches(
  operand: any,
  instruction: number,
  arch: ArchModel,
): boolean {
  return bits(instruction, 13, 1)
    ? operand?.type === "imm" &&
      operand.value === signed(bits(instruction, 0, 13), 13)
    : operandMatches(operand, bits(instruction, 0, 5), arch);
}
function name(op: InstructionInfo): string {
  return String(op.mnemonic ?? op.opcode ?? op.disasm ?? "").split(/\s/)[0]
    .toLowerCase();
}

/**
 * Small, byte-checked integer lift for ESIL-free SPARC backends. Returning
 * undefined leaves unsupported instructions opaque; [] is a proved no-op or
 * the existing IR Cmp abstraction for implicit integer condition codes.
 */
export function liftSparcInstruction(
  op: InstructionInfo,
  arch: ArchModel,
  inst: IRInstruction,
): IRExpression[] | undefined {
  if (!isSparc32(arch) || op.esil) return undefined;
  const code = word(op);
  if (code === undefined) return undefined;
  const operands = op.opex?.operands;
  if (!Array.isArray(operands)) return undefined;
  const rd = bits(code, 25, 5);
  const rs1 = bits(code, 14, 5);
  const top = bits(code, 30, 2);
  const operation = bits(code, 19, 6);
  if (top >= 2 && !bits(code, 13, 1) && bits(code, 5, 8) !== 0) {
    return undefined;
  }
  const emit = (
    source: IRExpression,
    opcode = IROpcode.Assign,
  ): IRExpression[] => {
    inst.opcode = opcode;
    inst.operands = [register(rd)];
    if (rd === 0) {
      if (source instanceof MemoryExpression) return [source];
      inst.opcode = IROpcode.Nop;
      return [];
    }
    return [new AssignExpression(new RegisterExpression(register(rd)), source)];
  };
  if (top === 0 && bits(code, 22, 3) === 4) {
    const immediate = bits(code, 0, 22);
    if (code === 0x01000000 && name(op) === "nop" && operands.length === 0) {
      inst.opcode = IROpcode.Nop;
      return [];
    }
    if (
      name(op) !== "sethi" || operands.length !== 2 ||
      operands[0]?.type !== "imm" || operands[0].value !== immediate ||
      !operandMatches(operands[1], rd, arch)
    ) return undefined;
    return emit(constant(immediate * 1024));
  }
  if (top === 2) {
    if (
      operation === 0x14 && rd === 0 && name(op) === "cmp" &&
      operands.length === 2 && operandMatches(operands[0], rs1, arch) &&
      rhsMatches(operands[1], code, arch)
    ) {
      inst.opcode = IROpcode.Cmp;
      inst.operands = [
        register(rs1),
        bits(code, 13, 1)
          ? new IRConstant(signed(bits(code, 0, 13), 13), 32, unsigned32)
          : register(bits(code, 0, 5)),
      ];
      inst.setsFlags = true;
      return [];
    }
    const operators: Record<number, [string, BinaryOperator]> = {
      0: ["add", BinaryOperator.Add],
      1: ["and", BinaryOperator.And],
      2: ["or", BinaryOperator.Or],
      3: ["xor", BinaryOperator.Xor],
      4: ["sub", BinaryOperator.Sub],
    };
    const operator = operators[operation];
    if (!operator) return undefined; // cc, carry, traps and window operations
    if (operation === 2 && rs1 === 0 && name(op) === "mov") {
      if (
        operands.length !== 2 || !rhsMatches(operands[0], code, arch) ||
        !operandMatches(operands[1], rd, arch)
      ) return undefined;
      return emit(truncate(rhs(code)));
    }
    if (
      name(op) !== operator[0] || operands.length !== 3 ||
      !operandMatches(operands[0], rs1, arch) ||
      !rhsMatches(operands[1], code, arch) ||
      !operandMatches(operands[2], rd, arch)
    ) return undefined;
    return emit(truncate(binary(operator[1], value(rs1), rhs(code))));
  }
  if (top === 3) {
    const memoryOps: Record<number, [string, number, boolean]> = {
      0: ["ld", 32, false],
      1: ["ldub", 8, false],
      2: ["lduh", 16, false],
      4: ["st", 32, true],
      5: ["stb", 8, true],
      6: ["sth", 16, true],
    };
    const memory = memoryOps[operation];
    if (!memory || name(op) !== memory[0] || operands.length !== 2) {
      return undefined;
    }
    const [, width, store] = memory;
    const address = operands[store ? 1 : 0];
    if (
      !operandMatches(operands[store ? 0 : 1], rd, arch) ||
      address?.type !== "mem" || typeof address.index === "number" ||
      !arch.sameRegister(address.base, registers[rs1]) ||
      (address.disp ?? 0) !==
        (bits(code, 13, 1) ? signed(bits(code, 0, 13), 13) : 0)
    ) return undefined;
    const index = bits(code, 13, 1) ? undefined : bits(code, 0, 5);
    if (
      index !== undefined && index !== 0 &&
      !arch.sameRegister(address.index, registers[index])
    ) return undefined;
    if ((index === undefined || index === 0) && address.index) return undefined;
    const ref = new IRMemoryRef(
      rs1 === 0 ? undefined : register(rs1),
      address.disp ?? 0,
      index === undefined || index === 0 ? undefined : register(index),
      1,
      width,
      TypeInfo.integer(width, false),
    );
    if (store) {
      inst.opcode = IROpcode.Assign;
      inst.operands = [ref, register(rd)];
      return [
        new AssignExpression(
          new MemoryExpression(ref),
          truncate(value(rd), width),
        ),
      ];
    }
    return emit(new MemoryExpression(ref));
  }
  return undefined;
}

function comparison(
  condition: number,
  prior: readonly IRInstruction[],
  arch: ArchModel,
): IRExpression | undefined {
  const operators: Partial<Record<number, BinaryOperator>> = {
    1: BinaryOperator.Eq,
    9: BinaryOperator.Ne,
    2: BinaryOperator.Le,
    10: BinaryOperator.Gt,
    3: BinaryOperator.Lt,
    11: BinaryOperator.Ge,
    4: BinaryOperator.Le,
    12: BinaryOperator.Gt,
    5: BinaryOperator.Lt,
    13: BinaryOperator.Ge,
  };
  const operator = operators[condition];
  if (!operator) return undefined;
  for (let i = prior.length - 1; i >= 0; i--) {
    const candidate = prior[i];
    if (
      instructionHasStateBarrier(candidate) || candidate.unlifted?.length ||
      candidate.isCall() || candidate.isJump() || candidate.isReturn()
    ) return undefined;
    const raw = {
      addr: candidate.addr,
      bytes: (candidate as any).bytes,
      size: candidate.endAddr - candidate.addr,
      mnemonic: candidate.mnemonic,
      opex: (candidate as any).opex,
    } as InstructionInfo;
    const probe = new IRInstruction(
      candidate.addr,
      candidate.endAddr,
      IROpcode.Invalid,
    );
    if (liftSparcInstruction(raw, arch, probe) === undefined) return undefined;
    if (candidate.opcode === IROpcode.Cmp) {
      if (probe.opcode !== IROpcode.Cmp) return undefined;
      const [left, right] = probe.operands;
      const source = (operand: unknown): IRExpression | undefined =>
        operand instanceof IRRegister
          ? operand.name === "g0"
            ? constant(0)
            : new RegisterExpression(operand)
          : operand instanceof IRConstant
          ? new ConstantExpression(operand)
          : undefined;
      let lhs = source(left);
      let rhs = source(right);
      if (!lhs || !rhs) return undefined;
      const reads = [left, right].filter((operand): operand is IRRegister =>
        operand instanceof IRRegister
      );
      if (
        prior.slice(i + 1).some((inst) =>
          instructionExprs(inst).some((effect) =>
            effect instanceof AssignExpression &&
            effect.dst instanceof RegisterExpression &&
            reads.some((read) =>
              arch.overlappingRegisters(read.name).has(
                (effect.dst as RegisterExpression).register.name,
              )
            )
          )
        )
      ) return undefined;
      if ([2, 3, 10, 11].includes(condition)) {
        lhs = binary(BinaryOperator.SignExt, lhs, constant(32));
        rhs = binary(BinaryOperator.SignExt, rhs, constant(32));
      } else {
        lhs = truncate(lhs);
        rhs = truncate(rhs);
      }
      return binary(operator, lhs, rhs);
    }
    // Unknown/multiple/conditional effects cannot prove flags unchanged.
    if (
      candidate.setsFlags ||
      instructionExprs(candidate).some((effect) =>
        !(effect instanceof AssignExpression)
      )
    ) return undefined;
  }
  return undefined;
}

/** SPARC V8 delayed CTIs, proven from their encoding rather than r2 delay/type. */
export const sparcDelayAdapter: DelayedTransferAdapter = {
  name: "sparc-v8-delayed-transfer",
  slotSizes: () => [4],
  recognizes(op, arch) {
    if (!isSparc32(arch)) return false;
    const code = word(op);
    return code !== undefined && (bits(code, 30, 2) === 1 ||
      bits(code, 30, 2) === 0 && bits(code, 22, 3) === 2 ||
      bits(code, 30, 2) === 2 && bits(code, 19, 6) === 0x38);
  },
  decode(op, inst, arch, _parser, prior): DelayedTransferFact | undefined {
    const code = word(op);
    if (
      !isSparc32(arch) || code === undefined || !Number.isSafeInteger(inst.addr)
    ) return undefined;
    const before: IRExpression[] = [];
    const base = {
      before,
      slotSizes: [4],
      targetWidth: 32,
      execution: "always" as const,
      provenance: "sparc-v8-instruction-encoding",
    };
    if (bits(code, 30, 2) === 1) {
      const target = (inst.addr + signed(bits(code, 0, 30), 30) * 4) >>> 0;
      if (name(op) !== "call" || op.jump !== target) return undefined;
      before.push(
        new AssignExpression(
          new RegisterExpression(register(15)),
          constant(inst.addr),
        ),
      );
      return { ...base, kind: "call", target: constant(target), callStorage };
    }
    if (bits(code, 30, 2) === 0 && bits(code, 22, 3) === 2) {
      const condition = bits(code, 25, 4);
      const annul = bits(code, 29, 1) !== 0;
      const target = (inst.addr + signed(bits(code, 0, 22), 22) * 4) >>> 0;
      if (!/^b[a-z]+(?:,a)?$/.test(name(op)) || op.jump !== target) {
        return undefined;
      }
      const predicate = condition === 8
        ? undefined
        : condition === 0
        ? constant(0)
        : comparison(condition, prior, arch);
      if (condition !== 8 && predicate === undefined) return undefined;
      return {
        ...base,
        kind: "branch",
        target: constant(target),
        predicate,
        execution: !annul
          ? "always"
          : condition === 0 || condition === 8
          ? "never"
          : "taken-only",
      };
    }
    if (bits(code, 30, 2) === 2 && bits(code, 19, 6) === 0x38) {
      const rd = bits(code, 25, 5);
      const rs1 = bits(code, 14, 5);
      if (!bits(code, 13, 1) && bits(code, 5, 8) !== 0) return undefined;
      const operands = op.opex?.operands;
      const returning = [15, 31].includes(rs1) && rd === 0 &&
        bits(code, 13, 1) === 1 && bits(code, 0, 13) === 8;
      if (returning) {
        if (
          name(op) !== (rs1 === 15 ? "retl" : "ret") ||
          !Array.isArray(operands) || operands.length !== 0
        ) return undefined;
      } else {
        // The V8 opex omits register indices; keep those transfers opaque
        // until their complete address has independent source proof.
        if (
          !bits(code, 13, 1) || !Array.isArray(operands) ||
          operands.length !== 1 ||
          name(op) !== (rd === 15 ? "call" : "jmp") ||
          operands[0]?.type !== "mem" ||
          !arch.sameRegister(operands[0].base, registers[rs1]) ||
          (operands[0].disp ?? 0) !== signed(bits(code, 0, 13), 13)
        ) return undefined;
      }
      const target = truncate(
        binary(BinaryOperator.Add, value(rs1), rhs(code)),
      );
      if (rd === 15) {
        before.push(
          new AssignExpression(
            new RegisterExpression(register(rd)),
            constant(inst.addr),
          ),
        );
        return { ...base, kind: "call", target, callStorage };
      }
      if (rd !== 0) return undefined;
      return {
        ...base,
        kind: returning ? "return" : "branch",
        target,
        ...(returning
          ? { returnAddressBias: 8, returnAddressRegister: registers[rs1] }
          : {}),
      };
    }
    return undefined;
  },
};
