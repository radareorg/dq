import { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  IRConstant,
  IRExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
} from "../ir/IR.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";

export function isXtensa(arch: ArchModel): boolean {
  return ["a0", "a1", "a15", "sar", "pc"].every((name) =>
    arch.isRegister(name) && arch.registerBitWidth(name) === 32
  );
}

const constant = (value: number) =>
  new ConstantExpression(new IRConstant(value, 32));
const register = (name: string) =>
  new RegisterExpression(new IRRegister(name, 32));

/** Caller storage differs from the callee's a2-a7 view for every CALLn. */
export function xtensaCallStorage(
  op: InstructionInfo,
): IRInstruction["callStorage"] {
  const text = String(op.disasm ?? op.opcode ?? "");
  const match = /^(callx?)(0|4|8|12)\b/.exec(text);
  if (!match || !/^[0-9a-f]{6}$/i.test(op.bytes ?? "")) return undefined;
  const bytes = op.bytes!.match(/../g)!.map((byte) => parseInt(byte, 16));
  const increment = Number(match[2]);
  const indirect = match[1] === "callx";
  if (
    indirect
      ? bytes[0] !== (0xc0 | increment * 4) || bytes[1] > 15 || bytes[2] !== 0
      : (bytes[0] & 0x3f) !== (5 | increment * 4)
  ) return undefined;
  return {
    argumentRegisters: Array.from(
      { length: Math.min(6, 14 - increment) },
      (_, index) => `a${increment + 2 + index}`,
    ),
    returnRegister: `a${increment + 2}`,
    preservedRegisters: increment
      ? Array.from({ length: increment }, (_, index) => `a${index}`)
      : ["a1", "a12", "a13", "a14", "a15"],
  };
}

