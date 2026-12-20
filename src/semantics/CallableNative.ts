import {
  type CallableRecoveryContext,
  recoverCallableRegister,
} from "../analysis/CallableRecovery.ts";
import { functionParameterForRegister } from "../analysis/FunctionParameterStorage.ts";
import { type ExprNode, UnaryExpr, VarRefExpr } from "../ast/HighLevelAST.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { type TypeMetadata, UnaryOperator } from "../ir/IRTypes.ts";
import { structLayoutsFrom } from "../structurer/TypedMemoryAccess.ts";
import type { CallableCallFact } from "../structurer/CallSiteFact.ts";
import { parseCTypeShape, typeInfoFromCType } from "../types/CTypeParser.ts";
import { splitTopLevel } from "../utils/DelimitedText.ts";

/** Frontends/bindings can supply roles that a C function-pointer type omits. */
export interface NativeCallableSignature {
  abi: "objc-block" | "vala-delegate" | "function-pointer";
  resultType: TypeInfo;
  parameterTypes: TypeInfo[];
  /** Vala's target association and actual callback argument position. */
  contextParameter?: string;
  contextArgumentIndex?: number;
}

type Context = CallableRecoveryContext;
type Parameter = NonNullable<Context["currentFunctionParams"]>[number];

function pointerBits(ctx: Context): number | undefined {
  const register = ctx.arch.getArgumentRegisters()[0];
  const bits = register && ctx.arch.registerBitWidth(register);
  return bits === 32 || bits === 64 ? bits : undefined;
}

function aliasDeclaration(
  type: TypeMetadata | string | undefined,
  ctx: Context,
): string | undefined {
  let text = typeof type === "string" ? type : type?.name;
  const seen = new Set<string>();
  while (typeof text === "string") {
    const name =
      /^(?:(?:const|volatile|restrict)\s+)*([A-Za-z_]\w*)(?:\s+(?:const|volatile|restrict))*$/
        .exec(text.trim())?.[1];
    if (!name) break;
    if (seen.has(name) || seen.size >= 8) return undefined;
    seen.add(name);
    const alias = ctx.r2?.getTypeAlias?.(name);
    if (!alias) break;
    text = alias;
  }
  return typeof text === "string" ? text.trim() : undefined;
}

function nativeType(text: string, ctx: Context): TypeInfo | undefined {
  const declaration = aliasDeclaration(text, ctx);
  if (!declaration || /[()?\[\]]/.test(declaration)) return undefined;
  const type = ctx.r2?.parseCType?.(declaration) ??
    typeInfoFromCType(declaration);
  if (!type) return undefined;
  if (type.isPointer) {
    const bits = pointerBits(ctx);
    return bits
      ? new TypeInfo(
        type.name,
        bits,
        true,
        false,
        undefined,
        type.underlyingType,
      )
      : undefined;
  }
  const metadataSize = ctx.r2?.getBaseTypeSizes?.().get(declaration);
  if (metadataSize) type.size = metadataSize;
  return type.name === "void" || type.size > 0 ? type : undefined;
}

function signatureFromDeclaration(
  declaration: string,
  ctx: Context,
): NativeCallableSignature | undefined {
  const match = /^(.+?)\(\s*([*^])\s*\)\s*\((.*)\)$/.exec(declaration);
  // An empty C parameter list is not a proof of zero arguments.
  if (!match || !match[3].trim()) return undefined;
  const resultType = nativeType(match[1].trim(), ctx);
  const parameters = match[3].trim() === "void" ? [] : splitTopLevel(match[3]);
  const parameterTypes = parameters.map((parameter) =>
    nativeType(parameter, ctx)
  );
  if (
    !resultType || parameterTypes.some((type) => !type || type.name === "void")
  ) {
    return undefined;
  }
  return {
    abi: match[2] === "^" ? "objc-block" : "function-pointer",
    resultType,
    parameterTypes: parameterTypes as TypeInfo[],
  };
}

