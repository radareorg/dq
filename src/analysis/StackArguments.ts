import { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  hasFixedBaseOffset,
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
import { BinaryOperator, type StackArgumentLayout } from "../ir/IRTypes.ts";
import {
  exactInteger,
  foldIntegerBinary,
  foldIntegerUnary,
} from "../ir/ConstantFolding.ts";

// A scalar's identity can move through copies, but can only be rendered using
// a register that still contains it. Stack offsets share one local anchor.
type Value = ConstantExpression | { offset: bigint } | { scalar: true };

export const STACK_ARGUMENT_SCAN_LIMIT = 256;

function literal(value: bigint, bits: number): IRConstant {
  const n = Number(value);
  return new IRConstant(Number.isSafeInteger(n) ? n : value, bits);
}

/** Recover complete word vectors from a straight-line instruction suffix. */
export function recoverStackArguments(
  instructions: readonly IRInstruction[],
  layout: StackArgumentLayout,
  arch: ArchModel,
): IRExpression[] | undefined {
  const { register, count, stride, offset: first } = layout;
  const word = arch.stackSlotSize();
  const bits = word * 8;
  if (
    ![first, stride, count, bits].every(Number.isSafeInteger) ||
    count < 1 || bits <= 0 || Math.abs(stride) < word
  ) return;
  const regs = new Map<string, Value>();
  const stores = new Map<bigint, Value>();
  const key = (name: string) => arch.canonicalRegister(name) ?? name;
  const unknown = (): Value => ({ scalar: true });
  const offsetAtWidth = (value: bigint) => BigInt.asIntN(bits, value);
  const truncate = (
    value: ConstantExpression,
    bits: number,
  ): ConstantExpression | undefined => {
    const integer = exactInteger(value.constant.value);
    if (integer === undefined) return;
    const constant = literal(BigInt.asUintN(bits, integer), bits);
    constant.integerFormat = value.constant.integerFormat;
    return new ConstantExpression(constant);
  };
  const read = (name: string): Value => {
    if (arch.isZeroRegister(name)) {
      return new ConstantExpression(new IRConstant(0, bits));
    }
    if (arch.registerBitWidth(name) > bits) return unknown();
    const canonical = key(name);
    let value = regs.get(canonical);
    if (!value) {
      value = arch.isStackPointer(name) ? { offset: 0n } : unknown();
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
  const stackOffset = (value: Value): bigint | undefined =>
    "offset" in value ? value.offset : undefined;
  const address = (ref: IRMemoryRef): bigint | undefined => {
    if (!hasFixedBaseOffset(ref)) return;
    const base = stackOffset(read(ref.base.name));
    return base === undefined
      ? undefined
      : offsetAtWidth(base + BigInt(ref.offset));
  };
  const evaluate = (expr: IRExpression, depth = 0): Value => {
    if (depth > 32) return unknown();
    if (expr instanceof ConstantExpression) {
      return expr.integer ? expr : unknown();
    }
    if (expr instanceof RegisterExpression) return read(expr.register.name);
    if (expr instanceof BinaryOpExpression && !expr.floating) {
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
          expr.integer,
        );
        return folded ? new ConstantExpression(folded) : unknown();
      }
      if (
        left === right &&
        (expr.op === BinaryOperator.Xor || expr.op === BinaryOperator.Sub)
      ) {
        return new ConstantExpression(new IRConstant(0, bits));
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
            base +
              constant * (expr.op === BinaryOperator.Sub ? -1n : 1n),
          ),
        };
      }
    }
    if (expr instanceof UnaryOpExpression && !expr.floating) {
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
      stores.clear();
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
        const target = key(dst);
        if (conditional || !arch.registerWriteDefines(dst, target)) return;
        const width = arch.registerBitWidth(dst);
        if (value instanceof ConstantExpression && width <= bits) {
          regs.set(target, truncate(value, width) ?? unknown());
        } else if (width === bits) {
          // Only a complete ABI word can carry a pointer or scalar alias.
          regs.set(target, value);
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
          offsetAtWidth(offset + BigInt(bytes - 1)) < offset
        ) {
          stores.clear();
          return;
        }
        const end = offset + BigInt(bytes);
        for (const start of stores.keys()) {
          if (start < end && offset < start + BigInt(word)) {
            stores.delete(start);
          }
        }
        if (!conditional && bytes === word) {
          stores.set(offset, evaluate(effect.src));
        }
      }
    }
  };

  // The caller supplies one basic block. Starting late loses facts and
  // cannot establish a definition from outside this suffix.
  for (const inst of instructions.slice(-STACK_ARGUMENT_SCAN_LIMIT)) {
    if (inst.syscallClobbers) {
      stores.clear();
      for (const reg of inst.syscallClobbers) kill(reg);
    } else if (inst.isCall() || inst.isJump() || inst.isReturn()) {
      stores.clear();
      regs.clear();
    } else {
      for (const effect of instructionExprs(inst)) {
        apply(effect, inst.opcode === IROpcode.Cmov);
      }
    }
  }
  // Every slot needs its own complete store, even across address wrap.
  if (count > stores.size) return;
  const span = BigInt(count - 1) * BigInt(Math.abs(stride)) + BigInt(word);
  if (BigInt.asUintN(bits, span - 1n) !== span - 1n) return;
  const base = stackOffset(read(register));
  if (base === undefined) return;
  const result: IRExpression[] = [];
  let slot = base + BigInt(first);
  for (let i = 0; i < count; i++) {
    const value = stores.get(offsetAtWidth(slot));
    slot += BigInt(stride);
    if (!value) return;
    if (value instanceof ConstantExpression) {
      const constant = truncate(value, bits);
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
      result.push(new RegisterExpression(new IRRegister(live[0], bits)));
      continue;
    }
    const stack = [...regs].find(([name, current]) =>
      arch.isStackPointer(name) && "offset" in current
    );
    if (!("offset" in value) || !stack || !("offset" in stack[1])) return;
    result.push(
      new BinaryOpExpression(
        BinaryOperator.Add,
        new RegisterExpression(new IRRegister(stack[0], bits)),
        new ConstantExpression(
          literal(offsetAtWidth(value.offset - stack[1].offset), bits),
        ),
      ),
    );
  }
  return result;
}