/** Model the caller's view of windows; ENTRY/RETW rotation stays inside the ABI. */
export function liftXtensaInstruction(
  op: InstructionInfo,
  inst: IRInstruction,
  r2: Radare2Interface,
): IRExpression[] | undefined {
  const storage = xtensaCallStorage(op);
  if (storage) {
    inst.opcode = IROpcode.Call;
    inst.callStorage = storage;
    return [];
  }
  const text = String(op.disasm ?? op.opcode ?? "");
  const minmax = /^(minu?|maxu?)\s+(a\d+),\s*(a\d+),\s*(a\d+)$/.exec(text);
  if (minmax && /^[0-9a-f]{6}$/i.test(op.bytes ?? "")) {
    const bytes = op.bytes!.match(/../g)!.map((byte) => parseInt(byte, 16));
    const index = ["min", "max", "minu", "maxu"].indexOf(minmax[1]);
    if (
      (bytes[0] & 15) !== 0 || bytes[2] !== 0x43 + index * 16 ||
      minmax[2] !== `a${bytes[1] >> 4}` || minmax[3] !== `a${bytes[1] & 15}` ||
      minmax[4] !== `a${bytes[0] >> 4}`
    ) return undefined;
    const type = minmax[1].endsWith("u") ? "uint32_t" : "int32_t";
    const left = register(minmax[3]), right = register(minmax[4]);
    inst.opcode = IROpcode.Assign;
    return [
      new AssignExpression(
        register(minmax[2]),
        new ConditionalExpression(
          new BinaryOpExpression(
            minmax[1].startsWith("min") ? "<" : ">",
            new ConversionExpression(type, left),
            new ConversionExpression(type, right),
          ),
          left,
          right,
        ),
      ),
    ];
  }
  const branch =
    /^(beqz(?:\.n)?|bnez(?:\.n)?|bgez|bltz|beqi|bnei|bgeui?|bltui?|beq|bne|bge|blt)\s+(a\d+),\s*(.*)$/
      .exec(text);
  if (
    branch && inst.opcode === IROpcode.CJmp && Number.isSafeInteger(op.jump)
  ) {
    const mnemonic = branch[1];
    const compare = mnemonic.startsWith("beq")
      ? "=="
      : mnemonic.startsWith("bne")
      ? "!="
      : mnemonic.startsWith("bge")
      ? ">="
      : "<";
    const zero = /z(?:\.n)?$/.test(mnemonic);
    const source = branch[3].split(",")[0].trim();
    let right: IRExpression | undefined = zero
      ? constant(0)
      : /^a\d+$/.test(source)
      ? register(source)
      : Number.isSafeInteger(Number(source))
      ? constant(Number(source))
      : undefined;
    if (right) {
      let left: IRExpression = register(branch[2]);
      if (compare === "<" || compare === ">=") {
        const type = mnemonic.includes("u") ? "uint32_t" : "int32_t";
        left = new ConversionExpression(type, left);
        right = new ConversionExpression(type, right);
      }
      return [
        new ConditionalEffectExpression(
          new BinaryOpExpression(compare, left, right),
          [new AssignExpression(register("pc"), constant(op.jump))],
        ),
      ];
    }
  }
  // The callee sees its own stack and incoming a2-a7; do not rotate those
  // registers again when lifting a function independently of its caller.
  if (
    /^entry\s+a1,\s*(?:0x[0-9a-f]+|\d+)$/i.test(text) &&
    /^36[0-9a-f]{4}$/i.test(op.bytes ?? "")
  ) {
    inst.opcode = IROpcode.Nop;
    inst.operands = [];
    return [];
  }
  if (
    (text === "retw.n" && op.bytes === "1df0") ||
    (text === "retw" && op.bytes === "900000")
  ) {
    inst.opcode = IROpcode.Ret;
    inst.operands = [];
    return [];
  }
  // Literal pools are encoded into executable sections, unlike the mutable
  // globals whose addresses they contain. Read only the literal word itself.
  const literal = /^l32r\s+(a\d+),/.exec(text);
  if (literal && /^[0-9a-f]{6}$/i.test(op.bytes ?? "")) {
    const bytes = op.bytes!.match(/../g)!.map((byte) => parseInt(byte, 16));
    if ((bytes[0] & 15) !== 1 || literal[1] !== `a${bytes[0] >> 4}`) {
      return undefined;
    }
    const address = (Math.floor((op.addr + 3) / 4) * 4 +
      ((bytes[1] | bytes[2] << 8) - 0x10000) * 4) >>> 0;
    const data = r2.readBytes?.(address, 4);
    if (data?.length === 4 && r2.getByteOrder?.() === "little") {
      const value = data.reduce(
        (value, byte, index) => value + byte * 2 ** (8 * index),
        0,
      );
      inst.opcode = IROpcode.Assign;
      return [new AssignExpression(register(literal[1]), constant(value))];
    }
  }
  const immediate =
    /^(addi(?:\.n)?|addmi)\s+(a\d+),\s*(a\d+),\s*(-?(?:0x[0-9a-f]+|\d+))$/i
      .exec(text);
  if (immediate && /^(?:[0-9a-f]{4}|[0-9a-f]{6})$/i.test(op.bytes ?? "")) {
    const bytes = op.bytes!.match(/../g)!.map((byte) => parseInt(byte, 16));
    const narrow = immediate[1] === "addi.n";
    const dst = narrow ? bytes[1] >> 4 : bytes[0] >> 4;
    const src = bytes[1] & 15;
    const valid = narrow
      ? bytes.length === 2 && (bytes[0] & 15) === 11
      : bytes.length === 3 && (bytes[0] & 15) === 2 &&
        bytes[1] >> 4 === (immediate[1] === "addmi" ? 13 : 12);
    if (!valid || immediate[2] !== `a${dst}` || immediate[3] !== `a${src}`) {
      return undefined;
    }
    const value = narrow
      ? (bytes[0] >> 4 || -1)
      : (bytes[2] >= 128 ? bytes[2] - 256 : bytes[2]) *
        (immediate[1] === "addmi" ? 256 : 1);
    inst.opcode = IROpcode.Add;
    return [
      new AssignExpression(
        register(immediate[2]),
        new BinaryOpExpression(
          "+",
          register(immediate[3]),
          constant(value),
        ),
      ),
    ];
  }
  return undefined;
}