function signature(
  parameter: Parameter,
  ctx: Context,
): NativeCallableSignature | undefined {
  const supplied = parameter.type?.callable;
  if (
    supplied &&
    (supplied.abi === "objc-block" || supplied.abi === "vala-delegate" ||
      supplied.abi === "function-pointer") &&
    supplied.resultType instanceof TypeInfo &&
    Array.isArray(supplied.parameterTypes) &&
    supplied.parameterTypes.every((type) => type instanceof TypeInfo)
  ) return supplied;
  const declaration = aliasDeclaration(parameter.type, ctx);
  if (!declaration) return undefined;
  const direct = signatureFromDeclaration(declaration, ctx);
  if (direct) return direct;

  // Clang's block typedef points to a full anonymous ABI header. Its source
  // __FuncPtr signature omits the implicit block argument used by invoke.
  const pointee = /^(?:struct\s+)?([A-Za-z_]\w*)\s*\*$/.exec(declaration)?.[1];
  const bits = pointerBits(ctx);
  if (!pointee || !bits) return undefined;
  const layouts = ctx.r2?.getStructLayouts?.() ??
    structLayoutsFrom(ctx.r2?.getStructsJson?.());
  const fields = layouts.get(pointee);
  if (!fields) return undefined;
  const bytes = bits / 8;
  for (
    const [name, offset] of [
      ["__isa", 0],
      ["__flags", bytes],
      ["__reserved", bytes + 4],
      ["__FuncPtr", bytes + 8],
      ["__descriptor", bytes * 2 + 8],
    ] as const
  ) {
    if (
      !fields.some((field) => field.name === name && field.offset === offset)
    ) {
      return undefined;
    }
  }
  const invoke = fields.find((field) => field.name === "__FuncPtr");
  for (const name of ["__isa", "__descriptor"]) {
    const field = fields.find((item) => item.name === name);
    if (!nativeType(field?.type ?? "", ctx)?.isPointer) {
      return undefined;
    }
  }
  for (const name of ["__flags", "__reserved"]) {
    const field = fields.find((item) => item.name === name);
    const type = nativeType(field?.type ?? "", ctx);
    const category = type && parseCTypeShape(type.name)?.scalar?.category;
    if (!type || type.isPointer || type.size !== 32 || category !== "integer") {
      return undefined;
    }
  }
  const parsed = signatureFromDeclaration(invoke?.type ?? "", ctx);
  return parsed ? { ...parsed, abi: "objc-block" } : undefined;
}

/** Resolve only literal/register copies and a single invoke-pointer load. */
function origin(
  ctx: Context,
  name: string,
  before: number,
  seen = new Set<string>(),
): IRExpression | undefined {
  const point = ctx.currentInsts[before];
  if (!point) return undefined;
  const pure = recoverCallableRegister(ctx, name, point);
  if (pure) return pure;
  const token = `${name}:${before}`;
  if (seen.has(token) || seen.size >= 32) return undefined;
  seen.add(token);
  const overlaps = ctx.arch.overlappingRegisters(name);
  const call = ctx.currentInsts[before];
  let memoryModified = false;
  for (let index = before - 1; index >= 0; index--) {
    const inst = ctx.currentInsts[index];
    if (
      ctx.instructionBlocks && call &&
      ctx.instructionBlocks.get(inst.addr) !==
        ctx.instructionBlocks.get(call.addr)
    ) return undefined;
    if (
      inst.isCall() || inst.isJump() || inst.isReturn() ||
      inst.unlifted?.length ||
      instructionHasStateBarrier(inst)
    ) return undefined;
    const effects = instructionExprs(inst);
    for (const effect of effects) {
      if (!(effect instanceof AssignExpression)) return undefined;
      if (
        effect.dst instanceof MemoryExpression ||
        (effect.dst as unknown) instanceof IRMemoryRef
      ) {
        memoryModified = true;
        continue;
      }
      if (
        !(effect.dst instanceof RegisterExpression) ||
        !overlaps.has(effect.dst.register.name)
      ) continue;
      if (
        effects.length !== 1 ||
        !ctx.arch.registerWriteDefines(effect.dst.register.name, name) ||
        ctx.arch.registerBitWidth(effect.dst.register.name) !==
          ctx.arch.registerBitWidth(name)
      ) return undefined;
      if (effect.src instanceof RegisterExpression) {
        if (
          effect.src.register.readAt !== undefined ||
          ctx.arch.registerBitWidth(effect.src.register.name) !==
            ctx.arch.registerBitWidth(name)
        ) return undefined;
        const value = origin(ctx, effect.src.register.name, index, seen);
        return memoryModified && value instanceof MemoryExpression
          ? undefined
          : value;
      }
      if (effect.src instanceof ConstantExpression) return effect.src;
      if (
        effect.src instanceof MemoryExpression && effect.src.memref.base &&
        !effect.src.memref.index &&
        effect.src.memref.base.readAt === undefined
      ) {
        if (memoryModified) return undefined;
        const base = origin(ctx, effect.src.memref.base.name, index, seen);
        if (!(base instanceof RegisterExpression)) return undefined;
        const source = effect.src.memref;
        const ref = new IRMemoryRef(
          base.register,
          source.offset,
          undefined,
          source.scale,
          source.size,
          source.typeInfo,
          source.sizeUnit,
        );
        return new MemoryExpression(ref);
      }
      return undefined;
    }
    if (
      !effects.length && inst.opcode !== IROpcode.Cmp &&
      inst.operands[0] instanceof IRRegister &&
      overlaps.has(inst.operands[0].name)
    ) return undefined;
    if (inst.opcode === IROpcode.Invalid && !effects.length) return undefined;
  }
  // Entry provenance is supplied exclusively by recoverCallableRegister's CFG
  // proof. The adapter-specific fallback only recognizes invoke loads.
  return undefined;
}

