import { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import type { InstructionInfo } from "../r2/RadareInterface.ts";
import { BinaryOperator as B, UnaryOperator as U } from "../ir/IRTypes.ts";

/** The distinctive STM8 register bank also identifies raw, headerless input. */
export function isStm8(arch: ArchModel): boolean {
  return arch.programCounterName() === "pc" &&
    ["a", "xl", "xh", "yl", "yh"].every((r) =>
      arch.isRegister(r) && arch.registerBitWidth(r) === 8
    ) && ["x", "y"].every((r) => arch.registerBitWidth(r) === 16) &&
    arch.isRegister("cc");
}

const widths: Record<string, number> = {
  a: 8,
  x: 16,
  y: 16,
  xl: 8,
  xh: 8,
  yl: 8,
  yh: 8,
  sp: 16,
  cc: 8,
  pc: 24,
};
const reg = (name: string, bits = widths[name] ?? 8) =>
  new RegisterExpression(
    new IRRegister(name, bits, TypeInfo.integer(bits, false)),
  );
const c = (value: number, bits = 16) =>
  new ConstantExpression(
    new IRConstant(value, bits, TypeInfo.integer(bits, false)),
  );
const bin = (op: B, left: IRExpression, right: IRExpression) =>
  new BinaryOpExpression(op, left, right);
const assign = (dst: IRExpression, src: IRExpression) =>
  new AssignExpression(dst, src);
const not = (value: IRExpression) => new UnaryOpExpression(U.LogicalNot, value);
const flag = (name: string) => reg(`stm8_${name}`);
const mask = (value: IRExpression, bits: number) =>
  bin(B.And, value, c(2 ** bits - 1, bits));

function operand(text: string, bits: number): IRExpression | undefined {
  if (Object.prototype.hasOwnProperty.call(widths, text)) return reg(text);
  if (/^0x[\da-f]+$/i.test(text)) return c(Number(text), bits);
  const memory = /^\[(?:(x|y|sp)(?: \+ (0x[\da-f]+))?|(0x[\da-f]+))\]$/i
    .exec(text);
  if (!memory) return undefined;
  return new MemoryExpression(
    new IRMemoryRef(
      memory[1] ? reg(memory[1]).register : undefined,
      Number(memory[2] ?? memory[3] ?? 0),
      undefined,
      1,
      bits,
      TypeInfo.integer(bits, false),
    ),
  );
}

function byteAt(value: MemoryExpression, offset: number): MemoryExpression {
  const m = value.memref;
  return new MemoryExpression(
    new IRMemoryRef(
      m.base,
      m.offset + offset,
      m.index,
      m.scale,
      8,
      TypeInfo.integer(8, false),
    ),
  );
}

/** STM8 words in memory are big endian, independently of the host r2 profile. */
function read(value: IRExpression, bits: number): IRExpression {
  if (
    value instanceof RegisterExpression &&
    /^[xy][lh]$/.test(value.register.name)
  ) {
    const name = value.register.name;
    const word = reg(name[0]);
    return mask(name[1] === "h" ? bin(B.Shr, word, c(8)) : word, 8);
  }
  return bits === 16 && value instanceof MemoryExpression
    ? bin(B.Or, bin(B.Shl, byteAt(value, 0), c(8)), byteAt(value, 1))
    : value;
}

function write(
  dst: IRExpression,
  src: IRExpression,
  bits: number,
): IRExpression[] {
  if (
    dst instanceof RegisterExpression && /^[xy][lh]$/.test(dst.register.name)
  ) {
    const name = dst.register.name, word = reg(name[0]);
    const high = name[1] === "h";
    const byte = mask(src, 8);
    return [
      assign(
        word,
        bin(
          B.Or,
          bin(B.And, word, c(high ? 255 : 0xff00)),
          high ? bin(B.Shl, byte, c(8)) : byte,
        ),
      ),
    ];
  }
  return bits === 16 && dst instanceof MemoryExpression
    ? [
      assign(byteAt(dst, 0), bin(B.Shr, src, c(8))),
      assign(byteAt(dst, 1), mask(src, 8)),
    ]
    : [assign(dst, src)];
}

function nz(value: IRExpression, bits: number): IRExpression[] {
  return [
    assign(flag("z"), bin(B.Eq, value, c(0))),
    assign(flag("n"), bin(B.Ne, bin(B.And, value, c(2 ** (bits - 1))), c(0))),
  ];
}

const branchConditions: Record<string, () => IRExpression> = {
  jreq: () => flag("z"),
  jrne: () => not(flag("z")),
  jrc: () => flag("c"),
  jrnc: () => not(flag("c")),
  jrmi: () => flag("n"),
  jrpl: () => not(flag("n")),
  jrv: () => flag("v"),
  jrnv: () => not(flag("v")),
  jrugt: () => not(bin(B.LogOr, flag("c"), flag("z"))),
  jrule: () => bin(B.LogOr, flag("c"), flag("z")),
  jrsge: () => bin(B.Eq, flag("n"), flag("v")),
  jrslt: () => bin(B.Ne, flag("n"), flag("v")),
  jrsgt: () => bin(B.LogAnd, not(flag("z")), bin(B.Eq, flag("n"), flag("v"))),
  jrsle: () => bin(B.LogOr, flag("z"), bin(B.Ne, flag("n"), flag("v"))),
};

/** MUL reads XL/YL and A, writes the full word, and clears H/C only. */
export function liftStm8Multiply(
  raw: Pick<InstructionInfo, "bytes" | "size">,
): IRExpression[] | undefined {
  const bytes = raw.bytes?.toLowerCase();
  const index = bytes === "42" && raw.size === 1
    ? "x"
    : bytes === "9042" && raw.size === 2
    ? "y"
    : undefined;
  if (!index) return;
  return [
    assign(
      reg(index),
      new BinaryOpExpression(
        B.Mul,
        mask(reg(index), 8),
        reg("a"),
        integerSemantics(16, false),
      ),
    ),
    assign(reg("cc"), bin(B.And, reg("cc"), c(0xee, 8))),
    assign(flag("h"), c(0, 8)),
    assign(flag("c"), c(0, 8)),
  ];
}

/**
 * Guarded fallback for r2 versions without STM8 ESIL. Prefixes selecting
 * pointer-indirect modes are deliberately excluded: their display text can
 * look identical to a direct access. Unsupported operations are barriers.
 */
export function liftStm8Instruction(
  raw: any,
  inst: IRInstruction,
): IRExpression[] {
  const text = String(raw.opcode ?? raw.disasm ?? "").trim().toLowerCase();
  const match = /^(\w+)(?:\s+(.+))?$/.exec(text);
  const mnemonic = match?.[1] ?? "";
  const args = match?.[2]?.split(/,\s*/) ?? [];
  const bytes = String(raw.bytes ?? "").toLowerCase();
  const unknown = (): IRExpression[] => {
    inst.unlifted = ["<stm8-instruction>"];
    return [
      new UnknownEffectExpression(
        `unsupported STM8 instruction at 0x${
          inst.addr.toString(16)
        }: ${text} (bytes: ${bytes})`,
        inst.unlifted,
      ),
    ];
  };
  if (!/^(?:[\da-f]{2})+$/.test(bytes) || bytes.length !== raw.size * 2) {
    return unknown();
  }
  const multiply = liftStm8Multiply(raw);
  if (multiply) {
    inst.opcode = IROpcode.Mul;
    inst.setsFlags = true;
    return multiply;
  }
  if (mnemonic === "nop") {
    inst.opcode = IROpcode.Nop;
    return [];
  }
  if (/^(?:ret|retf)$/.test(mnemonic)) {
    inst.opcode = IROpcode.Ret;
    return [];
  }
  if (/^(?:call|callr|callf)$/.test(mnemonic) && typeof raw.jump === "number") {
    inst.opcode = IROpcode.Call;
    return [];
  }
  if (/^(?:jra|jp|jpf)$/.test(mnemonic) && typeof raw.jump === "number") {
    inst.opcode = IROpcode.Jmp;
    return [];
  }
  if (branchConditions[mnemonic] && typeof raw.jump === "number") {
    inst.opcode = IROpcode.CJmp;
    return [
      new ConditionalEffectExpression(branchConditions[mnemonic](), [
        assign(reg("pc"), c(raw.jump, 24)),
      ]),
    ];
  }
  if (/^(?:bset|bres|bcpl|btjt|btjf)$/.test(mnemonic)) {
    const memory = operand(args[0] ?? "", 8);
    const bit = Number(args[1]);
    if (
      !(memory instanceof MemoryExpression) || memory.memref.base ||
      !Number.isInteger(bit) || bit < 0 || bit > 7 ||
      !/^(?:72|90)/.test(bytes)
    ) return unknown();
    const bitMask = c(1 << bit, 8);
    if (mnemonic === "btjt" || mnemonic === "btjf") {
      if (typeof raw.jump !== "number") return unknown();
      inst.opcode = IROpcode.CJmp;
      // BTJx also copies the tested bit to C, even on the fallthrough path.
      return [
        assign(flag("c"), bin(B.Ne, bin(B.And, memory, bitMask), c(0))),
        new ConditionalEffectExpression(
          mnemonic === "btjt" ? flag("c") : not(flag("c")),
          [assign(reg("pc"), c(raw.jump, 24))],
        ),
      ];
    }
    inst.opcode = IROpcode.Assign;
    return [assign(
      memory,
      bin(
        mnemonic === "bset" ? B.Or : mnemonic === "bres" ? B.And : B.Xor,
        memory,
        mnemonic === "bres" ? c(255 ^ (1 << bit), 8) : bitMask,
      ),
    )];
  }
  // 72 4x/5x are direct long-indexed/direct unary operations; 72 3x/6x
  // select pointer-indirect operands and must not use the text fallback.
  if (/^(?:91|92)/.test(bytes) || /^72/.test(bytes) && !/^72[45]/.test(bytes)) {
    return unknown();
  }
  const bits = /w$/.test(mnemonic) || args[0] === "sp" ? 16 : 8;
  const dst = operand(args[0] ?? "", bits);
  const src = operand(args[1] ?? "", bits);
  if (
    /^(?:add|adc|sub|sbc|addw|subw|inc|incw|dec|decw)$/.test(mnemonic) && dst
  ) {
    const increment = /^(?:inc|dec)/.test(mnemonic);
    if (!increment && !src) return unknown();
    inst.opcode = IROpcode.Assign;
    const subtract = /^(?:sub|sbc|dec)/.test(mnemonic);
    const operation = subtract ? B.Sub : B.Add;
    if (args[0] === "sp") {
      return write(dst, mask(bin(operation, dst, src!), 16), 16);
    }
    const left = reg(`stm8_lhs${bits}_${inst.addr.toString(16)}`, bits);
    const right = reg(`stm8_rhs${bits}_${inst.addr.toString(16)}`, bits);
    const result = reg(`stm8_result${bits}_${inst.addr.toString(16)}`, bits);
    const carry = mnemonic === "adc" || mnemonic === "sbc";
    // Preserve the full sum until C has been computed. The constant is
    // deliberately the left operand: integer folding uses its width.
    const wideBits = bits === 8 ? 16 : 32;
    const wide = (value: IRExpression) =>
      bin(B.And, c(2 ** wideBits - 1, wideBits), value);
    const rhs = carry ? bin(B.Add, wide(right), wide(flag("c"))) : wide(right);
    const value = bin(operation, wide(left), rhs);
    const effects: IRExpression[] = [
      assign(left, read(dst, bits)),
      assign(right, increment ? c(1, bits) : read(src!, bits)),
      assign(result, mask(value, bits)),
      ...nz(result, bits),
    ];
    const sign = c(2 ** (bits - 1));
    const differentSigns = bin(B.Xor, left, right);
    const overflow = increment
      ? bin(B.Eq, left, c(subtract ? 2 ** (bits - 1) : 2 ** (bits - 1) - 1))
      : bin(
        B.Ne,
        bin(
          B.And,
          bin(
            B.And,
            subtract
              ? differentSigns
              : bin(B.Xor, differentSigns, c(2 ** bits - 1)),
            bin(B.Xor, left, result),
          ),
          sign,
        ),
        c(0),
      );
    effects.push(assign(flag("v"), overflow));
    if (!increment) {
      effects.push(
        assign(
          flag("c"),
          subtract ? bin(B.Lt, left, rhs) : bin(B.Gt, value, c(2 ** bits - 1)),
        ),
      );
    }
    return [...effects, ...write(dst, result, bits)];
  }
  if (
    /^(?:sll|sla|sllw|slaw|srl|srlw|sra|sraw|rlc|rlcw|rrc|rrcw)$/.test(
      mnemonic,
    ) && dst
  ) {
    inst.opcode = IROpcode.Assign;
    const left = reg(`stm8_lhs${bits}_${inst.addr.toString(16)}`, bits);
    const result = reg(`stm8_result${bits}_${inst.addr.toString(16)}`, bits);
    const shiftLeft = /^(?:sll|sla|rlc)/.test(mnemonic);
    let value = bin(shiftLeft ? B.Shl : B.Shr, left, c(1));
    if (/^r[lr]c/.test(mnemonic)) {
      value = bin(
        B.Or,
        value,
        shiftLeft ? flag("c") : bin(B.Shl, flag("c"), c(bits - 1)),
      );
    } else if (/^sra/.test(mnemonic)) {
      value = bin(B.Or, value, bin(B.And, left, c(2 ** (bits - 1))));
    }
    return [
      assign(left, read(dst, bits)),
      assign(result, mask(value, bits)),
      ...nz(result, bits),
      assign(
        flag("c"),
        bin(B.Ne, bin(B.And, left, c(shiftLeft ? 2 ** (bits - 1) : 1)), c(0)),
      ),
      ...write(dst, result, bits),
    ];
  }
  if (/^(?:ld|ldw|ldf|mov)$/.test(mnemonic) && dst && src) {
    inst.opcode = IROpcode.Assign;
    const effects = write(dst, read(src, bits), bits);
    // MOV and transfers involving SP do not change condition codes.
    if (
      mnemonic === "mov" || args.includes("sp") ||
      dst instanceof RegisterExpression && src instanceof RegisterExpression
    ) return effects;
    // Flag reads use the transferred register, never reread an I/O address.
    const value = dst instanceof RegisterExpression ? dst : src;
    if (!(value instanceof RegisterExpression)) return unknown();
    return [...effects, ...nz(value, bits)];
  }
  if (/^(?:clr|clrw)$/.test(mnemonic) && dst) {
    inst.opcode = IROpcode.Assign;
    return [
      ...write(dst, c(0, bits), bits),
      assign(flag("z"), c(1)),
      assign(flag("n"), c(0)),
    ];
  }
  const logical: Record<string, B> = { and: B.And, or: B.Or, xor: B.Xor };
  if (logical[mnemonic] && dst instanceof RegisterExpression && src) {
    inst.opcode = IROpcode.Assign;
    return [
      assign(dst, bin(logical[mnemonic], dst, read(src, bits))),
      ...nz(dst, bits),
    ];
  }
  if (
    /^(?:cp|cpw|tnz|tnzw|bcp)$/.test(mnemonic) && dst &&
    (src || mnemonic.startsWith("tnz"))
  ) {
    inst.opcode = IROpcode.Assign;
    // Snapshot each memory operand once before deriving multiple flags.
    const left = reg(`stm8_lhs${bits}_${inst.addr.toString(16)}`, bits);
    const right = reg(`stm8_rhs${bits}_${inst.addr.toString(16)}`, bits);
    const result = reg(`stm8_result${bits}_${inst.addr.toString(16)}`, bits);
    const test = mnemonic.startsWith("tnz") || mnemonic === "bcp";
    const effects: IRExpression[] = [
      assign(left, read(dst, bits)),
      assign(right, src ? read(src, bits) : c(0, bits)),
      assign(
        result,
        mask(bin(mnemonic === "bcp" ? B.And : B.Sub, left, right), bits),
      ),
      ...nz(result, bits),
    ];
    if (!test) {
      effects.push(assign(flag("c"), bin(B.Lt, left, right)));
      effects.push(
        assign(
          flag("v"),
          bin(
            B.Ne,
            bin(
              B.And,
              bin(B.And, bin(B.Xor, left, right), bin(B.Xor, left, result)),
              c(2 ** (bits - 1)),
            ),
            c(0),
          ),
        ),
      );
    }
    return effects;
  }
  if (/^(?:push|pushw|pop|popw)$/.test(mnemonic) && dst && args[0] !== "cc") {
    inst.opcode = IROpcode.Assign;
    const pop = mnemonic.startsWith("pop");
    const sp = reg("sp");
    const memory = new MemoryExpression(
      new IRMemoryRef(
        sp.register,
        pop ? 1 : bits === 16 ? -1 : 0,
        undefined,
        1,
        bits,
        TypeInfo.integer(bits, false),
      ),
    );
    return pop
      ? [
        ...write(dst, read(memory, bits), bits),
        assign(sp, mask(bin(B.Add, sp, c(bits / 8)), 16)),
      ]
      : [
        ...write(memory, read(dst, bits), bits),
        assign(sp, mask(bin(B.Sub, sp, c(bits / 8)), 16)),
      ];
  }
  if (mnemonic === "rcf" || mnemonic === "scf" || mnemonic === "ccf") {
    inst.opcode = IROpcode.Assign;
    return [
      assign(
        flag("c"),
        mnemonic === "ccf" ? not(flag("c")) : c(mnemonic === "scf" ? 1 : 0),
      ),
    ];
  }
  return unknown();
}
