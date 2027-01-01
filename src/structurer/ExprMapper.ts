import { beforeArmAllocation } from "../semantics/ArmStackAlias.ts";
import type { ReceiverLayout } from "../analysis/ReceiverLayout.ts";
import { snapshotBefore } from "../passes/DefinitionState.ts";
import { interiorAddress } from "../semantics/MemoryAddress.ts";
import { registerWriteIndex } from "../analysis/RegisterInputs.ts";
// src/structurer/ExprMapper.ts
// Extracted from Structurer.ts - handles mapping IR expressions to AST expressions

import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  IRExpression,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  type IRVariableFact,
  MemoryExpression,
  NullishExpression,
  OpaqueValueExpression,
  RegisterExpression,
  SourceValueExpression,
  SystemEffectExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
  UnknownValueExpression,
} from "../ir/IR.ts";
import {
  AddrRange,
  ArrayAccessExpr,
  BinaryExpr,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  EnumConstExpr,
  ExprNode,
  MemberAccessExpr,
  MemExpr,
  NullishExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import {
  BinaryOperator,
  binaryOps,
  UnaryOperator,
  unaryOps,
} from "../ir/IRTypes.ts";
import { constantAdjustment, exactInteger } from "../ir/ConstantFolding.ts";
import {
  type GlobalVariableInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { Logger } from "../utils/Logger.ts";
import {
  type DalvikAstContext,
  dalvikOpaqueToAst,
} from "../semantics/Dalvik.ts";
import { ArchModel, MIN_MAPPED_ADDR } from "../arch/ArchUtils.ts";
import { StackSlotNameMap } from "./StackSlot.ts";
import { overflowExpression } from "../analysis/ConditionRecovery.ts";
import {
  functionParameterForRegister,
  functionParameterIndexForRegister,
  type LocatedFunctionParameter,
} from "../analysis/FunctionParameterStorage.ts";
import { arrayMember, structAccess } from "./TypedMemoryAccess.ts";
import { scalarBytes, typeShape } from "../types/CTypeParser.ts";
import {
  type StructLayouts,
  structLayoutsFrom,
  structSize,
} from "../types/StructLayout.ts";

/**
 * Context needed for expression mapping
 */
export interface ExprMapperContext {
  threadPointerReads?: ReadonlySet<IRMemoryRef>;
  sourceRegisters?: ReadonlyMap<number, ReadonlyMap<string, ExprNode>>;
  r2?: Radare2Interface;
  currentInsts: IRInstruction[];
  currentInstruction?: IRInstruction;
  instructionBlocks?: ReadonlyMap<number, number>;
  addressSnapshots?: ReadonlyMap<
    number,
    { regs: ReadonlyMap<string, IRExpression | null> }
  >;
  /** Keep escaped stack storage as memory instead of independent scalar locals. */
  preserveStackMemory?: boolean;
  localVarMap: StackSlotNameMap;
  currentFunctionParams?: Array<LocatedFunctionParameter<TypeInfo>>;
  getArgRegisters: () => string[];
  arch?: ArchModel;
  /** Fields of the class whose method is being decompiled (for self.field). */
  receiverInputs?: ReadonlyMap<number, ReadonlySet<string>>;
  receiverLayout?: ReceiverLayout;
  /** afvj local/arg facts (name, type, stack storage) for field-aware locals. */
  localVarFacts?: readonly IRVariableFact[];
}

/**
 * Maps IR expressions to AST expression nodes.
 */
export class ExprMapper {
  private log = new Logger("ExprMapper");
  private strNameCache: Map<string, string> | null = null;
  private ctx: ExprMapperContext;
  private fallbackArch?: ArchModel;
  /**
   * When set, a constant that points at a string is rendered as its pointer
   * symbol (`str.foo`) rather than the decoded string literal. Callers toggle
   * this for call arguments whose callee parameter is a non-`char` pointer
   * (`void *`, `int *`, …): `free("foo")` is a pointer being freed, not string
   * content, so the symbolic pointer reads correctly.
   */
  suppressStringLiteral = false;

  private archModel(): ArchModel {
    if (this.ctx.arch) return this.ctx.arch;
    this.fallbackArch ??= ArchModel.fromRegisterProfile();
    return this.fallbackArch;
  }

  constructor(ctx: ExprMapperContext) {
    this.ctx = ctx;
  }

  /**
   * Update the context (called when processing a new function)
   */
  updateContext(ctx: Partial<ExprMapperContext>): void {
    // Moving the cursor does not invalidate the function's definitions.
    if ("currentInsts" in ctx || "arch" in ctx || "instructionBlocks" in ctx) {
      this.writes = undefined;
      this.stackCheck = undefined;
    }
    Object.assign(this.ctx, ctx);
  }

  atInstruction<T>(at: IRInstruction | undefined, map: () => T): T {
    const previous = this.ctx.currentInstruction;
    this.ctx.currentInstruction = at;
    try {
      return map();
    } finally {
      this.ctx.currentInstruction = previous;
    }
  }

  /** Map IRExpression to AST ExprNode. */
  mapExpr(expr: IRExpression, write = false): ExprNode {
    const mapped = this.mapValue(expr, write);
    if (mapped instanceof ExprNode) {
      mapped.integer = expr.integer;
      mapped.address = expr.address
        ? { ...mapped.address, ...expr.address }
        : mapped.address;
    }
    return mapped;
  }

  private mapValue(expr: IRExpression, write: boolean): ExprNode {
    const range: AddrRange = [0, 0];
    if (expr instanceof NullishExpression) {
      return new NullishExpr(range, expr.literalKind);
    }
    if (expr instanceof SourceValueExpression) return expr.value;
    // Be defensive around IR produced by older/custom lifters: memory
    // operands used directly as expressions are dereferences, never string
    // constants containing their debug representation.
    if (expr instanceof IRMemoryRef) {
      return this.mapExpr(new MemoryExpression(expr));
    }
    if (expr instanceof OpaqueValueExpression) {
      return dalvikOpaqueToAst(expr, this.dalvikAstContext(range));
    }
    if (expr instanceof SystemEffectExpression) {
      const inst = this.ctx.currentInstruction;
      const call = new CallExpr(
        inst ? [inst.addr, inst.endAddr] : range,
        expr.intrinsic,
        expr.operands.map((operand) => this.mapExpr(operand)),
        expr.output
          ? TypeInfo.integer(expr.output.size, false)
          : new TypeInfo("void", 0),
      );
      call.callKind = "system-effect";
      call.machineClobbers = expr.clobbers;
      call.doesNotReturn = expr.terminates;
      return call;
    }
    if (expr instanceof UnknownValueExpression) {
      return this.unknownValue(expr.reason, expr.addr);
    }
    if (expr instanceof UnknownEffectExpression) {
      const tokens = expr.tokens.length > 0
        ? `; tokens: ${expr.tokens.join(", ")}`
        : "";
      const source = expr.source ? `; ESIL: ${expr.source}` : "";
      return this.unknownEffect(`${expr.reason}${tokens}${source}`);
    }
    if (expr instanceof ConversionExpression) {
      if (/^u?int(?:8|16|32|64)_t$/.test(expr.operation)) {
        return new CastExpr(
          range,
          TypeInfo.integer(
            Number(expr.operation.match(/\d+/)![0]),
            !expr.operation.startsWith("u"),
          ),
          this.mapExpr(expr.value),
        );
      }
      const numeric = this.numericConversion(expr, range);
      if (numeric) return numeric;
      const args = [this.mapExpr(expr.value)];
      if (expr.size) args.push(this.mapExpr(expr.size));
      const call = new CallExpr(
        range,
        `__reflow_esil_${expr.operation.toLowerCase()}`,
        args,
      );
      if (expr.operation === "F2D" || expr.operation === "D2F") {
        call.callKind = "pure-intrinsic";
      }
      return call;
    }
    if (expr instanceof ConditionalExpression) {
      return new ConditionalExpr(
        range,
        this.mapExpr(expr.condition),
        this.mapExpr(expr.whenTrue),
        this.mapExpr(expr.whenFalse),
      );
    }
    if (expr instanceof ConditionalEffectExpression) {
      return this.unknownEffect("conditional effect used as a value");
    }
    if (expr instanceof ConstantExpression) {
      if (
        typeof expr.constant.value === "number" &&
        /^(?:float|double)$/.test(expr.constant.typeInfo?.name ?? "")
      ) {
        return new ConstExpr(
          range,
          expr.constant.value,
          expr.constant.typeInfo,
        );
      }
      if (expr.constant.enumHint) {
        const { member, type } = expr.constant.enumHint;
        return new EnumConstExpr(
          range,
          member,
          undefined,
          this.ctx.r2?.parseCType?.("enum " + type),
        );
      }
      if (expr.constant.integerFormat) {
        const literal = new ConstExpr(
          range,
          expr.constant.value,
          expr.constant.typeInfo,
        );
        literal.integerFormat = expr.constant.integerFormat;
        return literal;
      }
      const cfString = this.cfStringLiteral(
        expr.constant.value,
        expr.constant.typeInfo,
      );
      if (cfString) return cfString;
      // Prefer resolved string metadata if available. When the consuming
      // parameter is a non-char pointer, fall through to the symbol-first
      // address logic below so the pointer renders as `str.foo`, not `"foo"`.
      if (
        expr.constant.resolvedString !== undefined &&
        !this.suppressStringLiteral
      ) {
        return new ConstExpr(
          range,
          expr.constant.resolvedString,
          expr.constant.typeInfo,
        );
      }
      // Preserve the bits until the consumer selects an interpretation.
      if (
        expr.constant.asciiString || expr.constant.doubleValue !== undefined
      ) {
        const out = new ConstExpr(
          range,
          expr.constant.value,
          expr.constant.typeInfo,
        );
        out.asciiComment = expr.constant.asciiString;
        out.doubleValue = expr.constant.doubleValue;
        return out;
      }
      // Try resolving address-like constants to string symbols first (symbol-first approach)
      const val = expr.constant.value;
      if (typeof val === "number" || typeof val === "bigint") {
        try {
          let addr: number;
          if (typeof val === "bigint") {
            // Check if bigint is too large for safe Number conversion
            // Values > 2^53 lose precision; values close to 2^64 are likely signed -1 etc
            if (val > BigInt(Number.MAX_SAFE_INTEGER) || val < BigInt(0)) {
              // Skip address lookup for very large or negative bigints
              addr = NaN;
            } else {
              addr = Number(val);
            }
          } else {
            addr = val;
          }
          // Only treat large POSITIVE numeric values as addresses. Negative
          // constants are sign-extended bitmasks (`x & ~0xff0000` lifts to a
          // negative immediate), never addresses; abs() would smuggle them
          // into an `fdj @ 0x-ff0001` query. Small integers (0/3/4) stay ints.
          if (
            Number.isFinite(addr) &&
            typeof addr === "number" &&
            addr > MIN_MAPPED_ADDR
          ) {
            const selector = this.ctx.r2?.getObjCSelectorAt?.(addr);
            if (selector) return new ConstExpr(range, selector);
            const object = this.ctx.r2?.getGlobalContaining?.(addr) ??
              this.ctx.r2?.getGlobalAt?.(addr);
            const global = object?.addr === addr ? object : undefined;
            if (
              object && addr > object.addr &&
              this.isCleanSymbolName(object.name)
            ) {
              const field = this.globalMember(
                object,
                range,
                addr - object.addr,
              );
              if (field) {
                const ref = new UnaryExpr(
                  range,
                  UnaryOperator.AddressOf,
                  field,
                );
                ref.address = {
                  bits: expr.constant.size || 64,
                  unit: "bytes",
                  absolute: addr,
                };
                return ref;
              }
            }
            const nameAt = global?.name ?? this.ctx.r2?.getNameAt?.(addr);
            try {
              this.log.debug(
                `mapExpr: constant val=${val} addr=${addr} nameAt=${nameAt}`,
              );
            } catch (e) {
              this.log.debug("suppressed: " + e);
            }
            if (nameAt && typeof nameAt === "string" && /^str\./.test(nameAt)) {
              // Prefer the literal when the string table can resolve this
              // symbol. Keep the symbolic reference as a lossless fallback
              // for clients that only expose flags. A non-char pointer
              // parameter wants the pointer, so keep the symbol.
              const string = this.suppressStringLiteral
                ? undefined
                : this.resolveStringByName(nameAt);
              return string !== undefined
                ? new ConstExpr(range, string)
                : new VarRefExpr(range, nameAt);
            }
            // A non-string address that resolves to a named global, reloc, or
            // symbol is the ADDRESS of that entity — an adrp/add pair
            // materializing `&sym` (or a synthesized `&global.commonN` for the
            // anonymous __common globals). Render it as an address-of so the
            // raw pointer constant reads as the thing it points at.
            const symName = global
              ? { name: global.name, offset: 0 }
              : this.nameForAddress(addr);
            if (
              symName && symName.offset === 0 &&
              this.isCleanSymbolName(symName.name)
            ) {
              const reference = new UnaryExpr(
                range,
                UnaryOperator.AddressOf,
                new VarRefExpr(
                  range,
                  symName.name,
                  global ? this.ctx.r2?.parseCType?.(global.type) : undefined,
                ),
              );
              reference.address = {
                bits: expr.constant.size || 64,
                unit: "bytes",
                absolute: addr,
              };
              return reference;
            }
          } else {
            try {
              this.log.debug(
                `mapExpr: constant val=${val} addr=${addr} (treated as small integer, skipping addr lookup)`,
              );
            } catch (e) {
              this.log.debug("suppressed: " + e);
            }
          }
        } catch (e) {
          this.log.debug("suppressed: " + e);
        }
        // Try mapping numeric constants to enums, but only when the IR TypeInfo suggests an enum
        try {
          // Treat zero as numeric NULL/0 (do not map to enums like ET_NONE by default)
          if (typeof val === "number" && Number(val) === 0) {
            return new ConstExpr(range, 0);
          }
          const en = this.ctx.r2?.getEnumNameForValue
            ? this.ctx.r2.getEnumNameForValue(val)
            : undefined;
          try {
            this.log.debug(`mapExpr: enum lookup for val=${val} -> ${en}`);
          } catch (e) {
            this.log.debug("suppressed: " + e);
          }
          if (
            en && expr.constant && expr.constant.typeInfo &&
            typeof expr.constant.typeInfo.name === "string"
          ) {
            const parts = en.split("::");
            const enumName = parts[0];
            const tname = String(
              (expr.constant.typeInfo &&
                expr.constant.typeInfo.name) || "",
            ).toLowerCase();
            if (
              tname.includes(enumName.toLowerCase()) || tname.includes("enum")
            ) {
              if (parts.length === 2) {
                return new EnumConstExpr(
                  range,
                  parts[1],
                  parts[0],
                  expr.constant.typeInfo,
                );
              }
              return new EnumConstExpr(
                range,
                en,
                undefined,
                expr.constant.typeInfo,
              );
            }
          }
        } catch (e) {
          this.log.debug("suppressed: " + e);
        }
      }
      // expr.constant.value may be bigint; cast to allow number|string
      return new ConstExpr(
        range,
        expr.constant.value,
        expr.constant.typeInfo,
      );
    }
    if (expr instanceof RegisterExpression) {
      return this.mapRegister(expr.register, range);
    }
    if (expr instanceof MemoryExpression) {
      // Build an address expression from IRMemoryRef {base, index, scale, offset}
      const mr = expr.memref;
      if (
        (mr.symbol || mr.hardwareRegister) && !mr.base && !mr.index &&
        mr.addressMask === undefined
      ) {
        const global = !mr.hardwareRegister &&
          this.globalMemory(mr, mr.offset, range);
        if (global) return global;
        const memory = new MemExpr(
          range,
          new ConstExpr(range, mr.offset),
          this.memoryValueType(mr),
        );
        memory.hardwareRegister = mr.hardwareRegister;
        memory.symbol = mr.symbol;
        return memory;
      }
      if (
        mr.addressMask !== undefined || mr.indexSignedBits !== undefined ||
        mr.hardwareRegister
      ) {
        let address: IRExpression = mr.base
          ? new RegisterExpression(mr.base)
          : new ConstantExpression(new IRConstant(0, 64));
        if (mr.index) {
          const index = new RegisterExpression(mr.index);
          const extended = mr.indexSignedBits
            ? new BinaryOpExpression(
              BinaryOperator.SignExt,
              index,
              new ConstantExpression(new IRConstant(mr.indexSignedBits, 64)),
              { bits: mr.address.bits, signed: true, overflow: "wrap" },
            )
            : index;
          address = new BinaryOpExpression(
            BinaryOperator.Add,
            address,
            new BinaryOpExpression(
              BinaryOperator.Mul,
              extended,
              new ConstantExpression(new IRConstant(mr.scale, 64)),
            ),
          );
        }
        if (mr.offset) {
          address = new BinaryOpExpression(
            BinaryOperator.Add,
            address,
            new ConstantExpression(new IRConstant(mr.offset, 64)),
          );
        }
        if (mr.addressMask !== undefined) {
          address = new BinaryOpExpression(
            BinaryOperator.And,
            address,
            new ConstantExpression(new IRConstant(mr.addressMask, 64)),
          );
        }
        const memory = new MemExpr(
          range,
          this.mapExpr(address),
          this.memoryValueType(mr),
        );
        memory.hardwareRegister = mr.hardwareRegister;
        return memory;
      }
      const fieldAccess = this.selfFieldAccess(mr, range);
      if (fieldAccess) return fieldAccess;
      const structField = this.structLocalFieldAccess(mr, range);
      if (structField) return structField;
      const element = this.arrayLocalAccess(mr, range);
      if (element) return element;
      const local = this.indirectStackLocal(expr);
      if (local) return local;
      // Try to resolve to a local variable name if known: (base:offset) -> local name
      try {
        const localVarMap = write &&
              beforeArmAllocation(
                this.archModel(),
                this.ctx.currentInsts,
                this.ctx.currentInstruction,
                mr,
              ) || this.ctx.preserveStackMemory && mr.base &&
            this.archModel().isStackBase(mr.base.name)
          ? undefined
          : this.ctx.localVarMap;
        if (mr.base && typeof mr.offset === "number" && localVarMap) {
          const cached = localVarMap.getMemoryRef(mr);
          const sites = this.ctx.currentInstruction?.variableAccess;
          if (sites && hasFixedBaseOffset(mr)) {
            const names = write ? sites.writes : sites.reads;
            const matches = this.ctx.localVarFacts?.filter((
              { name, storage },
            ) =>
              names.includes(name) && storage.kind === "stack" &&
              this.archModel().sameRegister(storage.base, mr.base.name) &&
              storage.offset === mr.offset && storage.width &&
              storage.width ===
                (mr.sizeUnit === "bytes" ? (mr.size ?? 0) * 8 : mr.size)
            );
            if (
              matches?.length === 1 && (!cached || cached === matches[0].name ||
                this.ctx.localVarFacts?.some((f) => f.name === cached))
            ) {
              return new VarRefExpr(range, matches[0].name, matches[0].type);
            }
          }
          if (cached) {
            const param = this.ctx.currentFunctionParams?.find((candidate) =>
              candidate.name === cached
            );
            return new VarRefExpr(range, cached, param?.type);
          }
          // If no direct local mapping, try to map this stack slot to
          // a function parameter so we can surface a meaningful name.
          const param = this.entryParameterSpilledTo(mr);
          if (param) {
            localVarMap.setMemoryRef(mr, param.name);
            return new VarRefExpr(range, param.name, param.type);
          }
        }
      } catch (e) {
        this.log.debug("suppressed: " + e);
      }

      const absolute = this.absoluteAddressForMemoryRef(mr);
      if (absolute !== undefined) {
        const bits = mr.sizeUnit === "bytes"
          ? (mr.size ?? 0) * 8
          : mr.size ?? 0;
        const hardware = this.ctx.r2?.getHardwareRegisterAt?.(absolute, bits);
        if (hardware) {
          const memory = new MemExpr(
            range,
            new ConstExpr(range, absolute),
            this.memoryValueType(mr),
          );
          memory.hardwareRegister = hardware;
          return memory;
        }
        if (
          !write && mr.base &&
          (!bits ||
            bits === this.archModel().pointerSizeForRegister(mr.base.name) * 8)
        ) {
          const selector = this.ctx.r2?.getObjCSelectorAt?.(absolute);
          if (selector) return new ConstExpr(range, selector, mr.typeInfo);
        }
        const global = this.globalMemory(mr, absolute, range);
        if (global) return global;
        const named = this.nameForAddress(absolute);
        let addrExpr: ExprNode = new VarRefExpr(
          range,
          named?.name ?? `0x${absolute.toString(16)}`,
        );
        if (named?.offset) {
          addrExpr = new BinaryExpr(
            range,
            BinaryOperator.Add,
            addrExpr,
            new ConstExpr(range, named.offset),
          );
        }
        return new MemExpr(range, addrExpr, this.memoryValueType(mr));
      }

      let inner: ExprNode | undefined;
      if (!write && this.ctx.threadPointerReads?.has(mr)) {
        const pointer = new CallExpr(
          range,
          "__builtin_thread_pointer",
          [],
          new TypeInfo("void *", 64, true),
        );
        pointer.callKind = "pure-intrinsic";
        pointer.machineClobbers = [];
        // The displacement counts bytes regardless of the load width.
        const base = new CastExpr(
          range,
          new TypeInfo("uintptr_t", 64),
          pointer,
        );
        base.requiredInC = true;
        inner = base;
      } else if (mr.base) {
        inner = this.mapOperand(mr.base);
      }
      if (mr.index) {
        const idx = this.mapOperand(mr.index);
        const scaled = mr.scale && mr.scale !== 1
          ? new BinaryExpr(
            range,
            BinaryOperator.Mul,
            idx,
            new ConstExpr(range, mr.scale),
          )
          : idx;
        inner = inner
          ? new BinaryExpr(range, BinaryOperator.Add, inner, scaled)
          : scaled;
      }
      if (mr.offset) {
        const off = new ConstExpr(range, mr.offset);
        inner = inner
          ? new BinaryExpr(range, BinaryOperator.Add, inner, off)
          : off;
      }
      if (!inner) inner = new ConstExpr(range, 0);
      return new MemExpr(range, inner, this.memoryValueType(mr));
    }
    if (expr instanceof UnaryOpExpression) {
      const operand = this.mapExpr(expr.operand);
      if (expr.op === "*") {
        return new MemExpr(
          range,
          operand,
          expr.integer
            ? TypeInfo.integer(expr.integer.bits, expr.integer.signed)
            : undefined,
        );
      }
      const op = unaryOps.get(expr.op);
      if (!op) return this.unknownValue(expr.op, undefined, operand);
      return new UnaryExpr(
        range,
        op,
        operand,
        expr.floating ? TypeInfo.float(expr.floating) : undefined,
      );
    }
    if (expr instanceof BinaryOpExpression) {
      // Sign-extending a literal is a no-op worth spelling as the literal
      // (`imul` widens both operands: `(int64_t)(int32_t)100` -> `100`).
      if (
        expr.op === BinaryOperator.SignExt &&
        expr.left instanceof ConstantExpression &&
        expr.right instanceof ConstantExpression &&
        typeof expr.left.constant.value !== "string"
      ) {
        const bits = BigInt.asUintN(64, BigInt(expr.right.constant.value));
        const width = bits >= 64n ? 64 : Number(bits);
        const value = BigInt.asIntN(width, BigInt(expr.left.constant.value));
        return new ConstExpr(
          range,
          Number.isSafeInteger(Number(value)) ? Number(value) : value,
          expr.left.constant.typeInfo,
        );
      }
      let left = this.mapExpr(expr.left);
      const right = this.mapExpr(expr.right);
      // LSR reads the register view, even when the ABI parameter was
      // inferred as a wider type. Sign bits above Wn must not shift in.
      const shiftWidth = left.integer?.bits ?? left.typeInfo?.size;
      if (
        expr.op === BinaryOperator.Shr && left.typeInfo && shiftWidth &&
        [8, 16, 32, 64].includes(shiftWidth) &&
        left.typeInfo.name !== `uint${shiftWidth}_t`
      ) {
        left = new CastExpr(
          range,
          TypeInfo.integer(shiftWidth, false),
          left,
        );
      }
      const op = binaryOps.get(expr.op);
      if (!op) return this.unknownValue(expr.op, undefined, left, right);
      const floating = expr.floating;
      // Post-indexed accesses lift to `1 + (x + 0)`. Write `x + 1`.
      const isLiteral = (value: ExprNode): value is ConstExpr =>
        value instanceof ConstExpr && typeof value.value !== "string";
      const sum = expr.op === BinaryOperator.Add && !floating;
      const swap = sum && isLiteral(left) && !isLiteral(right);
      const [first, second] = swap ? [right, left] : [left, right];
      if (
        sum && isLiteral(second) && Number(second.value) === 0 &&
        first.integer && expr.integer &&
        first.integer.bits <= expr.integer.bits
      ) return first;
      const binary = new BinaryExpr(
        range,
        op,
        first,
        second,
        floating === 32 || floating === 64
          ? TypeInfo.float(floating)
          : undefined,
      );
      binary.floating = !!floating;
      return binary;
    }
    if (expr instanceof AssignExpression) {
      // For expressions, assignment might represent a value; return the src
      return this.mapExpr(expr.src);
    }
    return new ConstExpr(range, expr.toString());
  }

  /**
   * ESIL integer/float conversions as C casts (`scvtf` = `(double)(int64_t)x`,
   * `fcvtzs` = `(int32_t)d`) and rounding ops as libm calls. Bit
   * reinterpretation (F2D/D2F) stays for the architecture's float pass.
   */
  private numericConversion(
    expr: ConversionExpression,
    range: AddrRange,
  ): ExprNode | undefined {
    const double = TypeInfo.float(64);
    const width = (value: IRExpression): number | undefined => {
      if (value instanceof RegisterExpression) return value.register.size;
      if (
        value instanceof BinaryOpExpression &&
        value.op === BinaryOperator.SignExt &&
        value.right instanceof ConstantExpression
      ) return Number(value.right.constant.value);
      return undefined;
    };
    const integer = (value: IRExpression, signed: boolean): ExprNode => {
      let inner = value;
      if (
        signed && inner instanceof BinaryOpExpression &&
        inner.op === BinaryOperator.SignExt
      ) inner = inner.left;
      const bits = width(value);
      const mapped = this.mapExpr(inner);
      return bits && [8, 16, 32, 64].includes(bits)
        ? new CastExpr(range, TypeInfo.integer(bits, signed), mapped)
        : mapped;
    };
    const size = expr.size instanceof ConstantExpression
      ? Number(expr.size.constant.value)
      : undefined;
    switch (expr.operation) {
      case "I2D":
      case "U2D":
        return new CastExpr(
          range,
          double,
          integer(expr.value, expr.operation === "I2D"),
        );
      case "D2I":
      case "D2U":
      case "D2IS":
      case "D2US": {
        const bits = size && [8, 16, 32, 64].includes(size) ? size : 64;
        return new CastExpr(
          range,
          TypeInfo.integer(bits, !/U/.test(expr.operation.slice(1))),
          this.mapExpr(expr.value),
        );
      }
      case "OVERFLOW":
        // Signed overflow of an add/sub, the V flag (`b.vs`, `cset vs`).
        return overflowExpression(range, this.mapExpr(expr.value));
      case "LOG2":
      case "EXP2":
      case "LOG2P1":
      case "EXP2M1":
      case "FSCALE": {
        const name = expr.operation.toLowerCase();
        const args = [this.mapExpr(expr.value)];
        if (expr.size) args.push(this.mapExpr(expr.size));
        const call = new CallExpr(
          range,
          name === "log2" || name === "exp2" ? name : `__reflow_esil_${name}`,
          args,
          double,
        );
        call.callKind = "esil-math";
        return call;
      }
      case "CEIL":
      case "FLOOR":
      case "ROUND":
      case "SQRT":
        return new CallExpr(
          range,
          expr.operation.toLowerCase(),
          [this.mapExpr(expr.value)],
          double,
        );
    }
    return undefined;
  }

  private unknownValue(
    reason: string,
    addr = this.ctx.currentInstruction?.addr ?? 0,
    ...operands: ExprNode[]
  ): CallExpr {
    return CallExpr.unknownValue([addr, addr], reason, ...operands);
  }

  private unknownEffect(reason: string): CallExpr {
    const inst = this.ctx.currentInstruction;
    const range: AddrRange = inst ? [inst.addr, inst.endAddr] : [0, 0];
    const call = new CallExpr(
      range,
      "__reflow_unknown_effect",
      [new ConstExpr(range, reason)],
      new TypeInfo("void", 0),
    );
    // This is a state barrier rendered with call syntax, not an ABI call
    // whose result can be assigned to the architecture's return register.
    call.callKind = "opaque-effect";
    return call;
  }

  /** Map IROperand to AST ExprNode if possible. */
  mapOperand(op: IROperand): ExprNode {
    if (op instanceof IRMemoryRef) {
      return this.mapExpr(new MemoryExpression(op));
    }
    if (op instanceof IRRegister) {
      return this.mapExpr(new RegisterExpression(op));
    }
    if (op instanceof IRConstant) {
      const cfString = this.cfStringLiteral(op.value, op.typeInfo);
      if (cfString) return cfString;
      return new ConstExpr([0, 0] as AddrRange, op.value, op.typeInfo);
    }
    // fallback to expression mapping
    return this.mapExpr(op);
  }

  mapConditionOperand(
    op: IROperand,
    params = this.ctx.currentFunctionParams,
  ): ExprNode {
    const mapped = this.mapOperand(op);
    if (!(mapped instanceof VarRefExpr)) return mapped;
    const parameter = functionParameterForRegister(
      params,
      mapped.name,
      this.archModel(),
    );
    if (!parameter) return mapped;
    const value = new VarRefExpr(
      mapped.addrRange,
      parameter.name,
      parameter.type ?? mapped.typeInfo,
    );
    // `test edi, edi` reads half of a parameter declared with 64 bits.
    value.integer = mapped.integer;
    return value;
  }

  private cfStringLiteral(
    value: number | bigint,
    typeInfo?: TypeInfo,
  ): ConstExpr | undefined {
    let address: number;
    if (typeof value === "bigint") {
      if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
        return undefined;
      }
      address = Number(value);
    } else {
      address = value;
    }
    if (!Number.isSafeInteger(address) || address < 0) return undefined;
    const text = this.ctx.r2?.getCFStringAt?.(address);
    if (text === undefined) return undefined;
    const literal = new ConstExpr([0, 0], text, typeInfo);
    literal.literalKind = "cfstring";
    return literal;
  }

  /**
   * Find a prologue spill of an untouched register argument into `mr`.
   * Argument registers stop denoting function inputs after a call or an
   * assignment to the register (including one of its width aliases).
   */
  private entryParameterSpilledTo(
    mr: IRMemoryRef,
  ): { name: string; type?: TypeInfo } | undefined {
    const params = this.ctx.currentFunctionParams;
    const argRegs = this.ctx.getArgRegisters();
    const arch = this.archModel();
    if (!hasFixedBaseOffset(mr) || !arch.isStackBase(mr.base.name)) {
      return undefined;
    }
    const hasExplicitStorage = params?.some((parameter) =>
      parameter.storage || parameter.ref
    );
    if (
      !params?.length || (!hasExplicitStorage && argRegs.length === 0) ||
      arch.usesStackArguments()
    ) {
      return undefined;
    }

    const argumentIndex = (name: string): number =>
      functionParameterIndexForRegister(params, name, arch, argRegs);
    const clobbered = new Set<number>();

    for (const inst of this.ctx.currentInsts) {
      if (instructionHasStateBarrier(inst)) return undefined;
      if (inst.isCall()) return undefined;
      for (const effect of instructionExprs(inst)) {
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        if (dst instanceof MemoryExpression) {
          const dstRef = dst.memref;
          if (
            !hasFixedBaseOffset(dstRef) || dstRef.base.name !== mr.base.name ||
            dstRef.offset !== mr.offset ||
            !(effect.src instanceof RegisterExpression)
          ) {
            continue;
          }
          const index = argumentIndex(effect.src.register.name);
          if (index >= 0 && !clobbered.has(index)) return params[index];
          continue;
        }
        if (dst instanceof RegisterExpression) {
          const index = argumentIndex(dst.register.name);
          if (index >= 0) clobbered.add(index);
        }
      }
    }
    return undefined;
  }

  /**
   * Map an assignment lvalue. Register destinations retain their ABI spelling
   * so later call-setup/return-register filters can still recognize them;
   * registers used inside memory destinations remain ordinary source reads.
   */
  /** Lowering context for opaque Dalvik values (strings, payload tables). */
  dalvikAstContext(range: AddrRange): DalvikAstContext {
    const r2 = this.ctx.r2;
    return {
      range,
      mapOperand: (operand) => this.mapExpr(operand),
      // The DEX address points at a length prefix. A failed DEX decode
      // cannot be retried as a NUL-terminated string at that address.
      stringAt: (ptr) =>
        r2?.getDexStringAt
          ? r2.getDexStringAt(ptr)
          : r2?.getStringAt?.(ptr)?.string,
      readBytes: (addr, length) => r2?.readBytes?.(addr, length),
      arrayTypeOf: (register) => this.dalvikArrayTypeOf(register),
    };
  }

  /**
   * Descriptor of the array most recently allocated into `register` before
   * the current instruction (`new-array v0, v1, [I` for a later
   * `fill-array-data v0`).
   */
  private dalvikArrayTypeOf(register: string): string | undefined {
    const src = this.definition(register)?.src;
    return src instanceof OpaqueValueExpression && src.tag === "new-array"
      ? src.descriptor
      : undefined;
  }

  mapAssignmentTarget(expr: IRExpression): ExprNode {
    if (expr instanceof RegisterExpression) {
      return new VarRefExpr(
        [0, 0] as AddrRange,
        expr.register.name,
        expr.register.typeInfo ?? this.registerWidthType(expr.register),
      );
    }
    return this.mapExpr(expr, true);
  }

  /** An address needs an exact member start. A load also needs its width. */
  private globalMember(
    global: GlobalVariableInfo,
    range: AddrRange,
    delta: number,
    bytes?: number,
    type = this.ctx.r2?.parseCType?.(global.type),
  ): ExprNode | undefined {
    if (delta < 0 || delta + (bytes ?? 1) > global.size) return;
    const shape = typeShape(global.type);
    if (!shape || !shape.arraySuffix && (shape.pointerDepth || shape.scalar)) {
      return;
    }
    const base = new VarRefExpr(range, global.name, type);
    if (shape.arraySuffix) {
      if (!type?.isArray || type.size !== global.size * 8) return;
      return arrayMember(
        base,
        global.type,
        global.size,
        delta,
        bytes,
        this.structLayouts(),
      );
    }
    const member = structAccess(
      base,
      shape.catalogBase,
      delta,
      this.structLayouts(),
      false,
      bytes,
    );
    if (
      member && !bytes && delta + (member.typeInfo?.size ?? 0) / 8 > global.size
    ) return;
    return member;
  }

  private globalMemory(
    mr: IRMemoryRef,
    addr: number,
    range: AddrRange,
  ): ExprNode | undefined {
    const global = this.ctx.r2?.getGlobalContaining?.(addr) ??
      this.ctx.r2?.getGlobalAt?.(addr);
    // MemExpr.symbol is printed verbatim as an lvalue.
    if (!global || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(global.name)) return;
    const bits = mr.sizeUnit === "bytes" ? (mr.size ?? 0) * 8 : mr.size;
    const type = this.ctx.r2?.parseCType?.(global.type);
    const delta = addr - global.addr;
    if (bits && bits % 8 === 0) {
      const field = this.globalMember(global, range, delta, bits / 8, type);
      if (field) return field;
    }
    if (delta !== 0) {
      const element = this.memoryValueType(mr);
      if (
        !element || !bits || bits % 8 || delta < 0 ||
        delta + bits / 8 > global.size
      ) return;
      const base = new UnaryExpr(
        range,
        UnaryOperator.AddressOf,
        new VarRefExpr(range, global.name, type),
      );
      const address = interiorAddress(base, delta, element, mr.address.bits);
      address.address = { ...mr.address, absolute: addr };
      return new MemExpr(range, address, element);
    }
    const shape = typeShape(global.type);
    const union = shape && !shape.scalar && !shape.pointerDepth &&
      this.structLayouts().get(shape.catalogBase)?.[0]?.union;
    if (union || bits !== global.size * 8) {
      const address = new UnaryExpr(
        range,
        UnaryOperator.AddressOf,
        new VarRefExpr(range, global.name, type),
      );
      address.address = { ...mr.address, absolute: addr };
      return new MemExpr(range, address, this.memoryValueType(mr));
    }
    const memory = new MemExpr(
      range,
      new ConstExpr(range, addr),
      type?.size === bits ? type : this.memoryValueType(mr),
    );
    memory.symbol = global.name;
    return memory;
  }

  /** Preserve the accessed width so dereference use can constrain pointers. */
  private memoryValueType(memref: IRMemoryRef): TypeInfo | undefined {
    if (memref.typeInfo) return memref.typeInfo;
    if (typeof memref.size !== "number" || memref.size <= 0) return undefined;
    const bits = memref.sizeUnit === "bytes" ? memref.size * 8 : memref.size;
    return TypeInfo.integer(bits, false);
  }

  // Resolve a string literal by its symbol name using r2 string table and names
  private resolveStringByName(sym: string): string | undefined {
    if (!this.ctx.r2) return undefined;
    if (this.ctx.r2.getStringByName) return this.ctx.r2.getStringByName(sym);
    if (!this.strNameCache) {
      this.strNameCache = new Map<string, string>();
      try {
        const arr = this.ctx.r2.getStrings?.() || [];
        for (const it of arr) {
          try {
            const nm = this.ctx.r2.getNameAt?.(it.vaddr);
            if (nm) this.strNameCache.set(nm, it.string);
            this.strNameCache.set(this.stringSymbolFor(it.string), it.string);
          } catch (e) {
            this.log.debug("suppressed: " + e);
          }
        }
      } catch (e) {
        this.log.debug("suppressed: " + e);
      }
    }
    return this.strNameCache.get(sym);
  }

  /** Map either representation of an IR register through the same symbols. */
  private mapRegister(
    reg: IRRegister,
    range: AddrRange,
  ): ExprNode {
    const at = this.ctx.currentInstruction?.addr;
    const known = at === undefined
      ? undefined
      : this.ctx.sourceRegisters?.get(at)?.get(
        this.archModel().canonicalRegister(reg.name) ?? reg.name,
      );
    if (known) return known;
    if (this.archModel().isZeroRegister(reg.name)) {
      return new ConstExpr(
        range,
        0,
        reg.typeInfo ?? this.registerWidthType(reg),
      );
    }
    // A read frozen before any definition of the register is the value the
    // function was entered with: name the parameter living there.
    if (reg.entry) {
      // A site may disambiguate aliased parameters only on a proven entry read.
      const reads = this.ctx.currentInstruction?.variableAccess?.reads;
      if (reads?.length) {
        const candidates = this.ctx.currentFunctionParams?.filter((p) =>
          reads.includes(p.name) && typeof p.storage === "string" &&
          this.archModel().sameRegister(p.storage, reg.name)
        );
        if (candidates?.length === 1) {
          return new VarRefExpr(range, candidates[0].name, candidates[0].type);
        }
      }
      const parameter = functionParameterForRegister(
        this.ctx.currentFunctionParams,
        reg.name,
        this.archModel(),
        this.ctx.getArgRegisters(),
      );
      if (parameter) {
        return new VarRefExpr(
          range,
          parameter.name,
          parameter.type ?? reg.typeInfo ?? this.registerWidthType(reg),
        );
      }
    }
    // r2 uses pseudo-register operands such as `str.message` for immediate
    // string addresses. They can reach us either as a raw operand or wrapped
    // in RegisterExpression, so resolve both forms consistently.
    try {
      if (/^str\./.test(reg.name)) {
        const string = this.resolveStringByName(reg.name);
        if (string !== undefined) return new ConstExpr(range, string);
      }
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
    return new VarRefExpr(
      range,
      reg.name,
      reg.typeInfo ?? this.registerWidthType(reg),
    );
  }

  /**
   * `*(self + off)` on a class method whose class layout is known renders
   * as `self.field`. The base keeps its register name here (renamed to
   * `self` by renameInputRegisters later); only offsets that hit a field
   * exactly and non-indexed refs qualify.
   */
  /** Backing field name (`_isAuthenticated`) if `mr` is a `self._field` ref. */
  selfFieldMemberFor(mr: IRMemoryRef): string | undefined {
    return this.selfFieldAccess(mr, [0, 0])?.member;
  }

  private structLayoutCache: StructLayouts | null = null;

  // A saved register may still hold &local after the call that received it.
  // Require the very same reaching frame definition and an exact-width
  // access, so an adjusted stack or a subfield cannot name the whole slot.
  private indirectStackLocal(expr: MemoryExpression): VarRefExpr | undefined {
    const { addressSnapshots, currentInstruction: inst, localVarFacts } =
      this.ctx;
    const mr = expr.memref;
    if (
      !addressSnapshots || !localVarFacts?.length ||
      this.ctx.preserveStackMemory ||
      !inst || !hasFixedBaseOffset(mr) || mr.hardwareRegister ||
      !expr.integer?.bits || !(inst.expr instanceof AssignExpression) ||
      (inst.expr.src !== expr && inst.expr.dst !== expr) ||
      instructionExprs(inst).length !== 1
    ) return;
    const arch = this.archModel();
    if (
      mr.base.size !== arch.stackSlotSize() * 8 ||
      arch.isStackBase(mr.base.name)
    ) return;
    const regs = snapshotBefore(addressSnapshots, inst)?.regs;
    if (!regs) return;
    const key = arch.canonicalRegister(mr.base.name) ?? mr.base.name;
    const address = constantAdjustment(regs.get(key));
    if (address?.offset === undefined) return;
    for (const { storage, type, kind, confidence, name } of localVarFacts) {
      if (
        kind !== "local" || confidence !== "high" || storage.kind !== "stack" ||
        storage.offset !== address.offset + mr.offset ||
        type?.size !== expr.integer.bits ||
        !type.name || /\[|\bvolatile\b/.test(type.name) ||
        !arch.isStackBase(storage.base)
      ) continue;
      const frame = regs.get(
        arch.canonicalRegister(storage.base) ?? storage.base,
      );
      if (frame === address.base) {
        return new VarRefExpr([0, 0], name, type);
      }
    }
  }

  /** Map the exact address of a known object before expanding the frame
   * into stack adjustments. An array already decays to its first element. */
  stackObjectAddress(
    expr: IRExpression,
    pointerArgument: boolean | "mapped" = false,
  ): ExprNode | undefined {
    const facts = this.ctx.localVarFacts;
    if (!facts?.length || this.ctx.preserveStackMemory) return;
    if (this.ctx.localVarMap.movingStack) {
      const slot = this.ctx.localVarMap.stackAddresses.get(expr);
      if (slot) {
        return new UnaryExpr(
          [0, 0],
          UnaryOperator.AddressOf,
          new VarRefExpr([0, 0], slot),
        );
      }
      return;
    }
    // A native-width mask around SP + displacement is the machine's
    // address-width conversion. A smaller mask can change the address.
    if (
      expr instanceof BinaryOpExpression && expr.op === BinaryOperator.And &&
      !expr.floating
    ) {
      const [mask, address] = expr.left instanceof ConstantExpression
        ? [expr.left, expr.right]
        : [expr.right, expr.left];
      const bits = this.archModel().stackSlotSize() * 8;
      if (
        !(mask instanceof ConstantExpression) ||
        typeof mask.constant.value === "string" ||
        ![16, 32, 64].includes(bits) ||
        exactInteger(mask.constant.value) !== (1n << BigInt(bits)) - 1n ||
        !(address instanceof BinaryOpExpression)
      ) return;
      expr = address;
    }
    const adjustment = constantAdjustment(expr);
    const offset = adjustment?.offset ?? 0;
    if (adjustment?.offset !== undefined) expr = adjustment.base;
    if (!(expr instanceof RegisterExpression)) return;
    const base = expr.register.name;
    const arch = this.archModel();
    if (!arch.isStackBase(base)) return;
    for (const { storage, name, type, kind, confidence } of facts) {
      if (
        storage.kind !== "stack" || !arch.sameRegister(storage.base, base) ||
        storage.offset !== offset || !type?.name
      ) continue;
      if (
        pointerArgument === "mapped" &&
        (kind !== "local" || confidence !== "high" ||
          this.ctx.localVarMap.getSlot(storage) !== name)
      ) continue;
      const local = new VarRefExpr([0, 0], name, type);
      if (/\[\d+\]$/.test(type.name)) return local;
      if (
        (pointerArgument && kind === "local" && confidence === "high") ||
        this.localRecord(type, storage.base)
      ) {
        return new UnaryExpr([0, 0], UnaryOperator.AddressOf, local);
      }
    }
  }

  private stackCheck?: boolean;

  // SP-relative afvj offsets use the maximum frame depth. Outgoing
  // pushes after the prologue put ordinary accesses on a different axis.
  private stableStackOffsets(): boolean {
    const insts = this.ctx.currentInsts;
    if (this.stackCheck !== undefined) return this.stackCheck;
    const arch = this.archModel();
    let body = false;
    const stable = !insts.some((inst) => {
      if (inst.isCall() || inst.isJump() || inst.isReturn()) {
        body = true;
        return false;
      }
      return body && instructionExprs(inst).some((e) => {
        if (
          !(e instanceof AssignExpression &&
            e.dst instanceof RegisterExpression &&
            arch.isStackPointer(e.dst.register.name))
        ) return false;
        const change = constantAdjustment(e.src);
        return !(change?.base instanceof RegisterExpression) ||
          !arch.isStackPointer(change.base.register.name) ||
          change.offset === undefined || change.offset < 0;
      });
    });
    this.stackCheck = stable;
    return stable;
  }

  // afvj may use either a typedef or the tagged C spelling. Only a
  // by-value record occupies its member offsets in the current frame.
  private localRecord(
    type: TypeInfo | undefined,
    base: string,
  ): string | undefined {
    if (!type || type.isPointer || type.isArray) return;
    const shape = typeShape(type);
    if (!shape || shape.pointerDepth || shape.arraySuffix) return;
    if (!this.structLayouts().has(shape.catalogBase)) return;
    if (this.archModel().isStackPointer(base) && !this.stableStackOffsets()) {
      return;
    }
    return shape.catalogBase;
  }

  private structLayouts(): StructLayouts {
    if (!this.structLayoutCache) {
      this.structLayoutCache = this.ctx.r2?.getStructLayouts?.() ??
        structLayoutsFrom(
          this.ctx.r2?.getStructsJson?.(),
        );
    }
    return this.structLayoutCache;
  }

  /**
   * An access inside an array-typed local (`int a[8]` at rbp-0x30):
   * `[rbp + rax*4 - 0x30]` is `a[rax]` and `[rbp - 0x24]` is `a[3]`.
   */
  private arrayLocalAccess(
    mr: IRMemoryRef,
    range: AddrRange,
  ): ExprNode | undefined {
    const facts = this.ctx.localVarFacts;
    if (!facts?.length || !mr.base || mr.base.name === undefined) {
      return undefined;
    }
    const offset = typeof mr.offset === "number" ? mr.offset : 0;
    const baseName = mr.base.name;
    for (const fact of facts) {
      const array = fact.type?.name.match(
        /^([A-Za-z_][\w *]*?)\s*\[(\d+)\]$/,
      );
      const storage = fact.storage;
      if (!array || storage.kind !== "stack") continue;
      if (!this.archModel().sameRegister(storage.base, baseName)) {
        continue;
      }
      const elementBytes = scalarBytes(
        array[1],
        this.ctx.r2?.getBaseTypeSizes?.(),
      );
      const count = Number(array[2]);
      const start = storage.offset;
      if (
        !elementBytes || offset < start ||
        offset >= start + elementBytes * count
      ) {
        continue;
      }
      const local = new VarRefExpr(range, fact.name, fact.type);
      const readBytes = mr.sizeUnit === "bytes" ? mr.size : (mr.size ?? 0) / 8;
      if (readBytes !== elementBytes) {
        if (mr.index) continue;
        return new MemExpr(
          range,
          new BinaryExpr(
            range,
            BinaryOperator.Add,
            new CastExpr(
              range,
              new TypeInfo(
                "uint8_t *",
                this.archModel().registerBitWidth(baseName),
                true,
              ),
              local,
            ),
            new ConstExpr(range, offset - start),
          ),
          this.memoryValueType(mr),
        );
      }
      if (mr.index) {
        if (offset !== start || Number(mr.scale) !== elementBytes) continue;
        return new ArrayAccessExpr(range, local, this.mapOperand(mr.index));
      }
      if ((offset - start) % elementBytes !== 0) continue;
      return new ArrayAccessExpr(
        range,
        local,
        new ConstExpr(range, (offset - start) / elementBytes),
      );
    }
    return undefined;
  }

  /**
   * A by-value struct local (`Point p`) spilled to the stack is read field by
   * field: `*(sp + 12)` (a 4-byte read inside an 8-byte Point at sp+8) is
   * `p.y`. r2 types the slot but leaves the sub-field reads as raw offsets.
   * Resolve them to `local.field`. Whole-struct accesses keep the plain local.
   */
  private structLocalFieldAccess(
    mr: IRMemoryRef,
    range: AddrRange,
  ): ExprNode | undefined {
    const facts = this.ctx.localVarFacts;
    if (!facts?.length || mr.index || !mr.base || mr.base.name === undefined) {
      return undefined;
    }
    const offset = typeof mr.offset === "number" ? mr.offset : 0;
    const readBytes = typeof mr.size === "number" && mr.size > 0
      ? (mr.sizeUnit === "bytes" ? mr.size : Math.ceil(mr.size / 8))
      : 0;
    const layouts = this.structLayouts();
    const baseName = mr.base.name;
    for (const fact of facts) {
      const storage = fact.storage;
      if (storage.kind !== "stack") continue;
      const structName = this.localRecord(fact.type, storage.base);
      if (!structName) continue;
      if (!this.archModel().sameRegister(storage.base, baseName)) {
        continue;
      }
      const total = structSize(structName, layouts);
      const start = storage.offset;
      if (total === undefined || offset < start || offset >= start + total) {
        continue;
      }
      // A read of the entire struct keeps the plain local (e.g. copying it).
      if (
        offset === start && readBytes >= total &&
        !layouts.get(structName)?.[0]?.union
      ) return undefined;
      return structAccess(
        new VarRefExpr(range, fact.name, fact.type),
        structName,
        offset - start,
        layouts,
        false,
        readBytes,
      );
    }
    return undefined;
  }

  private selfFieldAccess(
    mr: IRMemoryRef,
    range: AddrRange,
  ): MemberAccessExpr | undefined {
    const layout = this.ctx.receiverLayout;
    if (!layout || !hasFixedBaseOffset(mr) || mr.hardwareRegister) return;
    const field = layout.fields.get(mr.offset);
    const at = mr.base.readAt ?? this.ctx.currentInstruction?.addr;
    const captured = at !== undefined &&
      layout.aliases?.get(at)?.has(mr.base.name);
    if (!field || !(captured || this.isSelfBase(mr.base, layout.register))) {
      return;
    }
    return new MemberAccessExpr(
      range,
      new VarRefExpr(range, "self"),
      field,
    );
  }

  /** A saved receiver must be copied while the source still holds its entry value. */
  private isSelfBase(base: IRRegister, name: string): boolean {
    const arch = this.archModel();
    const incoming = (reg: IRRegister, at?: number) => {
      const point = reg.readAt ?? at;
      return arch.sameRegister(reg.name, name) &&
        reg.size === arch.pointerSizeForRegister(name) * 8 &&
        (reg.entry ||
          (point !== undefined &&
            this.ctx.receiverInputs?.get(point)?.has(name) === true));
    };
    if (incoming(base, this.ctx.currentInstruction?.addr)) return true;
    const def = this.baseDefinition(base);
    return !!def && def.src instanceof RegisterExpression &&
      def.src.register.size === base.size &&
      incoming(def.src.register, this.ctx.currentInsts[def.idx].addr);
  }

  private absoluteAddressForMemoryRef(mr: IRMemoryRef): number | undefined {
    if (mr.index) return undefined;
    // x86 rip-relative operands arrive already resolved to an absolute
    // address with no base register.
    if (!mr.base) {
      return Number.isSafeInteger(mr.offset) && mr.offset > 0
        ? mr.offset
        : undefined;
    }
    let src = this.baseDefinition(mr.base)?.src;
    const at = mr.base.readAt ?? this.ctx.currentInstruction?.addr;
    if (
      !src && !mr.base.entry && at !== undefined && this.ctx.addressSnapshots &&
      mr.addressMask === undefined
    ) {
      const key = this.archModel().canonicalRegister(mr.base.name) ??
        mr.base.name;
      const state = mr.base.readAt === undefined && this.ctx.currentInstruction
        ? snapshotBefore(this.ctx.addressSnapshots, this.ctx.currentInstruction)
        : this.ctx.addressSnapshots.get(at);
      const reaching = state?.regs.get(key);
      if (
        reaching instanceof ConstantExpression &&
        reaching.constant.size === mr.base.size
      ) src = reaching;
    }
    if (!(src instanceof ConstantExpression)) return;
    const value = src.constant.value;
    if (typeof value !== "number" && typeof value !== "bigint") return;
    const base = Number(value);
    const absolute = base + mr.offset;
    if (
      !Number.isSafeInteger(base) || base < 0 ||
      !Number.isSafeInteger(mr.offset) ||
      !Number.isSafeInteger(absolute) || absolute < 0
    ) return;
    return absolute;
  }

  private writes?: ReturnType<typeof registerWriteIndex>;

  private baseDefinition(base: IRRegister) {
    if (!base.entry) return this.definition(base.name, base.readAt);
  }

  private definition(name: string, readAt?: number) {
    const at = readAt ?? this.ctx.currentInstruction;
    if (at === undefined) return;
    const writes = this.writes ??= registerWriteIndex(
      this.ctx.currentInsts,
      this.archModel(),
      { preserved: true, blocks: this.ctx.instructionBlocks },
    );
    const before = writes.position(at);
    if (before >= 0) return writes.definition(name, before);
  }

  /**
   * A name safe to emit as `&name`: a plain dotted identifier (global.common0,
   * reloc.fixup.bs, sym.foo). Rejects `flag + delta` forms and anything with an
   * offset or whitespace, whose address-of would be malformed or misleading.
   */
  private isCleanSymbolName(name: string): boolean {
    // C++ symbols keep their qualified form (vtable.geometry::Rectangle.0);
    // each language renderer normalizes identifiers on output.
    return /^[A-Za-z_][A-Za-z0-9_.:]*$/.test(name) && !/:{3,}/.test(name) &&
      !this.archModel().isRegister(name);
  }

  private nameForAddress(
    addr: number,
  ): { name: string; offset: number } | undefined {
    const fd = this.formattedFlagAt(addr);
    if (fd && !fd.offset && !fd.name.startsWith("global.")) return fd;
    // A relocation or exact symbol is stronger evidence than a covering flag.
    const name = this.ctx.r2?.getRelocNameAt?.(addr) ||
      this.ctx.r2?.getNameAt?.(addr);
    return name && name !== fd?.name &&
        !/^(?:section|segment|global)\./.test(name)
      ? { name, offset: 0 }
      : fd;
  }

  private formattedFlagAt(
    addr: number,
  ): { name: string; offset: number } | undefined {
    if (!Number.isSafeInteger(addr) || addr <= 0) return undefined;
    try {
      const flag = this.ctx.r2?.getFlagAt?.(addr);
      if (typeof flag?.name !== "string" || flag.name.length === 0) {
        return undefined;
      }
      const delta = typeof flag.addr === "number" ? addr - flag.addr : 0;
      // A mask such as 0xffffffff is not an object in the last segment.
      if (delta > 0 && flag.size !== undefined && delta >= flag.size) {
        return undefined;
      }
      const synthetic = this.syntheticGlobalName(flag.name, delta);
      if (synthetic) return { name: synthetic, offset: 0 };
      if (
        delta !== 0 &&
        !(delta > 0 && typeof flag.size === "number" && delta < flag.size)
      ) {
        return undefined;
      }
      return { name: flag.name, offset: delta };
    } catch (e) {
      return undefined;
    }
  }

  /**
   * A generic section/segment flag (`section.9.__DATA.__common`,
   * `segment.__DATA`) marks an anonymous global that r2 could not name; the
   * raw `flag + delta` form is noisy. Synthesize a stable per-offset name from
   * the section basename so `*(section.9.__DATA.__common + 60)` reads as
   * `*(global.common60)`. Real symbols (anything else) are left untouched.
   */
  private syntheticGlobalName(
    flagName: string,
    delta: number,
  ): string | undefined {
    const section = flagName.match(
      /^section\.\d+\.[^.]+\.(_*)([A-Za-z0-9_]+)$/,
    );
    if (section) return `global.${section[2]}${delta}`;
    // ELF section flags keep the leading dot of the section name. Raw
    // names such as section..data are not C member expressions.
    const elf = flagName.match(
      /^section\.\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)$/,
    );
    if (elf && delta >= 0) {
      return `global.${elf[1].replace(/\./g, "_")}_${delta}`;
    }
    const segment = flagName.match(/^segment\.(_*)([A-Za-z0-9_]+)$/);
    if (segment) return `global.${segment[2]}${delta}`;
    return undefined;
  }

  /** Width-based display type for a raw register (profile fact, not a guess). */
  private registerWidthType(reg: IRRegister): TypeInfo | undefined {
    const bits = typeof reg.size === "number" && reg.size > 0
      ? reg.size
      : this.archModel().registerBitWidth(reg.name);
    return bits > 0 ? TypeInfo.integer(bits) : undefined;
  }

  private stringSymbolFor(value: string): string {
    const escaped = value
      .replace(/\n/g, "_n")
      .replace(/\r/g, "_r")
      .replace(/\t/g, "_t");
    return "str." + escaped.replace(/[^A-Za-z0-9]/g, "_");
  }
}