function entryParameter(
  value: IRExpression | undefined,
  ctx: Context,
): Parameter | undefined {
  return value instanceof RegisterExpression && value.register.entry
    ? functionParameterForRegister(
      ctx.currentFunctionParams,
      value.register.name,
      ctx.arch,
    )
    : undefined;
}

function expression(
  value: IRExpression | undefined,
  ctx: Context,
  call: IRInstruction,
  expected?: TypeInfo,
): ExprNode | undefined {
  if (!value) return undefined;
  const parameter = entryParameter(value, ctx);
  if (expected) {
    if (parameter) {
      const source = nativeType(
        String(parameter.type?.name ?? parameter.type),
        ctx,
      );
      if (
        !source || source.size !== expected.size ||
        source.isPointer !== expected.isPointer
      ) return undefined;
      if (source.isPointer) {
        if (
          source.name.replace(/\s/g, "") !== expected.name.replace(/\s/g, "")
        ) return undefined;
      } else {
        const sourceCategory = parseCTypeShape(source.name)?.scalar?.category;
        const expectedCategory = parseCTypeShape(expected.name)?.scalar
          ?.category;
        if (
          !sourceCategory || sourceCategory === "floating" ||
          sourceCategory !== expectedCategory
        ) return undefined;
      }
    } else if (value instanceof ConstantExpression) {
      const shape = parseCTypeShape(expected.name)?.scalar;
      const integer = exactInteger(value.constant.value);
      if (
        expected.isPointer || !shape || shape.category !== "integer" ||
        integer === undefined
      ) return undefined;
      if (value.constant.typeInfo) {
        const source = nativeType(value.constant.typeInfo.name, ctx);
        if (
          !source ||
          parseCTypeShape(source.name)?.scalar?.category !== "integer"
        ) return undefined;
      }
      const minimum = shape.unsigned ? 0n : -(1n << BigInt(expected.size - 1));
      const maximum = 1n << BigInt(expected.size - (shape.unsigned ? 0 : 1));
      if (integer < minimum || integer >= maximum) return undefined;
    } else return undefined;
  }
  if (
    parameter && value instanceof RegisterExpression &&
    value.register.size < (pointerBits(ctx) ?? 0)
  ) {
    const declared = nativeType(
      String(parameter.type?.name ?? parameter.type),
      ctx,
    );
    if (!declared || declared.size !== value.register.size) return undefined;
  }
  return parameter
    ? new VarRefExpr([call.addr, call.endAddr], parameter.name, parameter.type)
    : value instanceof ConstantExpression
    ? ctx.mapExpr(value, call)
    : undefined;
}

