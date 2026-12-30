import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  IRConstant,
  type IRExpression,
  type IRFunction,
  type IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  someRegisterRead,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

type FloatWidth = 32 | 64;

const arithmetic = new Map([
  ["add", "+"],
  ["sub", "-"],
  ["mul", "*"],
  ["div", "/"],
]);

function scalarMnemonic(
  inst: IRInstruction,
  arm: boolean,
  vfp: boolean,
): RegExpExecArray | null {
  const mnemonic = inst.mnemonic ?? "";
  if (vfp) return /^v(add|sub|mul|div|mov|neg)f(32|64)$/.exec(mnemonic);
  return arm
    ? /^f(add|sub|mul|div|mov|neg)$/.exec(mnemonic)
    : /^(add|sub|mul|div|mov)s([sd])$/.exec(mnemonic);
}

function conversionValue(
  expr: IRExpression,
  op: string,
  bits: FloatWidth,
): IRExpression | undefined {
  return expr instanceof ConversionExpression && expr.operation === op &&
      expr.size instanceof ConstantExpression &&
      Number(expr.size.constant.value) === bits
    ? expr.value
    : undefined;
}

function scalarSource(
  expr: IRExpression,
  operation: string,
  bits: FloatWidth,
  value: (expr: IRExpression) => IRExpression | undefined,
): IRExpression | undefined {
  if (operation === "mov") return value(expr);
  if (operation === "neg") {
    // AArch64 FNEG flips the sign bit, including for zero and NaN.
    if (
      !(expr instanceof BinaryOpExpression) || expr.op !== BinaryOperator.Xor ||
      !(expr.right instanceof ConstantExpression)
    ) return;
    const mask = exactInteger(expr.right.constant.value);
    if (
      mask === undefined ||
      BigInt.asUintN(bits, mask) !== 1n << BigInt(bits - 1)
    ) {
      return;
    }
    const operand = value(expr.left);
    return operand &&
      new UnaryOpExpression(UnaryOperator.Neg, operand, undefined, bits);
  }
  const binary = bits === 32 ? conversionValue(expr, "D2F", bits) : expr;
  if (
    !(binary instanceof BinaryOpExpression) || !binary.floating ||
    binary.op !== arithmetic.get(operation)
  ) return;
  const operand = (expr: IRExpression) => {
    const raw = bits === 32 ? conversionValue(expr, "F2D", bits) : expr;
    return raw && value(raw);
  };
  const left = operand(binary.left), right = operand(binary.right);
  return left && right &&
    new BinaryOpExpression(binary.op, left, right, undefined, bits);
}

function decodeFloat(view: DataView, bits: number, little: boolean): number {
  return bits === 32 ? view.getFloat32(0, little) : view.getFloat64(0, little);
}

function floatLiteral(value: number, type: TypeInfo): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, type.size, type));
}

/** Preserve the original bits until a consumer supplies a scalar type.
 * Absolute loads need no register facts. Other loads require a proven base. */
export function scalarFloatLoad(
  mr: IRMemoryRef,
  bits: FloatWidth,
  r2: Pick<Radare2Interface, "getByteOrder" | "readReadOnlyBytes">,
  known?: ReadonlyMap<string, bigint>,
): ConstantExpression | undefined {
  const size = bits / 8;
  if (
    mr.hardwareRegister || mr.index || mr.addressMask !== undefined ||
    mr.size !== (mr.sizeUnit === "bytes" ? size : bits)
  ) return;
  const base = mr.base ? known?.get(mr.base.name) : 0n;
  if (base === undefined) return;
  const addr = Number(base) + mr.offset;
  if (!Number.isSafeInteger(addr) || addr <= 0) return;
  const bytes = r2.readReadOnlyBytes?.(addr, size);
  if (bytes?.length !== size) return;
  const order = r2.getByteOrder?.();
  if (!order) return;
  const view = new DataView(Uint8Array.from(bytes).buffer);
  const little = order === "little";
  const value = decodeFloat(view, bits, little);
  if (!Number.isFinite(value)) return;
  const raw = bits === 64
    ? view.getBigUint64(0, little)
    : view.getUint32(0, little);
  const literal = new IRConstant(raw, bits);
  if (bits === 64) literal.doubleValue = value;
  return new ConstantExpression(literal);
}

