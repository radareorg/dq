import { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import {
  exactInteger,
  foldIntegerBinary,
  foldIntegerUnary,
} from "../ir/ConstantFolding.ts";

// A scalar's identity can move through copies, but can only be rendered using
// a register that still contains it. Stack offsets share one local anchor.
type Value = ConstantExpression | { offset: number } | { scalar: true };
type Store = { offset: number; bytes: number; value: Value };

/** Recover complete word vectors from a straight-line instruction suffix. */
export function recoverStackArguments(
  instructions: readonly IRInstruction[],
  pointer: string,
  count: number,
  arch: ArchModel,
): IRExpression[] | undefined {
  const regs = new Map<string, Value>();
  let stores: Store[] = [];
  const word = arch.stackSlotSize();
  if (!Number.isInteger(count) || count < 1 || count > 6 || word !== 4) return;
  const key = (name: string) => arch.canonicalRegister(name) ?? name;
  const unknown = (): Value => ({ scalar: true });
  const offsetAtWidth = (value: bigint) =>
    Number(BigInt.asIntN(word * 8, value));
  const truncate = (
    value: ConstantExpression,
    bits: number,
  ): ConstantExpression | undefined => {
    const integer = exactInteger(value.constant.value);
    if (integer === undefined) return;
    const constant = new IRConstant(
      Number(BigInt.asUintN(bits, integer)),
      bits,
    );
    constant.integerFormat = value.constant.integerFormat;
    return new ConstantExpression(constant);
  };
  const read = (name: string): Value => {
    if (arch.isZeroRegister(name)) {
      return new ConstantExpression(new IRConstant(0, word * 8));
    }
    if (arch.registerBitWidth(name) > word * 8) return unknown();
    const canonical = key(name);
    let value = regs.get(canonical);
    if (!value) {
      value = arch.isStackPointer(name) ? { offset: 0 } : unknown();
      regs.set(canonical, value);
    }
    if (arch.registerBitWidth(name) !== arch.registerBitWidth(canonical)) {
      // A subregister is not the complete scalar/pointer stored in its parent.
      return unknown();
    }
    return value;
  };
  const kill = (name: string) => {
    for (const alias of arch.overlappingRegisters(name)) {
      regs.set(key(alias), unknown());
    }
    regs.set(key(name), unknown());
  };
  const stackOffset = (value: Value): number | undefined =>
    "offset" in value ? value.offset : undefined;
  const address = (ref: IRMemoryRef): number | undefined => {
    if (!ref.base || ref.index || !Number.isSafeInteger(ref.offset)) return;
    const base = stackOffset(read(ref.base.name));
    return base === undefined
      ? undefined
      : offsetAtWidth(BigInt(base) + BigInt(ref.offset));
  };
  const evaluate = (expr: IRExpression, depth = 0): Value => {
    if (depth > 32) return unknown();
    if (expr instanceof ConstantExpression) return expr;
    if (expr instanceof RegisterExpression) return read(expr.register.name);
    if (expr instanceof BinaryOpExpression) {
      const left = evaluate(expr.left, depth + 1);
      const right = evaluate(expr.right, depth + 1);
      if (
        left instanceof ConstantExpression &&
        right instanceof ConstantExpression
      ) {
        const folded = foldIntegerBinary(
          expr.op,
          left.constant,
          right.constant,
        );
        return folded ? new ConstantExpression(folded) : unknown();
      }
      if (
        left === right &&
        (expr.op === BinaryOperator.Xor || expr.op === BinaryOperator.Sub)
      ) {
        return new ConstantExpression(new IRConstant(0, word * 8));
      }
      const base = stackOffset(left);
      const constant = right instanceof ConstantExpression
        ? exactInteger(right.constant.value)
        : undefined;
      if (
        base !== undefined && constant !== undefined &&
        (expr.op === BinaryOperator.Add || expr.op === BinaryOperator.Sub)
      ) {
        return {
          offset: offsetAtWidth(
            BigInt(base) +
              constant * (expr.op === BinaryOperator.Sub ? -1n : 1n),
          ),
        };
      }
    }
    if (expr instanceof UnaryOpExpression) {
      const operand = evaluate(expr.operand, depth + 1);
      if (operand instanceof ConstantExpression) {
        const folded = foldIntegerUnary(expr.op, operand.constant);
        if (folded) return new ConstantExpression(folded);
      }
    }
    // Loads and other expressions remain scalar identities, never guessed reads.
    return unknown();
  };
  const apply = (effect: IRExpression, conditional = false): void => {
    if (effect instanceof UnknownEffectExpression) {
      stores = [];
      regs.clear();
    } else if (effect instanceof ConditionalEffectExpression) {
      for (const child of [...effect.whenTrue, ...effect.whenFalse]) {
        apply(child, true);
      }
    } else if (effect instanceof AssignExpression) {
      if (effect.dst instanceof RegisterExpression) {
        const dst = effect.dst.register.name;
        const value = evaluate(effect.src);
        kill(dst);
        if (!conditional && arch.registerWriteDefines(dst, key(dst))) {
          // Only complete ABI words can carry pointers or live scalar aliases.
          if (
            (value instanceof ConstantExpression &&
              arch.registerBitWidth(dst) <= word * 8) ||
            arch.registerBitWidth(dst) === word * 8
          ) {
            regs.set(
              key(dst),
              value instanceof ConstantExpression
                ? truncate(value, arch.registerBitWidth(dst)) ?? unknown()
                : value,
            );
          }
        }
      } else {
        const ref = effect.dst instanceof MemoryExpression
          ? effect.dst.memref
          : undefined;
        const offset = ref && address(ref);
        const bytes = ref?.size === undefined
          ? undefined
          : ref.size / (ref.sizeUnit === "bytes" ? 1 : 8);
        if (
          offset === undefined || bytes === undefined ||
          !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > word ||
          offset + bytes > 0x80000000
        ) {
          stores = [];
          return;
        }
        stores = stores.filter((store) =>
          store.offset + store.bytes <= offset || offset + bytes <= store.offset
        );
        if (!conditional && bytes === word) {
          stores.push({ offset, bytes, value: evaluate(effect.src) });
        }
      }
    }
  };

  // The caller supplies one basic block. Bound the optional analysis; starting
  // later loses facts, never establishes a definition from outside the suffix.
  for (const inst of instructions.slice(-256)) {
    if (inst.syscallClobbers) {
      stores = [];
      for (const reg of inst.syscallClobbers) kill(reg);
    } else if (inst.isCall() || inst.isJump() || inst.isReturn()) {
      stores = [];
      regs.clear();
    } else {
      for (const effect of instructionExprs(inst)) {
        apply(effect, inst.opcode === IROpcode.Cmov);
      }
    }
  }
  const base = stackOffset(read(pointer));
  if (base === undefined) return;
  const result: IRExpression[] = [];
  for (let i = 0; i < count; i++) {
    const value = stores.find((store) =>
      store.offset === offsetAtWidth(BigInt(base) + BigInt(i * word))
    )
      ?.value;
    if (!value) return;
    if (value instanceof ConstantExpression) {
      const constant = truncate(value, word * 8);
      if (!constant) return;
      result.push(constant);
      continue;
    }
    const live = [...regs].find(([name, current]) =>
      arch.isGeneralPurposeRegister(name) &&
      (current === value ||
        ("offset" in value && "offset" in current &&
          value.offset === current.offset))
    );
    if (live) {
      result.push(new RegisterExpression(new IRRegister(live[0], word * 8)));
      continue;
    }
    const stack = [...regs].find(([name, current]) =>
      arch.isStackPointer(name) && "offset" in current
    );
    if (!("offset" in value) || !stack || !("offset" in stack[1])) return;
    result.push(
      new BinaryOpExpression(
        BinaryOperator.Add,
        new RegisterExpression(new IRRegister(stack[0], word * 8)),
        new ConstantExpression(
          new IRConstant(
            offsetAtWidth(BigInt(value.offset) - BigInt(stack[1].offset)),
            word * 8,
          ),
        ),
      ),
    );
  }
  return result;
}
