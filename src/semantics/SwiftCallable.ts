import {
  type CallableRecoveryContext,
  recoverCallableRegister,
} from "../analysis/CallableRecovery.ts";
import { functionParameterForRegister } from "../analysis/FunctionParameterStorage.ts";
import { VarRefExpr } from "../ast/HighLevelAST.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRExpression,
  IRInstruction,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import type {
  CallableCallFact,
  CallableParameterType,
} from "../structurer/CallSiteFact.ts";
import {
  type SwiftCallableSignature,
  swiftCallableType,
} from "./SwiftFunctionTypes.ts";

const scalarName = (type: CallableParameterType | undefined): string =>
  String(type?.name || "").replace(/^const\s+|\s+const$/g, "").replace(
    /^Swift\./,
    "",
  );

function signature(
  type: CallableParameterType | undefined,
  bits: number,
): SwiftCallableSignature | undefined {
  return type?.callable?.abi === "swift-thick"
    ? type.callable
    : swiftCallableType(type?.name, bits)?.callable;
}

/** Recover only typed, synchronous thick-function parameters with proved halves. */
export function recoverSwiftCallable(
  ctx: CallableRecoveryContext,
  call: IRInstruction,
  callIndex = ctx.currentInsts.indexOf(call),
): CallableCallFact | undefined {
  if (ctx.currentInsts[callIndex] !== call) return;
  const bits = ctx.arch.stackSlotSize() * 8;
  if (bits !== 32 && bits !== 64) return undefined;
  const registers = ctx.arch.getArgumentRegisters();
  const target = ctx.fact.target;
  if (
    !ctx.arch.isRegister(target) ||
    !ctx.currentFunctionParams?.some((parameter) =>
      signature(parameter.type, bits)
    )
  ) return undefined;
  const self = ctx.r2?.getSwiftSelfRegister?.();
  if (
    !self || !ctx.arch.isRegister(self) ||
    ctx.arch.registerBank(target) !== "gpr" ||
    ctx.arch.registerBank(self) !== "gpr"
  ) return undefined;
  const code = recoverCallableRegister(ctx, target, callIndex);
  const context = recoverCallableRegister(ctx, self, callIndex);
  const isEntry = (
    value: IRExpression | undefined,
    register: string,
  ): boolean =>
    value instanceof RegisterExpression && value.register.entry === true &&
    value.register.size === bits &&
    ctx.arch.sameRegister(value.register.name, register);
  // CTypeParser leaves Swift builtin sizes unknown (zero). Their exact source
  // spelling still proves the ABI width; conflicting concrete sizes do not.
  const scalar = (
    type: CallableParameterType | undefined,
  ): boolean =>
    typeof type?.size === "number" && !type.isPointer && !type.isArray &&
    ((scalarName(type) === "Bool" && [0, 8].includes(type.size)) ||
      (["Int", "UInt"].includes(scalarName(type)) &&
        [0, bits].includes(type.size)));
  let word = 0;
  const candidates: Array<
    {
      name: string;
      type: CallableParameterType;
      signature: SwiftCallableSignature;
    }
  > = [];
  for (const parameter of ctx.currentFunctionParams || []) {
    if (!parameter.type) return undefined;
    const fn = signature(parameter.type, bits);
    const words = fn
      ? 2
      : scalar(parameter.type)
      ? 1
      : bits === 64 && scalarName(parameter.type) === "String" &&
          !parameter.type.isPointer && !parameter.type.isArray &&
          (parameter.type.size === 0 || parameter.type.size === 128)
      ? 2
      : undefined;
    if (words === undefined || word + words > registers.length) {
      return undefined;
    }
    // DWARF may describe either component of a multiword source parameter.
    // Require that location to agree with the complete typed ABI layout.
    const storage = parameter.storage || parameter.ref;
    if (
      typeof storage !== "string" || !storage ||
      !registers.slice(word, word + words).some((reg) =>
        ctx.arch.sameRegister(reg, storage)
      )
    ) return undefined;
    if (
      fn && isEntry(code, registers[word]) &&
      isEntry(context, registers[word + 1])
    ) {
      candidates.push({
        name: parameter.name,
        type: parameter.type,
        signature: fn,
      });
    }
    word += words;
  }
  if (candidates.length !== 1) return undefined;
  const candidate = candidates[0];
  const fn = candidate.signature;
  if (
    !Array.isArray(fn.parameterTypes) ||
    fn.parameterTypes.length > registers.length ||
    !fn.parameterTypes.every(scalar) ||
    !(scalar(fn.resultType) ||
      scalarName(fn.resultType) === "Void" && fn.resultType.size === 0)
  ) return undefined;

  const argumentMatches = (value: IRExpression, type: TypeInfo): boolean => {
    if (value instanceof ConstantExpression) {
      const integer = exactInteger(value.constant.value);
      if (
        integer === undefined ||
        (value.constant.typeInfo &&
          scalarName(value.constant.typeInfo) !== scalarName(type))
      ) return false;
      if (type.name === "Bool") return integer === 0n || integer === 1n;
      const unsigned = type.name === "UInt";
      return integer >= (unsigned ? 0n : -(1n << BigInt(type.size - 1))) &&
        integer < (1n << BigInt(type.size - (unsigned ? 0 : 1)));
    }
    if (value instanceof RegisterExpression && value.register.entry) {
      const parameter = functionParameterForRegister(
        ctx.currentFunctionParams,
        value.register.name,
        ctx.arch,
        registers,
      );
      return typeof parameter?.type?.size === "number" &&
        scalar(parameter.type) &&
        scalarName(parameter.type) === scalarName(type) &&
        parameter.type.size <= value.register.size;
    }
    if (value instanceof UnaryOpExpression) {
      return (value.op === UnaryOperator.BitwiseNot ||
        value.op === UnaryOperator.Neg && scalarName(type) === "Int") &&
        scalarName(type) !== "Bool" && argumentMatches(value.operand, type);
    }
    if (value instanceof BinaryOpExpression) {
      return [
        BinaryOperator.Add,
        BinaryOperator.Sub,
        BinaryOperator.Mul,
        BinaryOperator.Div,
        BinaryOperator.Mod,
        BinaryOperator.And,
        BinaryOperator.Or,
        BinaryOperator.Xor,
        BinaryOperator.Shl,
        BinaryOperator.Shr,
      ].some((op) => op === value.op) && scalarName(type) !== "Bool" &&
        argumentMatches(value.left, type) &&
        argumentMatches(value.right, type);
    }
    return false;
  };
  const args = [];
  for (let index = 0; index < fn.parameterTypes.length; index++) {
    const type = fn.parameterTypes[index];
    const value = recoverCallableRegister(ctx, registers[index], callIndex);
    if (!value || !argumentMatches(value, type)) return undefined;
    const argument = ctx.mapExpr(value, call);
    argument.typeInfo = type;
    args.push(argument);
  }
  const range: [number, number] = [call.addr, call.endAddr];
  return {
    abi: "swift-thick",
    callee: new VarRefExpr(range, candidate.name, candidate.type),
    code: new VarRefExpr(range, target),
    context: new VarRefExpr(range, self),
    args,
    resultType: fn.resultType,
    provenance: ["signature", "entry-parameter", "register-defs"],
  };
}