// A VFP value crossing a call is not enough to reconstruct its full
// prototype. Surface the disagreement with integer-only call recovery.
function reportUnresolvedVfpCalls(fn: IRFunction): void {
  const sites: string[] = [];
  for (const block of fn.basicBlocks.values()) {
    const insts = block.instructions;
    for (let i = 1; i + 1 < insts.length; i++) {
      const call = insts[i];
      if (
        !call.isCall() || call.conditionalCall ||
        call.callSummary?.doesNotReturn
      ) continue;
      const before = insts[i - 1].expr;
      if (
        !(before instanceof AssignExpression) ||
        !(before.dst instanceof RegisterExpression)
      ) continue;
      const name = before.dst.register.name;
      if (
        (name !== "s0" && name !== "d0") ||
        call.callStorage?.returnRegister === name ||
        !instructionExprs(insts[i + 1]).some((effect) =>
          someRegisterRead(effect, (reg) => reg.name === name)
        )
      ) continue;
      sites.push(name + " at 0x" + call.addr.toString(16));
    }
  }
  if (sites.length) {
    fn.diagnostics.push(
      "/* reflow: unresolved hard-float call storage (" +
        sites.slice(0, 4).join(", ") + (sites.length > 4 ? ", …" : "") +
        "). Integer arguments and results may be incorrect. */",
    );
  }
}