function sameEntry(
  left: IRExpression | undefined,
  right: IRExpression | undefined,
  ctx: Context,
): boolean {
  return left instanceof RegisterExpression &&
    right instanceof RegisterExpression &&
    left.register.entry === true && right.register.entry === true &&
    ctx.arch.sameRegister(left.register.name, right.register.name) &&
    ctx.arch.registerBitWidth(left.register.name) ===
      ctx.arch.registerBitWidth(right.register.name);
}

function scalarArguments(types: readonly TypeInfo[], ctx: Context): boolean {
  const bits = pointerBits(ctx);
  return !!bits && types.every((type) => {
    const category = parseCTypeShape(type.name)?.scalar?.category;
    return type.size > 0 && type.size <= bits &&
      (type.isPointer || (category !== undefined && category !== "floating"));
  });
}

export function recoverNativeCallable(
  ctx: Context,
  call: IRInstruction,
): CallableCallFact | undefined {
  const index = ctx.currentInsts.indexOf(call);
  const registers = ctx.arch.getArgumentRegisters();
  const bits = pointerBits(ctx);
  if (index < 0 || !bits) return undefined;
  const argument = (position: number, type?: TypeInfo) => {
    let register = registers[position];
    if (!register) return undefined;
    const fullRegister = register;
    if (type && !type.isPointer && type.size < bits) {
      register = [...ctx.arch.aliasesOf(register)].find((alias) =>
        ctx.arch.registerBitWidth(alias) === type.size
      ) ?? "";
    }
    const value = register ? origin(ctx, register, index) : undefined;
    if (value || register === fullRegister || !type) return value;
    // Full-width moves also copy their low integer view. Project only when
    // the frozen source parameter already has the requested source width;
    // a wider numeric source would require an explicit conversion instead.
    const full = origin(ctx, fullRegister, index);
    if (full instanceof ConstantExpression) return full;
    const parameter = entryParameter(full, ctx);
    const declared = parameter &&
      nativeType(String(parameter.type?.name ?? parameter.type), ctx);
    if (
      !(full instanceof RegisterExpression) || !declared ||
      declared.isPointer || declared.size !== type.size
    ) return undefined;
    const low = [...ctx.arch.aliasesOf(full.register.name)].find((alias) =>
      ctx.arch.registerBitWidth(alias) === type.size
    );
    if (!low) return undefined;
    const projected = new IRRegister(low, type.size);
    projected.entry = true;
    return new RegisterExpression(projected);
  };
  const target = ctx.fact.target;
  const targetValue = ctx.arch.isRegister(target)
    ? origin(ctx, target, index)
    : undefined;

  if (targetValue instanceof MemoryExpression) {
    const block = targetValue.memref.base;
    const width = targetValue.memref.sizeUnit === "bytes"
      ? Number(targetValue.memref.size) * 8
      : targetValue.memref.size;
    const parameter = block &&
      entryParameter(new RegisterExpression(block), ctx);
    const type = parameter && signature(parameter, ctx);
    if (
      !block || !parameter || type?.abi !== "objc-block" || width !== bits ||
      targetValue.memref.offset !== bits / 8 + 8 ||
      !sameEntry(new RegisterExpression(block), argument(0), ctx) ||
      !scalarArguments(type.parameterTypes, ctx) ||
      !(type.resultType.name === "void" ||
        scalarArguments([type.resultType], ctx))
    ) return undefined;
    const args = type.parameterTypes.map((argumentType, position) =>
      expression(argument(position + 1, argumentType), ctx, call, argumentType)
    );
    if (args.some((value) => !value)) return undefined;
    return {
      abi: "objc-block",
      callee: new VarRefExpr(
        [call.addr, call.endAddr],
        parameter.name,
        parameter.type,
      ),
      code: ctx.mapOperand(new IRRegister(target, bits), call),
      context: expression(new RegisterExpression(block), ctx, call),
      args: args as ExprNode[],
      resultType: type.resultType,
      provenance: ["signature", "entry-parameter", "register-defs"],
    };
  }

  const parameter = entryParameter(targetValue, ctx);
  if (parameter) {
    const type = signature(parameter, ctx);
    if (
      !type || type.abi === "objc-block" ||
      !scalarArguments(type.parameterTypes, ctx) ||
      !(type.resultType.name === "void" ||
        scalarArguments([type.resultType], ctx))
    ) return undefined;
    let context: ExprNode | undefined;
    let hidden = -1;
    if (type.abi === "vala-delegate") {
      hidden = type.contextArgumentIndex ?? -1;
      const contextParameter = ctx.currentFunctionParams?.find((item) =>
        item.name === type.contextParameter
      );
      const storage = contextParameter?.storage ?? contextParameter?.ref;
      const contextType = contextParameter && nativeType(
        String(contextParameter.type?.name ?? contextParameter.type),
        ctx,
      );
      const expected = typeof storage === "string" && storage
        ? new IRRegister(storage, ctx.arch.registerBitWidth(storage))
        : undefined;
      if (expected) expected.entry = true;
      if (
        !contextParameter || !contextType?.isPointer ||
        contextType.size !== bits ||
        !storage || !Number.isInteger(hidden) ||
        hidden < 0 ||
        hidden > type.parameterTypes.length ||
        !expected ||
        !sameEntry(new RegisterExpression(expected), argument(hidden), ctx)
      ) return undefined;
      context = expression(argument(hidden), ctx, call);
    }
    const args = type.parameterTypes.map((argumentType, position) =>
      expression(
        argument(
          position >= hidden && hidden >= 0 ? position + 1 : position,
          argumentType,
        ),
        ctx,
        call,
        argumentType,
      )
    );
    if (args.some((value) => !value)) return undefined;
    return {
      abi: type.abi,
      callee: new VarRefExpr(
        [call.addr, call.endAddr],
        parameter.name,
        parameter.type,
      ),
      code: expression(targetValue, ctx, call),
      context,
      args: args as ExprNode[],
      resultType: type.resultType,
      provenance: ["signature", "entry-parameter", "register-defs"],
    };
  }

  const method = ctx.fact.targetAddr === undefined
    ? undefined
    : ctx.r2?.getCPlusPlusFunctionAt?.(ctx.fact.targetAddr);
  if (
    method?.name !== "operator()" || !method.owner || method.isStatic ||
    // A missing static flag is not proof of an implicit receiver (C++23
    // permits static operator()). Const/virtual member evidence is proof.
    !(method.isConst || method.isVirtual)
  ) {
    return undefined;
  }
  const receiverValue = argument(0);
  const receiver = entryParameter(receiverValue, ctx);
  const owner = String(receiver?.type?.name ?? receiver?.type ?? "")
    .replace(/\b(?:const|volatile|class|struct)\b/g, "").replace(/[&*]/g, "")
    .trim();
  if (!receiver || owner !== method.owner) return undefined;
  const fromTypes = ctx.r2?.getFunctionType?.(ctx.fact.targetAddr!);
  const fromSource = !fromTypes?.ret || fromTypes.ret === "void"
    ? ctx.r2?.getFunctionSignature?.(ctx.fact.targetAddr!)
    : undefined;
  const prototype = fromSource?.reflowNativeSourceSignature
    ? fromSource
    : fromTypes;
  const resultType = prototype?.ret && nativeType(prototype.ret, ctx);
  const types = method.parameterTypes.map((type) => nativeType(type, ctx));
  if (
    !resultType || types.some((type) => !type) ||
    !scalarArguments(types as TypeInfo[], ctx) ||
    !(resultType.name === "void" || scalarArguments([resultType], ctx))
  ) return undefined;
  const args = types.map((argumentType, position) =>
    expression(argument(position + 1, argumentType), ctx, call, argumentType)
  );
  if (args.some((value) => !value)) return undefined;
  const object = expression(receiverValue, ctx, call)!;
  const callee =
    receiver.type?.isPointer || String(receiver.type?.name ?? "").includes("*")
      ? new UnaryExpr([call.addr, call.endAddr], "*" as UnaryOperator, object)
      : object;
  return {
    abi: "cpp-callable",
    callee,
    context: object,
    args: args as ExprNode[],
    resultType,
    provenance: ["signature", "entry-parameter", "register-defs"],
  };
}