/** Recover a leaf body or a typed message's scalar return computation. */
export function recoverScalarFloat(
  fn: IRFunction,
  convention: string,
  exactSignature: boolean,
  r2: Pick<
    Radare2Interface,
    "getByteOrder" | "readReadOnlyBytes" | "usesArmHardFloat"
  >,
): void {
  const vfp = (convention === "arm16" || convention === "arm32") &&
    r2.usesArmHardFloat?.() === true;
  if (vfp) reportUnresolvedVfpCalls(fn);
  const arm = convention === "arm64" || vfp;
  const maxArgs = convention === "ms" ? 4 : 8;
  if (
    (!arm && convention !== "amd64" && convention !== "ms") ||
    fn.basicBlocks.size !== 1 || fn.attributes.interrupt ||
    fn.attributes.noreturn || fn.attributes.variadic
  ) return;
  if (fn.returnType && !["float", "double"].includes(fn.returnType.name)) {
    return;
  }

  const block = fn.entryBlock;
  const ret = block?.instructions.at(-1);
  if (
    !ret?.isReturn() || block.successors.size ||
    vfp &&
      (ret.unlifted?.length || ret.delaySlots ||
        fn.returnRegister && fn.returnRegister !== "r0") ||
    (vfp
      ? ret.mnemonic !== "bx" || ret.operands.length !== 1 ||
        !(ret.operands[0] instanceof IRRegister) ||
        ret.operands[0].name !== "lr"
      : ret.mnemonic !== "ret" || ret.operands.length)
  ) return;
  // CET landing pads do not change the scalar values in the function body.
  const canSkip = (inst: IRInstruction) =>
    (inst.opcode === IROpcode.Nop || !arm && inst.mnemonic === "endbr64") &&
    !inst.unlifted?.length && !instructionExprs(inst).length;
  // A scalar expression after a typed message starts with just its result
  // live. Never promote this register to a parameter of the caller.
  let body = block.instructions;
  let call: IRInstruction | undefined;
  if (arm && !vfp) {
    for (const i of body) {
      if (i.isCall()) call = i;
    }
  }
  const message = call?.objcDispatch;
  const inputRegister = message?.signature && !message.unresolved
    ? call?.callStorage?.returnRegister
    : undefined;
  if (call) {
    if (inputRegister !== "s0" && inputRegister !== "d0") return;
    body = body.slice(body.indexOf(call) + 1, -1);
    const restore = body.at(-1);
    const [fp, lr, mem] = restore?.operands ?? [];
    if (
      restore?.mnemonic === "ldp" && !restore.unlifted?.length &&
      fp instanceof IRRegister && fp.name === "fp" &&
      lr instanceof IRRegister &&
      lr.name === "lr" && mem instanceof IRMemoryRef &&
      mem.base?.name === "sp" && !mem.index
    ) body.pop();
  }
  const first = body.find((inst) => !canSkip(inst));
  if (!first || !scalarMnemonic(first, arm, vfp)) return;
  const registers = new Map<number, FloatWidth>();
  const inputs = new Map<number, RegisterExpression>();
  const written = new Set<number>();
  const changes = new Map<IRInstruction, AssignExpression>();
  let vfpWidth: FloatWidth | undefined;
  let hasArithmetic = false;
  let byteOrder: "little" | "big" | undefined;

  const scalarSlot = (name: string, bits: FloatWidth): number | undefined => {
    const prefix = arm ? bits === 32 ? "s" : "d" : "xmm";
    if (!name.startsWith(prefix)) return undefined;
    const suffix = name.slice(prefix.length);
    if (!/^\d{1,2}$/.test(suffix)) return undefined;
    const index = Number(suffix);
    const previous = registers.get(index);
    // AArch32 S and D registers overlap. Accept only one precision
    // and avoid the callee-saved d8-d15 bank in a frameless leaf.
    if (vfp) {
      vfpWidth ??= bits;
      const doubleIndex = bits === 32 ? Math.floor(index / 2) : index;
      if (bits !== vfpWidth || (doubleIndex >= 8 && doubleIndex < 16)) return;
    }
    if (index >= 32 || (previous !== undefined && previous !== bits)) {
      return undefined;
    }
    registers.set(index, bits);
    return index;
  };
  const typed = (expr: RegisterExpression, type: TypeInfo) =>
    new RegisterExpression(
      new IRRegister(expr.register.name, expr.register.size, type),
    );

  for (const inst of body) {
    if (inst === ret) break;
    if (canSkip(inst)) continue;
    if (inst.unlifted?.length || inst.setsFlags) return;
    const match = scalarMnemonic(inst, arm, vfp);
    if (!match) return;

    const [main, ...extra] = instructionExprs(inst);
    if (
      !(main instanceof AssignExpression) ||
      !(main.dst instanceof RegisterExpression)
    ) return;
    const dst = main.dst.register.name;
    const bits: FloatWidth = (arm ? dst.startsWith("s") : match[2] === "s")
      ? 32
      : 64;
    if (vfp && (Number(match[2]) !== bits || extra.length)) return;
    const index = scalarSlot(dst, bits);
    if (index === undefined) return;
    const type = TypeInfo.float(bits);
    // AArch64 scalar writes can clear bits outside the scalar lane.
    // They are dead in a body that uses and returns only the scalar lanes.
    // Reject any additional side effect that does not match these writes.
    if (
      extra.some((effect) => {
        if (
          !arm || !(effect instanceof AssignExpression) ||
          !(effect.dst instanceof RegisterExpression)
        ) return true;
        const name = effect.dst.register.name;
        if (name === `v${index}h` && effect.src instanceof ConstantExpression) {
          return exactInteger(effect.src.constant.value) !== 0n;
        }
        return !(bits === 32 && name === `v${index}l` &&
          effect.src instanceof BinaryOpExpression && effect.src.op === "&" &&
          effect.src.left instanceof RegisterExpression &&
          effect.src.left.register.name === name &&
          effect.src.right instanceof ConstantExpression &&
          exactInteger(effect.src.right.constant.value) === 0xffffffffn);
      })
    ) return;

    const value = (expr: IRExpression): IRExpression | undefined => {
      if (expr instanceof RegisterExpression) {
        const input = scalarSlot(expr.register.name, bits);
        if (input === undefined) return undefined;
        const scalar = typed(expr, type);
        if (!written.has(input)) inputs.set(input, scalar);
        return scalar;
      }
      if (expr instanceof ConstantExpression) {
        // ARM64 FMOV immediates can be lifted as double bits even for sN.
        // The instruction operand already carries the decoded value.
        const literal = inst.operands[1];
        if (
          arm && !vfp && match[1] === "mov" && literal instanceof IRConstant &&
          Number.isFinite(literal.value)
        ) return floatLiteral(Number(literal.value), type);
        const raw = exactInteger(expr.constant.value);
        if (raw === undefined) return undefined;
        const view = new DataView(new ArrayBuffer(8));
        view.setBigUint64(0, BigInt.asUintN(64, raw), true);
        const number = decodeFloat(view, bits, true);
        return Number.isFinite(number) ? floatLiteral(number, type) : undefined;
      }
      if (expr instanceof MemoryExpression) {
        const mr = expr.memref;
        const width = (mr.size ?? 0) * (mr.sizeUnit === "bytes" ? 8 : 1);
        // Absolute loads can be represented without inventing GPR parameters.
        if (
          width === bits && !mr.base && !mr.index &&
          mr.addressMask === undefined
        ) {
          const length = bits / 8;
          const bytes = r2.readReadOnlyBytes?.(mr.offset, length);
          if (bytes?.length === length && (byteOrder ??= r2.getByteOrder?.())) {
            const view = new DataView(Uint8Array.from(bytes).buffer);
            const number = decodeFloat(view, bits, byteOrder === "little");
            if (Number.isFinite(number)) return floatLiteral(number, type);
          }
          return new MemoryExpression(
            new IRMemoryRef(
              undefined,
              mr.offset,
              undefined,
              mr.scale,
              mr.size,
              type,
              mr.sizeUnit,
            ),
          );
        }
      }
    };
    const src = scalarSource(main.src, match[1], bits, value);
    if (!src) return;
    hasArithmetic ||= match[1] !== "mov";
    written.add(index);
    changes.set(inst, new AssignExpression(typed(main.dst, type), src));
  }

  const resultBits = written.has(0) ? registers.get(0) : undefined;
  if (
    !resultBits || !hasArithmetic ||
    (fn.returnType && fn.returnType.size !== resultBits) ||
    inputs.size > (vfp && resultBits === 32 ? 16 : maxArgs)
  ) return;
  if (
    call &&
    (inputs.size !== 1 || inputs.get(0)?.register.name !== inputRegister)
  ) return;
  const args: IRFunction["args"] = call ? fn.args : [];
  for (let index = 0; !call && index < inputs.size; index++) {
    const input = inputs.get(index)?.register;
    if (!input) return; // A gap can hide unused or non-scalar arguments.
    const existing = fn.args.find((arg) => arg.ref === input.name);
    if (exactSignature && existing?.type.name !== input.typeInfo!.name) return;
    const name = existing && (exactSignature || !/^arg\d+$/.test(existing.name))
      ? existing.name
      : `arg${index + 1}`;
    if (args.some((arg) => arg.name === name)) return;
    args.push({ name, type: input.typeInfo!, ref: input.name });
  }
  if (
    fn.args.some((arg, index) =>
      exactSignature
        ? arg.ref !== args[index]?.ref
        : !args.some((candidate) => candidate.ref === arg.ref)
    )
  ) return;

  for (const [inst, effect] of changes) {
    inst.expr = effect;
    inst.exprs = undefined;
  }
  fn.args = args;
  fn.returnType ??= TypeInfo.float(resultBits);
  fn.returnRegister = arm ? resultBits === 32 ? "s0" : "d0" : "xmm0";
}
