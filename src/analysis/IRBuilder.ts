import { liftHermesValues } from "../semantics/Hermes.ts";
import { recoverRegisterNegation } from "../semantics/RegisterNegation.ts";
import { armSystemEffect } from "../semantics/ArmSystem.ts";
import { armWordDivision } from "../semantics/ArmDivision.ts";
import { recoverArmZeroFlag } from "../semantics/ArmZeroFlag.ts";
import {
  recoverDartCall,
  recoverDartStackGuard,
} from "../semantics/DartRuntime.ts";
import {
  recoverScalarFloat,
  scalarFloatLoad,
} from "../semantics/ScalarFloat.ts";
import { recoverFloatReturn } from "../semantics/FloatReturn.ts";
import { sysvScrub } from "../semantics/X86RegisterScrub.ts";
import { discardedResult } from "../semantics/DiscardedResult.ts";
import { expandZeroExtendingMove } from "../semantics/X86RegisterMove.ts";
import { recoverVoidReturn } from "../semantics/VoidReturn.ts";
import {
  arm64ScalarFloatEsil,
  arm64ScalarWidth,
} from "../semantics/Arm64FloatEsil.ts";
import { recoverArmStackAlias } from "../semantics/ArmStackAlias.ts";
import { recoverArm64ObjectiveC } from "../semantics/Arm64ObjectiveC.ts";
import { markWrapperTail } from "../passes/WrapperTail.ts";
import { markArm64TailBranch } from "../semantics/Arm64Frame.ts";
import { markPrivateFrame } from "../passes/PrivateFrame.ts";
import { discardProductScratch } from "../passes/ProductScratch.ts";
import { liftBitScans } from "../semantics/BitScans.ts";
import { recoverArm64Remainders } from "../semantics/Arm64Remainder.ts";
import { recoverX86Remainders } from "../semantics/X86Remainder.ts";
import { recoverX86Divisions } from "../semantics/X86Division.ts";
import { identifyGoBuiltin } from "../semantics/GoBuiltins.ts";
import { goScalarType } from "../semantics/GoTypes.ts";
import { liftSimtEffects, simtBranchCondition } from "../semantics/Simt.ts";
import { opaquePacket } from "./InstructionPacket.ts";
import {
  inputRegisterPrefix,
  registerInputFacts,
  registerInputs,
} from "./RegisterInputs.ts";
import { goReturnsVoid, recoverGoControlFlow } from "../semantics/Go.ts";
import { goRegisterLayout, goSlots, goTypeInfo } from "../semantics/GoABI.ts";
import {
  isRestoringFirmwareReturn,
  isV850,
  liftFirmwareInstruction,
  normalizeFirmwareJumpTarget,
} from "../semantics/Firmware.ts";
import {
  recoverRegisterReturns,
  returnTargetRegister,
} from "./RegisterReturns.ts";
import { liftBpfBranch } from "../semantics/Bpf.ts";
import { liftM68k } from "../semantics/M68k.ts";
import {
  isXtensa,
  liftXtensaInstruction,
  recoverXtensaStackObjects,
} from "../semantics/Xtensa.ts";
import {
  isStm8,
  liftStm8Instruction,
  liftStm8Multiply,
} from "../semantics/Stm8.ts";
import { readLiteralWord } from "../r2/InstructionBytes.ts";
import {
  branchRegister,
  flagComparison,
  isBreakpointMnemonic,
  literalPoolAddress,
  mipsRiscV32Esil,
} from "../arch/Instructions.ts";
import { isInlineSyscall } from "../arch/Syscalls.ts";
import { XtensaHardwareLoops } from "../semantics/XtensaLoops.ts";
// src/analysis/IRBuilder.ts
// -----------------------------------------------------------------------------
// Builds the IR (basic blocks, instructions, expressions) for each function
// by querying radare2 via r2pipe: disassembly, ESIL semantics, CFG, variables,
// and comments. Produces IRFunction instances ready for structuring and analysis.
// -----------------------------------------------------------------------------

import type {
  AnalysisHint,
  AnalyzedSignature,
  FunctionCFG,
  FunctionInfo,
  InstructionInfo,
  Radare2Interface,
  VariableReference,
} from "../r2/RadareInterface.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { bindFunctionArchitecture } from "./FunctionArchitecture.ts";
import { isDynamicConvention } from "../r2/ConventionDatabase.ts";
import { verifyRelativeTables } from "../passes/RelativeTable.ts";
import { SwitchRecoveryPass } from "../passes/SwitchRecoveryPass.ts";
import { CFGNormalizer } from "./CFGNormalizer.ts";
import { DisassemblyParser } from "./DisassemblyParser.ts";
import { EsilParser } from "../r2/esil.ts";
import {
  amdControl,
  amdStatus,
  simplifyAmdBorrow,
} from "../semantics/AmdUcode.ts";
import { DelayedControlFlow } from "./DelayedControlFlow.ts";
import { mipsDelayAdapter } from "../semantics/MipsDelaySlots.ts";
import {
  isSparc32,
  liftSparcInstruction,
  sparcDelayAdapter,
} from "../semantics/SparcDelaySlots.ts";
import {
  annotateMemory,
  assumptionNote,
  type EntryAssumption,
  entryViews,
  type ExternalFacts,
} from "./ExternalFacts.ts";
import { visitEntryReads } from "./EntryRegisters.ts";
import { buildLocalVarFacts } from "./FunctionFacts.ts";
import {
  namedTypeSizesFrom,
  structLayoutsFrom,
} from "../types/StructLayout.ts";
import { signatureType, typeInfoFromCType } from "../types/CTypeParser.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  instructionHasStateBarrier,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  memoryBitWidth,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  SystemEffectExpression,
  TypeInfo,
  UnaryOpExpression,
  UnknownEffectExpression,
  UnknownValueExpression,
  walkIR,
} from "../ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import {
  exactInteger,
  foldIntegerBinary,
  foldIntegerUnary,
} from "../ir/ConstantFolding.ts";
import { cancelledRegisterBits } from "../ir/ValueEquality.ts";
import { swiftNameFromMangled } from "../semantics/SwiftMangling.ts";
import { swiftSymbolInfo } from "../semantics/SwiftDemangler.ts";
import { classMethodsAt, hasSwiftSlot } from "../semantics/CPlusPlusTypes.ts";
import {
  recoverSwiftEqualityThunk,
  swiftCallErrorResult,
} from "../semantics/SwiftABI.ts";
import { completeSwiftArgs } from "../semantics/SwiftSignature.ts";
import { rustScalarType } from "../semantics/RustTypes.ts";
import { jniTypeInfo } from "../semantics/JNI.ts";
import {
  type DalvikOp,
  inferDalvikConstantType,
  liftDalvikOp,
  parseDalvikOp,
} from "../semantics/Dalvik.ts";
import { parseJavaMethodDescriptor } from "../semantics/JavaTypes.ts";
import { Logger } from "../utils/Logger.ts";
import { isVariadicParameter } from "./FunctionAttributes.ts";
import { recoverGnuErrorExits } from "../semantics/GnuError.ts";
import { pruneNonReturningCalls } from "./FunctionSummary.ts";

export class IRBuilder {
  private log = new Logger("IRBuilder");
  private arch = ArchModel.fromRegisterProfile();
  private esil = new EsilParser();
  private namedTypeSizes?: ReadonlyMap<string, number>;

  /** True for DEX input: Dalvik facts override ESIL where ESIL misleads. */
  private isDalvik = false;
  private isStm8 = false;
  private isMipsOrRiscV32 = false;
  private isAmdUcode = false;
  private facts: ExternalFacts = { entries: [], errors: [] };

  constructor(
    private r2: Radare2Interface,
    private sourceLanguage = "",
  ) {}

  /** Load the shared register profile once per selection. */
  private init(): ArchModel {
    this.isDalvik = this.r2.getBinLang?.() === "dalvik";
    const rpj = this.r2.getRegisterProfile();
    if (!rpj) {
      this.log.warn(
        "no register profile (drpj); falling back to name-based register facts",
      );
    }
    const target = this.r2.getArchitecture?.();
    const profile = (this.r2.createArchModel?.(rpj) ??
      ArchModel.fromRegisterProfile(rpj)).forTarget(target);
    this.facts = this.r2.getExternalFacts?.() ?? {
      entries: [...this.r2.getFixedRegisterValues?.() ?? []].map((
        [register, value],
      ) => ({ register, value, source: "host" })),
      errors: [],
    };
    this.isMipsOrRiscV32 = (target === "riscv" || target === "mips") &&
      profile.registerBitWidth("a0") === 32;
    this.isStm8 = isStm8(profile);
    const sizes = profile.getRegisterSizes();
    this.isAmdUcode = sizes.has("rom") && sizes.has("done") &&
      target === "amducode";
    this.esil = new EsilParser(
      sizes,
      profile.programCounterName(),
      profile.arm,
      this.isAmdUcode ? amdStatus(profile, sizes) : undefined,
      () => this.r2.getByteOrder?.(),
    );
    this.seedNamedTypeSizes();
    this.log.info(
      "Loaded register profile with",
      sizes.size,
      "registers",
    );
    return profile;
  }

  /**
   * Seed the C type parser with named-type sizes from the r2 type DB so
   * unknown names resolve through r2 (`tj`/`tsj`/`tej`) instead of being
   * guessed as 32-bit scalars.
   */
  private seedNamedTypeSizes(): void {
    try {
      this.namedTypeSizes = this.r2.getNamedTypeSizes?.() ?? namedTypeSizesFrom(
        this.r2.getBaseTypeSizes?.(),
        this.r2.getStructLayouts?.() ??
          structLayoutsFrom(this.r2.getStructsJson()),
        this.r2.getEnumsJson(),
      );
    } catch (e) {
      this.log.warn(`failed to seed type DB sizes: ${e}`);
      this.namedTypeSizes = undefined;
    }
  }

  private typeSizes(): ReadonlyMap<string, number> | undefined {
    return this.r2.getNamedTypeSizes?.() ?? this.namedTypeSizes;
  }

  private functionLookup(): (address: number) => FunctionInfo | undefined {
    if (this.r2.getFunctionAt) {
      return (address) => this.r2.getFunctionAt!(address);
    }
    const functions = this.r2.getFunctions();
    return (address) =>
      functions.find((f) => f.addr === address) ??
        functions.find((f) =>
          address >= f.addr && address < f.addr + (f.size || 0)
        );
  }

  /** Resolve targets before lifting; legacy adapters may only expose enumeration. */
  private selectFunctions(addresses?: readonly number[]): FunctionInfo[] {
    if (addresses === undefined) return this.r2.getFunctions();
    const lookup = this.functionLookup();
    const resolved = new Map<number, FunctionInfo | undefined>();
    return addresses.map((address) => {
      if (!resolved.has(address)) {
        resolved.set(address, lookup(address));
      }
      const fn = resolved.get(address);
      if (!fn) {
        throw Error(
          `No analyzed function contains 0x${
            address.toString(16)
          }; run af or aaa first`,
        );
      }
      return fn;
    });
  }

  /** Resolve a complete selection once, then lift its functions on demand. */
  *buildProgramIR(addresses?: readonly number[]): IterableIterator<IRFunction> {
    if (addresses?.length === 0) return;
    const selected = this.selectFunctions(addresses);
    const profile = this.init();
    const seen = new Set<number>();
    for (const f of selected) {
      if (seen.has(f.addr)) continue;
      seen.add(f.addr);
      this.log.info(
        `Building IR for function ${f.name} @ 0x${f.addr.toString(16)}`,
      );
      yield this.buildFunction(f, profile);
    }
  }

  /**
   * Build IR for the function that contains the given address (if any).
   * Useful for decompiling only the function at the current seek.
   */
  buildIRForFunctionAt(address: number): IRFunction | null {
    const f = this.functionLookup()(address);
    if (!f) return null;
    return this.buildFunction(f, this.init());
  }

  /**
   * Build IRFunction for one function: parse its CFG, instructions, ESIL,
   * attach expressions, variables, and comments.
   */
  private buildFunction(info: FunctionInfo, profile: ArchModel): IRFunction {
    const { name, addr } = info;
    const interrupt = info.attributes?.interrupt;
    // Signature decoding needs the target pointer width before ABI resolution.
    this.arch = profile;
    // Seed return type from the session's existing signature (afsj).
    // An unknown return is null; inference can refine the display default
    // without replacing an explicitly declared void return.
    const signature = this.r2.getFunctionSignature?.(addr) ?? null;
    // r2's Swift demangler mis-decodes word substitutions (`02isB0` is
    // `isNight`), front-truncates long symbols and leaks specialization
    // suffixes; the mangled name carries the real entity path, so prefer it
    // whenever it demangles.
    const methods = this.sourceLanguage === "swift"
      ? classMethodsAt(this.r2.getClassFacts?.() ?? [], addr)
      : [];
    const sharedMethod = methods.some(({ method }) => hasSwiftSlot(method)) &&
      (methods.length > 1 ||
        (this.r2.getMangledNames?.(addr)?.length ?? 0) > 1);
    const mangled = sharedMethod ? undefined : this.r2.getMangledName?.(addr);
    const swiftName = swiftNameFromMangled(mangled);
    const displayName = typeof signature?.reflowDisplayName === "string" &&
        signature.reflowDisplayName
      ? signature.reflowDisplayName
      : swiftName
      ? swiftName
      : name;
    const fn = new IRFunction(
      displayName,
      addr,
      this.returnTypeFromR2(signature) ??
        (profile.isBpf() ? TypeInfo.integer(64, false) : undefined),
    );
    if (sharedMethod) fn.sharedSwiftMethod = true;
    if (this.isAmdUcode) fn.observableRegisters = true;
    if (this.isAmdUcode && !signature?.reflowExactSignature) {
      fn.returnType = new TypeInfo("void", 0);
    }
    fn.javascriptVm = signature?.reflowJavaScriptVm;
    // State shared with the ROM is observable even when r2 inferred purity
    // by inspecting only the calls and memory writes inside this patch.
    if (info.attributes) {
      fn.attributes = fn.observableRegisters
        ? { ...info.attributes, pure: false }
        : info.attributes;
    }
    fn.summary = this.r2.getFunctionSummary?.(addr);
    fn.callsPreserveRegisters = this.isDalvik;
    fn.isAsync = signature?.reflowAsync === true;
    fn.isGenerator = signature?.reflowGenerator === true;

    // Argument/return registers of THIS function's calling convention
    // (afcrj), not the drpj default-convention aliases.
    const convention = this.r2.getCallConventionRegs?.(addr);
    if (
      this.sourceLanguage === "swift" && info.callconv === "swift" &&
      !signature?.reflowExactSignature &&
      !signature?.reflowNativeSourceSignature &&
      profile.registerBitWidth("x22") === 64 &&
      this.r2.getMangledNames?.(addr)?.length === 1
    ) {
      const swift = swiftSymbolInfo(mangled);
      if (swift?.isAsync && swift.kind === "function") {
        const [part] = swift.wrappers;
        if (!part) fn.isAsync = true;
        if (
          part === "AsyncAwaitResumePartialFunction" ||
          part === "AsyncSuspendResumePartialFunction"
        ) {
          fn.swiftResume = part === "AsyncAwaitResumePartialFunction"
            ? "await"
            : "suspend";
          if (swiftName && !signature?.reflowDisplayName) {
            fn.name = swiftName.replace(/\./g, "_") + "_" + addr.toString(16);
          }
        }
      }
    }
    // At a resume x20 can be a child error or a temporary. Never seed it
    // with an entry receiver or share the modified roles with the caller.
    const cc = fn.swiftResume && convention
      ? { ...convention, self: undefined, error: undefined }
      : convention;
    if (cc) fn.callingConvention = { name: info.callconv ?? "unknown", ...cc };
    fn.returnRegister = signature?.reflowReturnRegister ?? cc?.ret;
    this.arch = bindFunctionArchitecture(fn, profile);

    // 1) Fetch CFG
    const go = this.r2.getGoFunctionAt?.(addr);
    const goSource = go?.abi !== "abi0"
      ? this.r2.getGoSignature?.(addr)
      : undefined;
    if (
      goSource &&
      !goSource.name.includes("[go.shape.") &&
      signature?.reflowExactSignature !== true &&
      goRegisterLayout(goSource, this.arch.getArgumentRegisters().length)
    ) {
      fn.goSignature = goSource;
      const result = goSource.results.flatMap((t) => goSlots(t)!)[0];
      fn.returnType = result
        ? goTypeInfo(result.type)
        : new TypeInfo("void", 0);
    }
    const inputCfg = this.r2.getFunctionCFG(addr);
    const rawCfg = go
      ? recoverGoControlFlow(
        new CFGNormalizer(this.r2).normalize(inputCfg),
        addr,
        (a) => this.r2.getGoFunctionAt?.(a),
      )
      : inputCfg;
    if (
      this.sourceLanguage === "go" && fn.goSignature &&
      go?.name === fn.goSignature.name
    ) {
      fn.goBuiltin = identifyGoBuiltin(
        rawCfg,
        addr,
        fn.goSignature,
        (target) => this.r2.getGoFunctionAt?.(target),
      );
    }
    if (
      go && !fn.returnType &&
      goReturnsVoid(
        rawCfg,
        addr,
        this.arch,
        (a) => this.r2.getGoFunctionAt?.(a),
      )
    ) fn.returnType = new TypeInfo("void", 0);
    const first = rawCfg.blocks.find((block) => block.addr === addr)?.ops[0];
    const prefix = typeof first?.bytes === "string"
      ? first.bytes.match(/^(?:ff)+/i)?.[0].length
      : undefined;
    if (
      first?.addr === addr && prefix && prefix / 2 < (first.size ?? 0) &&
      this.r2.getIncomingDirectCallsAt
    ) {
      const target = addr + prefix / 2;
      const callers = this.r2.getIncomingDirectCallsAt(target);
      if (callers.length) {
        fn.diagnostics.push(
          `/* reflow: entry 0x${
            addr.toString(16)
          } overlaps a verified call target at 0x${
            target.toString(16)
          } (from 0x${
            callers[0].toString(16)
          }); check the function boundary */`,
        );
      }
    }
    fn.exceptionHandlers = (rawCfg.exceptionHandlers || []).map((handler) => ({
      index: handler.index,
      from: handler.from,
      to: handler.to,
      handler: handler.handler,
      filter: handler.filter,
      kind: handler.kind,
      typeFilter: handler.typeFilter,
      type: handler.type,
      catchAll: handler.catchAll,
    }));
    // Exception entries need disconnected bytecode materialization. Enable it
    // for Hermes, whose source-level semantics and renderer consume the
    // regions today; retain the metadata on every IRFunction for future
    // language-specific implementations without perturbing native CFGs.
    const materializeExceptions = fn.javascriptVm === "hermes" ||
      this.isDalvik ||
      /^(?:cpp|c\+\+|cxx)$/i.test(this.sourceLanguage);
    const analysisCfg = materializeExceptions
      ? rawCfg
      : { ...rawCfg, exceptionHandlers: [] };
    const switchCfg = new SwitchRecoveryPass(this.r2).recover(analysisCfg);
    const graph = new CFGNormalizer(this.r2).normalize(switchCfg);
    const normalizedCfg =
      this.sourceLanguage === "dart" && this.arch.arm.aarch64
        ? recoverDartStackGuard(
          graph,
          addr,
          (a) => this.r2.getDartFunction?.(a)?.name,
        )
        : graph;
    const xtensa = isXtensa(this.arch);
    const xtensaLoops = xtensa
      ? new XtensaHardwareLoops(normalizedCfg)
      : undefined;
    const cfg = xtensaLoops?.cfg ?? normalizedCfg;

    // Fill gaps before input analysis so it sees the same reads as the lifter.
    if (this.isMipsOrRiscV32) {
      for (const block of cfg.blocks) {
        for (const op of block.ops) {
          const esil = mipsRiscV32Esil(op, this.arch);
          if (esil) op.esil = esil;
        }
      }
    }

    // 2) Fetch comments
    const commentMap = this.r2.getFunctionCommentMap?.(addr) ??
      this.r2.getCommentMap?.() ?? new Map(
      this.r2.getComments().map(({ addr, comment }) => [addr, comment]),
    );

    // 3) Fetch function variables early so we can resolve operand memory refs
    const rawVars = this.r2.getFunctionVars(addr) || [];
    const accesses = rawVars.length
      ? this.r2.getVariableAccesses?.(addr)
      : undefined;
    const vars = xtensa
      ? recoverXtensaStackObjects(
        cfg.blocks.flatMap((block) => block.ops).sort((a, b) =>
          a.addr - b.addr
        ),
        rawVars,
      )
      : rawVars;
    fn.localVarFacts = buildLocalVarFacts(vars, this.typeSizes(), this.arch);
    const varRefMap = new Map<string, VariableReference>();
    for (const v of vars) {
      const t = typeInfoFromCType(v.type, this.typeSizes()) ??
        TypeInfo.integer(32);
      if (
        v.kind === "arg" && (!interrupt || signature?.reflowExactSignature ||
          typeof v.ref === "string" && this.arch.isRegister(v.ref))
      ) {
        // Include ref info for args so downstream passes can map arg memrefs (e.g., ebp+8 -> s)
        const arg: IRFunction["args"][number] = { name: v.name, type: t };
        if (v.ref) arg.ref = v.ref;
        fn.args.push(arg);
      } else if (
        v.kind === "reg" &&
        (!info.attributes?.interrupt || signature?.reflowExactSignature)
      ) {
        const arg: IRFunction["args"][number] = { name: v.name, type: t };
        if (v.ref) arg.ref = v.ref;
        fn.args.push(arg);
      } else {
        // include ref info (base/offset) if present so downstream passes can map locals to memrefs
        const local: IRFunction["locals"][number] = {
          name: v.name,
          type: t,
          addr,
        };
        if (v.ref) local.ref = v.ref;
        fn.locals.push(local);
      }
      // v.ref may contain base and offset (for sp-based locals)
      if (v.ref && v.name) varRefMap.set(v.name, v.ref);
    }
    if (go && go.abi !== "abi0" && signature?.reflowExactSignature !== true) {
      // afv's C stack-argument guesses include Go's caller-frame spills.
      // Keep their storage as locals; ABIInternal inputs are recovered below.
      for (const arg of fn.args) {
        if (arg.ref && typeof arg.ref !== "string") {
          fn.locals.push({ ...arg, addr });
        }
      }
      fn.args = [];
      const inputs = registerInputs(rawCfg, addr, this.arch, (op) => {
        if (op.jump === undefined) return [];
        const target = this.r2.getGoFunctionAt?.(op.jump);
        if (!target || target.abi === "abi0") return [];
        const signature = this.r2.getCallableSignature?.(target.name, op.jump);
        return Array.isArray(signature?.args)
          ? this.arch.getArgumentRegisters().slice(0, signature.args.length)
          : [];
      });
      const registers = this.arch.getArgumentRegisters();
      const args = fn.goSignature
        ? registers.slice(
          0,
          fn.goSignature.parameters.reduce(
            (n, p) => n + goSlots(p.type)!.length,
            0,
          ),
        )
        : inputRegisterPrefix(registers, inputs);
      fn.args = args.map((ref, i) => ({
        name: `arg${i + 1}`,
        type: TypeInfo.integer(this.arch.registerBitWidth(ref)),
        ref,
      }));
    }
    this.mergeSignatureArgTypes(
      fn,
      go && go.abi !== "abi0" && signature?.reflowExactSignature !== true
        ? null
        : signature,
    );
    const declaredArgs = fn.args.length;
    const inferInputs = !go && signature?.reflowExactSignature !== true &&
      !interrupt && !fn.attributes.variadic;
    // A packet may consume a later argument while overwriting an earlier
    // slot. Infer positions only for a missing register signature.
    const packetInputs = inferInputs && !fn.args.length &&
      !this.arch.usesStackArguments() &&
      cfg.blocks.some((block) => block.ops.some((op) => op.opex?.packet));
    if (packetInputs || (xtensa && signature?.reflowExactSignature !== true)) {
      const inputs = registerInputs(cfg, addr, this.arch);
      const registers = inputRegisterPrefix(
        this.arch.getArgumentRegisters(),
        inputs,
      );
      const registerArgs = registers.map((ref, index) => {
        const existing = fn.args.find((arg) => arg.ref === ref);
        return {
          name: existing && !/^arg\d+$/.test(existing.name)
            ? existing.name
            : `arg${index + 1}`,
          type: existing?.type ??
            TypeInfo.integer(this.arch.registerBitWidth(ref)),
          ref,
        };
      });
      fn.args = [
        ...registerArgs,
        ...fn.args.filter((arg) => typeof arg.ref === "object"),
      ];
    } else if (inferInputs) {
      const scrub = this.sourceLanguage === "c" && info.callconv === "amd64" &&
          fn.returnRegister === "rax" && !fn.attributes.naked &&
          !fn.observableRegisters && !fn.callsPreserveRegisters &&
          !signature?.reflowReturnRegister
        ? sysvScrub(cfg)
        : undefined;
      if (
        scrub?.clearsResult && !fn.returnType && !signature?.ret &&
        !signature?.returnType
      ) {
        fn.returnType = new TypeInfo("void", 0);
      }
      // aeafj lists the XOR operands as inputs. Only extend a guessed
      // signature when a read also reaches entry before the scrub.
      this.extendArgsFromEsilInputs(
        fn,
        addr,
        cfg,
        scrub && registerInputs(scrub.body, addr, this.arch),
        info.callconv,
      );
      // A host-generated register list may contain scratch registers read
      // through a different alias, or duplicate a later argument. Only
      // replace guesses in scalar leaves with a complete ABI input prefix.
      const registers = this.arch.getArgumentRegisters();
      if (
        this.sourceLanguage === "c" && signature?.ret == null &&
        (fn.args.length || this.isMipsOrRiscV32) &&
        !this.arch.usesStackArguments() &&
        fn.args.every((a) =>
          typeof a.ref === "string" && registers.includes(a.ref) &&
          /^arg\d+$/.test(a.name) &&
          (!a.type || /^u?int(?:32|64)_t$/.test(a.type.name))
        ) &&
        cfg.blocks.every((b) =>
          b.ops.every((o) =>
            !o.type?.includes("call") && !o.opex?.packet && !o.opex?.simt
          )
        ) &&
        cfg.blocks.some((b) =>
          b.ops.at(-1)?.type === "ret" ||
          this.isMipsOrRiscV32 && b.ops.at(-2)?.type === "ret" &&
            b.ops.at(-2)?.delay === 1
        )
      ) {
        const observed = registerInputFacts(cfg, addr, this.arch);
        const prefix = inputRegisterPrefix(registers, observed.inputs);
        const written = this.r2.getEsilFunctionAccess?.(addr)?.W ?? [];
        if (
          prefix.length && prefix.length === observed.inputs.size &&
          (prefix.length <= fn.args.length || this.isMipsOrRiscV32) &&
          fn.args.every((a) =>
            prefix.includes(String(a.ref)) ||
            !observed.possible.has(String(a.ref)) &&
              this.arch.includesRegister(written, String(a.ref))
          ) &&
          (prefix.length !== fn.args.length ||
            prefix.some((r, i) => r !== fn.args[i].ref))
        ) {
          const args = fn.args;
          fn.args = prefix.map((ref, i) => ({
            name: "arg" + (i + 1),
            ref,
            type: args.find((a) => a.ref === ref)?.type ??
              TypeInfo.integer(this.arch.registerBitWidth(ref)),
          }));
        }
      }
    }
    if (
      this.sourceLanguage === "swift" && !fn.swiftResume &&
      signature?.reflowExactSignature !== true
    ) {
      completeSwiftArgs(fn, mangled, signature, this.arch, this.r2);
    }

    // A convention's self role alone does not prove a source method: Swift
    // assigns that convention to free functions too. Require class ownership.
    if (
      cc?.self && this.sourceLanguage === "swift" && !fn.attributes.interrupt
    ) {
      const owner =
        !sharedMethod && methods.length === 1 && !methods[0].method.isStatic
          ? methods[0].cls.name
          : undefined;
      // Static members get their metatype, not an object, in that register.
      const swift = swiftSymbolInfo(mangled);
      const selfInRegister = !swift || !swift.isStatic;
      if (owner && selfInRegister) {
        fn.receiver = { name: "self", storage: cc.self, owner };
        const receiver = fn.args.find((arg) =>
          typeof arg.ref === "string" &&
          this.arch.sameRegister(arg.ref, cc.self)
        );
        if (receiver) receiver.name = "self";
        else {
          fn.args.push({
            name: "self",
            ref: cc.self,
            type: TypeInfo.pointer(
              new TypeInfo(owner, 0),
              this.arch.stackSlotSize() * 8,
            ),
          });
        }
      }
    }

    // 4) Build basic blocks and instructions
    const dalvikReturnDescriptor = this.isDalvik
      ? parseJavaMethodDescriptor(this.r2.getJavaMethodAt?.(addr))
        ?.returnDescriptor
      : undefined;
    // A DEX void method has no result slot to recover at return-void.
    // Record this before native return recovery can invent a missing value.
    if (dalvikReturnDescriptor === "V" && !signature?.reflowExactSignature) {
      fn.returnType = new TypeInfo("void", 0);
    }
    const binLanguage = this.r2.getBinLang?.() ?? "";
    const jvm = /^java(?:\s|$)/i.test(binLanguage);
    const managedInstructions = this.isDalvik || jvm || !!fn.javascriptVm ||
      !!signature?.reflowCSharpSignature ||
      /^(?:dalvik|cil|msil|dotnet|csharp|hbc|hermes)$/i.test(binLanguage);
    xtensaLoops?.prepare(fn);
    const sparc = isSparc32(this.arch);
    const arm64 = this.arch.arm.aarch64;
    const bpf = this.arch.isBpf();
    const v850 = isV850(this.arch);
    const debug = this.log.debugEnabled();
    const disasm = new DisassemblyParser(this.arch);
    const delays = new DelayedControlFlow(
      cfg,
      this.arch,
      this.esil,
      sparc ? [mipsDelayAdapter, sparcDelayAdapter] : [mipsDelayAdapter],
    );
    for (const bbInfo of cfg.blocks) {
      const bb = fn.createBlock(bbInfo.addr);
      if (bbInfo.switchOp) {
        bb.switchOp = bbInfo.switchOp;
      }
      for (const insInfo of bbInfo.ops) {
        if (arm64) {
          const esil = arm64ScalarFloatEsil(insInfo);
          if (esil) insInfo.esil = esil;
        }
        // Disassemble into IRInstruction
        // JVM constants and local indexes are not addresses. The decorated
        // disassembly can replace either with an unrelated symbol name.
        const inst = disasm.parseOp(
          jvm && insInfo.opcode
            ? { ...insInfo, disasm: insInfo.opcode }
            : insInfo,
        );
        const site = accesses?.get(inst.addr);
        if (site) {
          inst.variableAccess = {
            ...site,
            reads: [...site.reads],
            writes: [...site.writes],
          };
        }
        if (
          inst.opcode === IROpcode.CJmp &&
          (this.isAmdUcode || inst.opex?.simt || inst.opex?.packet)
        ) {
          inst.explicitPredicate = true;
        }
        if (inst.isJump() && insInfo === bbInfo.ops.at(-1)) {
          inst.jump ??= bbInfo.jump;
          inst.fail ??= bbInfo.fail;
        }
        const sparcEffects = sparc
          ? liftSparcInstruction(insInfo, this.arch, inst)
          : undefined;
        const packet = insInfo.opex?.packet;
        const xtensaEffects = xtensa && !packet
          ? xtensaLoops?.liftSetup(insInfo, inst) ??
            liftXtensaInstruction(insInfo, inst, this.r2)
          : undefined;
        const delayLift = delays.lift(bbInfo, insInfo, inst, bb.instructions);

        // A register-call instruction often has no symbolic operand: NDS32
        // `jral lp, ta`, for example, names only the link and target
        // registers.  radare2 still provides the authoritative CALL xref, so
        // preserve its resolved callee separately from the display operands.
        this.attachCallTarget(inst, insInfo);
        if (arm64 && this.sourceLanguage === "swift" && inst.isCall()) {
          inst.swiftErrorResult = swiftCallErrorResult(inst, this.r2);
        }

        // Dalvik: object, string and class references, 64-bit register
        // pairs and typed field access have no faithful ESIL. Rebuild those
        // instructions from the decoded text; ESIL remains authoritative for
        // everything else.
        const dalvikOp = this.isDalvik ? parseDalvikOp(inst.disasm) : undefined;
        if (
          dalvikOp?.kind === "const-string" && dalvikOp.ptr === undefined &&
          typeof inst.ptr === "number"
        ) {
          // The operand may be spelled as a flag name; r2's decoded pointer
          // is the string_data_item either way.
          dalvikOp.ptr = inst.ptr;
        }
        if (
          dalvikOp?.kind === "fill-array-data" &&
          typeof inst.ptr === "number"
        ) {
          // r2 prints the address of the payload's data; its decoded pointer
          // is the payload header (ident, width, size) that precedes it.
          dalvikOp.payload = inst.ptr;
        }
        const constantHint = dalvikOp &&
            (dalvikOp.kind === "const" || dalvikOp.kind === "const-wide")
          ? inferDalvikConstantType(
            dalvikOp.dst,
            bbInfo.ops.slice(bbInfo.ops.indexOf(insInfo) + 1)
              .map((op) => parseDalvikOp(op?.disasm ?? op?.opcode))
              .filter((op: DalvikOp | undefined): op is DalvikOp => !!op),
            dalvikReturnDescriptor,
          )
          : undefined;
        const dalvikExpr = dalvikOp
          ? liftDalvikOp(
            dalvikOp,
            this.arch.returnValueRegisters()[0] ?? "result",
            constantHint,
          )
          : undefined;
        const bpfBranch = bpf ? liftBpfBranch(insInfo) : undefined;
        const firmwareEffect = v850 || this.isStm8
          ? liftFirmwareInstruction(this.arch, insInfo)
          : this.arch.arm.literalPool && !managedInstructions && !inst.condCode
          ? armSystemEffect(insInfo)
          : undefined;
        const stm8Multiply = this.isStm8
          ? liftStm8Multiply(insInfo)
          : undefined;
        const amdEffect = this.isAmdUcode
          ? amdControl(insInfo, inst, this.esil)
          : undefined;
        if (opaquePacket(insInfo)) {
          inst.unlifted = ["<packet>"];
          inst.expr = new UnknownEffectExpression(
            "unmodeled instruction packet",
            inst.unlifted,
            insInfo.esil,
          );
        } else if (inst.opex?.simt) {
          // Scalar ESIL cannot establish lane participation. The adapter
          // owns guards and opaque operations. Jumps use the CFG below.
          if (!inst.isJump()) liftSimtEffects(insInfo, this.arch, inst);
          if (
            !inst.expr && !inst.isCall() && !inst.isJump() &&
            !inst.isReturn() && inst.opcode !== IROpcode.Nop
          ) inst.markUnimplemented();
        } else if (amdEffect) {
          inst.expr = amdEffect;
          if (
            amdEffect instanceof SystemEffectExpression &&
            amdEffect.operation === "trap"
          ) {
            inst.opcode = IROpcode.Trap;
          }
          if (amdEffect instanceof UnknownEffectExpression) {
            inst.unlifted = ["<amducode>"];
          }
        } else if (xtensaEffects !== undefined) {
          inst.expr = xtensaEffects.at(-1);
          if (xtensaEffects.length > 1) inst.exprs = xtensaEffects;
        } else if (firmwareEffect) {
          inst.expr = firmwareEffect;
          if (firmwareEffect.terminates) inst.opcode = IROpcode.Ret;
        } else if (
          !managedInstructions && isBreakpointMnemonic(inst.mnemonic ?? "")
        ) {
          // A breakpoint has no normal successor. Its immediate is a trap
          // code, not proof of which source-level precondition failed.
          inst.opcode = IROpcode.Trap;
          const code = inst.operands[0];
          inst.expr = new SystemEffectExpression(
            "control",
            "trap",
            [],
            code instanceof IRConstant ? [new ConstantExpression(code)] : [],
          );
        } else if (v850 && isRestoringFirmwareReturn(this.arch, insInfo)) {
          // Stack restoration replaces the call-clobbered link within DISPOSE.
          // The ABI epilogue has no source-level value effects.
          inst.opcode = IROpcode.Ret;
        } else if (
          !managedInstructions && inst.isReturn() && !delayLift && !packet &&
          insInfo.esil && !insInfo.delay
        ) {
          // Preserve direct register-to-PC transfers even when r2 classifies
          // them as returns. A function can have replaced its link register.
          const lift = this.esil.liftAll(insInfo.esil, inst.addr);
          if (lift.complete) {
            inst.expr = lift.effects.find((effect) =>
              effect instanceof AssignExpression &&
              effect.dst instanceof RegisterExpression &&
              this.arch.isProgramCounter(effect.dst.register.name) &&
              returnTargetRegister(effect.src) !== undefined
            );
            if (inst.expr instanceof AssignExpression) {
              inst.returnAddressRegister = returnTargetRegister(inst.expr.src)
                ?.register.name;
              if (inst.expr.src instanceof RegisterExpression) {
                inst.expr.src = normalizeFirmwareJumpTarget(
                  this.arch,
                  insInfo,
                  inst.expr.src,
                );
              }
            }
          }
        } else if (stm8Multiply) {
          // Keep the fallback branch flags synchronized even when r2 supplies ESIL.
          inst.exprs = stm8Multiply;
          inst.expr = stm8Multiply.at(-1);
          inst.opcode = IROpcode.Mul;
          inst.setsFlags = true;
        } else if (this.isStm8 && !insInfo.esil?.trim()) {
          const effects = liftStm8Instruction(insInfo, inst);
          inst.expr = effects.at(-1);
          if (effects.length > 1) inst.exprs = effects;
        } else if (bpfBranch) {
          inst.expr = bpfBranch;
        } else if (dalvikExpr) {
          inst.expr = dalvikExpr;
          this.log.debug(
            `Dalvik lift for ${inst.addr.toString(16)}: ${dalvikExpr}`,
          );
        } else if (
          this.arch.arm.literalPool && inst.isCall() &&
          insInfo.type === "rcall" &&
          inst.mnemonic === "blx" && inst.operands.length === 1 &&
          inst.operands[0] instanceof IRRegister &&
          /^r(?:[0-9]|1[0-2])$/.test(inst.operands[0].name) &&
          insInfo.opex?.operands?.[0]?.value === inst.operands[0].name &&
          insInfo.regs_write?.includes("lr") &&
          insInfo.regs_write.includes("pc") &&
          !inst.conditionalCall && !inst.opex?.packet
        ) {
          // BLX samples a function pointer, including the Thumb bit. The
          // decoder also describes switching the ESIL VM's mode (BITS)
          // and trapping an invalid target. The call IR already represents
          // this control transfer and the link register clobber.
          inst.expr = new AssignExpression(
            new RegisterExpression(new IRRegister("pc", 32)),
            new RegisterExpression(inst.operands[0]),
          );
        } else if (sparcEffects !== undefined) {
          inst.expr = sparcEffects.at(-1);
          if (sparcEffects.length > 1) inst.exprs = sparcEffects;
        } else if (
          (insInfo.esil || delayLift) &&
          (packet || inst.opcode !== IROpcode.Ret || delayLift ||
            insInfo.esil?.includes("$ds"))
        ) {
          try {
            const lift = delayLift ?? this.esil.liftAll(
              insInfo.esil ?? "",
              Number(inst.addr),
            );
            if (this.isAmdUcode && lift.complete) {
              lift.effects.forEach(simplifyAmdBorrow);
            }
            if (this.arch.arm.literalPool && lift.complete && !packet) {
              lift.effects.forEach(recoverArmZeroFlag);
            }
            if (lift.complete && inst.opcode === IROpcode.Cmp) {
              inst.flagResult = lift.flagResult;
            }
            // x86 RIP-relative addressing reads the program counter as a
            // value: at execution time it holds the END of the current
            // instruction. Materialize such reads as that constant so
            // `lea rcx, [rip + X]` resolves to its absolute address instead
            // of an opaque register. Assignment destinations stay untouched
            // (writes to the PC are branch semantics).
            const end = Number(inst.addr) + Number(insInfo.size ?? 0);
            if (Number.isFinite(end) && insInfo.size) {
              for (const effect of lift.effects) {
                this.resolveProgramCounterReads(effect, end);
                if (
                  effect instanceof AssignExpression &&
                  effect.dst instanceof RegisterExpression &&
                  this.arch.isProgramCounter(effect.dst.register.name)
                ) {
                  effect.src = normalizeFirmwareJumpTarget(
                    this.arch,
                    insInfo,
                    effect.src,
                  );
                }
              }
            }
            const segment = /\b([fg]s):\[/.exec(inst.disasm || "");
            if (segment) {
              for (const effect of lift.effects) {
                this.attachSegmentBase(effect, segment[1]);
              }
            }
            const exprs = this.dropWidthAliasCopies(
              lift.effects,
            ).filter((effect) =>
              !(effect instanceof AssignExpression &&
                effect.dst instanceof RegisterExpression &&
                this.arch.isZeroRegister(effect.dst.register.name))
            );
            if (
              this.arch.arm.literalPool && lift.complete &&
              exprs.length === 1 && !packet
            ) exprs[0] = armWordDivision(inst.mnemonic, exprs[0]);
            if (
              inst.mnemonic === "movzx" && lift.complete &&
              exprs.length === 1 && !packet
            ) {
              expandZeroExtendingMove(this.arch, exprs[0]);
            } else if (
              inst.mnemonic === "neg" && lift.complete && exprs.length === 1 &&
              !packet
            ) {
              recoverRegisterNegation(exprs[0]);
            }
            const pool = literalPoolAddress(insInfo, this.arch);
            if (pool !== undefined) {
              for (const effect of exprs) {
                this.rewriteReads(effect, (child) => {
                  if (!(child instanceof MemoryExpression)) return;
                  const mr = child.memref;
                  if (
                    mr.base || mr.index || mr.offset !== pool ||
                    memoryBitWidth(mr) !== 32
                  ) return;
                  const value = readLiteralWord(this.r2, pool);
                  if (value !== undefined) {
                    return new ConstantExpression(new IRConstant(value, 32));
                  }
                }, () => {});
              }
            }
            const expr = exprs.length > 0 ? exprs[exprs.length - 1] : undefined;
            if (!lift.complete) {
              inst.unlifted = [...lift.unliftedTokens];
              this.log.warn(
                `Unlifted ESIL tokens at ${inst.addr.toString(16)}: ${
                  inst.unlifted.join(",")
                } in "${insInfo.esil}"; ${lift.partialEffects.length} understood fragment(s) quarantined`,
              );
            }
            if (expr) {
              inst.expr = expr;
              if (exprs.length > 1) inst.exprs = exprs;
              if (this.esil.wroteFlags) inst.setsFlags = true;
              if (debug) {
                this.log.debug(
                  `Parsed ESIL for ${
                    inst.addr.toString(16)
                  }: ${insInfo.esil} -> ${expr.toString()}`,
                );
              }
            } else {
              this.log.warn(
                `Failed to parse ESIL for ${
                  inst.addr.toString(16)
                }: ${insInfo.esil}`,
              );
            }
          } catch (error) {
            const reason = error instanceof Error
              ? error.message
              : String(error);
            inst.unlifted = ["<lifter-error>"];
            inst.expr = new UnknownEffectExpression(
              `ESIL lifter failure: ${reason}`,
              inst.unlifted,
              insInfo.esil,
            );
            this.log.error(
              `Error parsing ESIL at ${inst.addr.toString(16)}: ${error}`,
            );
          }
        }

        if (
          sparc && sparcEffects === undefined && !delayLift && !insInfo.esil
        ) {
          inst.unlifted = ["<sparc-instruction>"];
          inst.expr = new UnknownEffectExpression(
            "unsupported SPARC instruction semantics",
            inst.unlifted,
          );
        }

        xtensaLoops?.appendLatch(insInfo, inst);

        // A kernel transition is a propagation barrier even when its ESIL is empty.
        if (isInlineSyscall(inst, this.arch)) {
          inst.expr = new UnknownEffectExpression("syscall", [], insInfo.esil);
          inst.exprs = undefined;
          const convention = this.r2.getSyscallConvention?.();
          if (convention?.os === "linux") {
            inst.syscallClobbers = convention.clobberedRegisters;
          }
        }

        // An authoritative decode failure has no modeled machine effects.
        // Preserve it as a barrier and a visible diagnostic, rather than
        // treating it like a harmless instruction with an empty ESIL string.
        if (
          !inst.expr &&
          (/^(?:ill|invalid)$/i.test(String(insInfo.type ?? "")) ||
            /^(?:invalid|illegal)$/i.test(String(inst.mnemonic ?? "")))
        ) {
          inst.unlifted = ["<invalid-decode>"];
          const bytes = typeof insInfo.bytes === "string"
            ? insInfo.bytes
            : "unknown";
          inst.expr = new UnknownEffectExpression(
            `invalid instruction decode at 0x${
              inst.addr.toString(16)
            } (bytes: ${bytes})`,
            inst.unlifted,
          );
        }

        // Preserve the decoded control transfer independently of a missing
        // ESIL lift. The condition may still be recovered from a proven
        // comparison. Never substitute a constant for an unknown predicate.
        if (
          !managedInstructions && inst.isJump() && !delayLift &&
          (!inst.expr || inst.expr instanceof UnknownEffectExpression) &&
          !bbInfo.switchOp &&
          sparcEffects === undefined
        ) {
          const opaque = inst.expr;
          const pc = this.arch.programCounterName();
          const bits = this.arch.registerBitWidth(pc) || 64;
          const reg = branchRegister(inst, this.arch);
          const target = reg
            ? new RegisterExpression(reg)
            : new UnknownValueExpression("branch target", inst.addr);
          const transfer = inst.jump !== undefined
            ? new AssignExpression(
              new RegisterExpression(new IRRegister(pc, bits)),
              new ConstantExpression(new IRConstant(inst.jump, bits)),
            )
            : new SystemEffectExpression("control", "indirect-jump", "all", [
              target,
            ]);
          inst.expr = inst.opcode === IROpcode.CJmp
            ? new ConditionalEffectExpression(
              simtBranchCondition(insInfo, this.arch) ??
                new UnknownValueExpression("branch condition", inst.addr),
              [transfer],
            )
            : transfer;
          // A failed ESIL lift may still have effects before the transfer.
          if (opaque) inst.exprs = [opaque, inst.expr];
        }

        // A decoded native operation with no semantics must not allow old
        // register or memory values to propagate through it. Managed targets
        // and architecture-specific adapters can supply their own semantics.
        if (
          !managedInstructions && !inst.expr && !insInfo.esil?.trim() &&
          sparcEffects === undefined && !delayLift &&
          inst.opcode !== IROpcode.Nop &&
          !inst.opex?.simt &&
          /^(?:unk|unknown|load|store|mov|add|sub|mul|div|mod|and|or|xor|shl|shr|sar|not|neg|xchg|push|pop|trap)$/i
            .test(String(insInfo.type ?? ""))
        ) {
          inst.markUnimplemented();
        }

        // Resolve operands that reference local variables like 'var_8h' into IRMemoryRef
        if (inst.operands && inst.operands.length > 0) {
          for (let i = 0; i < inst.operands.length; i++) {
            const o = inst.operands[i];
            if (o instanceof IRRegister) {
              const key = o.name.replace(/\[|\]/g, "");
              const ref = varRefMap.get(key);
              if (
                typeof ref === "object" && ref.base &&
                typeof ref.offset === "number"
              ) {
                // Create a memory ref using base register
                const baseReg = new IRRegister(ref.base, 64);
                inst.operands[i] = new IRMemoryRef(
                  baseReg,
                  ref.offset,
                  undefined,
                  1,
                  0,
                  undefined,
                  "bytes",
                );
              }
            }
          }
        }

        // The structurer consumes the final transfer separately from data effects.
        if (
          packet && inst.exprs?.length &&
          (inst.isJump() || inst.isCall() || inst.isReturn())
        ) {
          const before = inst.exprs.slice(0, -1);
          if (before.length) {
            const prepare = new IRInstruction(
              inst.addr,
              inst.addr,
              IROpcode.Assign,
              [],
              before.at(-1),
            );
            if (before.length > 1) prepare.exprs = before;
            bb.addInstruction(prepare);
            inst.exprs = undefined;
          }
        }

        if (arm64 && this.sourceLanguage === "dart" && inst.isCall()) {
          recoverDartCall(inst, bb.instructions, this.r2);
        }
        // Attach comment annotation
        if (commentMap.has(inst.addr)) {
          inst.annotation = commentMap.get(inst.addr);
        }
        if (fn.javascriptVm === "hermes") liftHermesValues(inst);
        bb.addInstruction(inst);
      }
      delays.normalize(fn, bb);
    }

    // 5) Link CFG edges
    for (const bbInfo of cfg.blocks) {
      for (const succ of bbInfo.succs) {
        fn.addEdge(bbInfo.addr, succ);
      }
    }

    this.log.info(
      `Function ${name}: ${fn.basicBlocks.size} basic blocks, ${fn.args.length} args, ${fn.locals.length} locals`,
    );

    if (
      this.sourceLanguage === "c" && !managedInstructions && !go &&
      !fn.attributes.interrupt && !fn.observableRegisters
    ) {
      recoverArmStackAlias(fn, this.arch);
      if (inferInputs && !signature?.ret && !signature?.returnType) {
        discardProductScratch(fn, this.arch);
      }
      liftBitScans(
        fn,
        this.arch,
        inferInputs && !signature?.ret ? declaredArgs : undefined,
      );
    }
    // Post-process the IR to resolve memory references and control flow
    if (
      !managedInstructions && !go && !fn.attributes.naked &&
      !fn.attributes.interrupt && !fn.observableRegisters &&
      !fn.callsPreserveRegisters
    ) {
      markPrivateFrame(
        fn.basicBlocks.get(fn.addr),
        this.arch,
        (addr) => this.r2.getFunctionSignature?.(addr),
      );
    }
    this.resolveFixedRegisterReads(fn);
    if (this.facts.memory) annotateMemory(fn, this.facts.memory, this.r2);
    if (arm64 && this.arch.arm.vfp && !managedInstructions && !go) {
      recoverArm64ObjectiveC(
        fn,
        this.r2,
        !!signature?.reflowExactSignature,
        signature?.reflowReturnRegister,
      );
    }
    if (!managedInstructions && !go && !signature?.reflowReturnRegister) {
      recoverScalarFloat(
        fn,
        info.callconv,
        signature?.reflowExactSignature === true,
        this.r2,
      );
      const swiftARM64 = this.sourceLanguage === "swift" && arm64 &&
        this.arch.arm.vfp;
      recoverFloatReturn(
        fn,
        info.callconv,
        signature?.reflowExactSignature === true,
        swiftARM64 && !fn.swiftResume
          ? { result: swiftSymbolInfo(mangled)?.result }
          : undefined,
      );
    }
    this.postProcessIR(fn);
    if (!managedInstructions) verifyRelativeTables(fn, this.arch, this.r2);
    if (this.arch.isM68k()) liftM68k(fn, cfg, this.r2);
    if (/^(?:c|cpp|c\+\+|cxx)$/i.test(this.sourceLanguage)) {
      const x86 = this.arch.isRegister("rax");
      for (const block of fn.basicBlocks.values()) {
        const { instructions } = block;
        if (arm64) {
          recoverArm64Remainders(instructions, this.arch, block.successors);
          markArm64TailBranch(block, this.arch);
        }
        if (
          fn.basicBlocks.size === 1 && !managedInstructions && !go &&
          // A transparent thunk needs an exact signature to forward
          // untouched entry registers and stack arguments (handled below).
          !fn.attributes.thunk && !fn.attributes.interrupt &&
          !fn.attributes.variadic &&
          !fn.summary?.variadic && !fn.observableRegisters &&
          !fn.args.some(isVariadicParameter)
        ) {
          markWrapperTail(
            block,
            this.arch,
            (addr) => this.r2.getFunctionAt?.(addr),
            info.callconv,
          );
        }
        if (x86) {
          if (!fn.observableRegisters && !managedInstructions) {
            recoverX86Divisions(instructions, this.arch);
          }
          recoverX86Remainders(instructions, this.arch, block.successors);
        }
      }
    }
    if (fn.attributes.thunk) {
      const last = [...fn.basicBlocks.values()].at(-1)?.instructions.at(-1);
      // A variadic wrapper forwards an unknown register/stack tail. A C/Swift
      // source call cannot express that forwarding without changing its ABI.
      const forward =
        !fn.summary?.variadic && !fn.args.some(isVariadicParameter)
          ? fn.summary?.forwardTarget
          : undefined;
      const equality = forward && !signature?.reflowExactSignature &&
        this.sourceLanguage === "swift" &&
        recoverSwiftEqualityThunk(fn, signature, this.arch, this.r2);
      // Even a single branch to a selector stub injects _cmd. It needs
      // the message ABI instead of the generic transparent-thunk rules.
      if (last?.tailCall && last.objcDispatch) {
        last.forwardsEntryArguments = false;
      } else if (
        last?.opcode === IROpcode.Jmp && forward &&
        (signature?.reflowExactSignature === true || equality)
      ) {
        last.tailCall = true;
        last.forwardsEntryArguments = true;
        last.callTarget = fn.summary?.forwardTarget?.name ?? forward.name;
        last.callTargetAddr = forward.address;
        last.callSummary = forward.address === undefined
          ? fn.summary
          : this.r2.getFunctionSummary?.(forward.address);
      } else if (
        !last?.tailCall && last?.expr instanceof AssignExpression &&
        last.expr.dst instanceof RegisterExpression &&
        this.arch.isProgramCounter(last.expr.dst.register.name)
      ) {
        last.expr = new SystemEffectExpression(
          "control",
          "indirect-jump",
          "all",
          [last.expr.src],
        );
        last.exprs = undefined;
      }
    }
    if (!managedInstructions && !go) {
      recoverGnuErrorExits(fn, this.arch, this.r2);
    }
    pruneNonReturningCalls(fn);
    if (!managedInstructions) recoverRegisterReturns(fn, this.arch);
    const returns = [...fn.basicBlocks.values()].flatMap((block) =>
      block.instructions.filter((inst) => inst.isReturn())
    );
    if (
      !fn.returnType && returns.length > 0 &&
      returns.every((inst) =>
        inst.expr instanceof SystemEffectExpression && inst.expr.terminates
      )
    ) fn.returnType = new TypeInfo("void", 0);
    if (signature?.reflowCPlusPlusFunction && signature.ret === null) {
      const result = fn.returnRegister ?? this.arch.returnValueRegisters()[0];
      let writesResult = false;
      walkIR(fn, {
        visitExpression: (expr) => {
          if (
            expr instanceof AssignExpression &&
            expr.dst instanceof RegisterExpression &&
            result && this.arch.sameRegister(expr.dst.register.name, result)
          ) writesResult = true;
        },
      });
      fn.returnType = writesResult ? undefined : new TypeInfo("void", 0);
    }
    if (
      !managedInstructions && !go &&
      (!signature?.reflowExactSignature ||
        signature.reflowCPlusPlusFunction && signature.ret === null) &&
      !signature?.reflowReturnRegister &&
      /^(?:c|cpp|c\+\+|cxx)$/i.test(this.sourceLanguage)
    ) {
      if (
        this.sourceLanguage === "c" && info.callconv === "arm16" &&
        !fn.returnType && !signature?.ret && !signature?.returnType &&
        this.r2.isArmResetEntry?.(addr)
      ) {
        fn.returnType = new TypeInfo("void", 0);
      }
      if (
        this.sourceLanguage === "c" && info.callconv === "amd64" &&
        !fn.args.length && !fn.returnType && !signature?.ret &&
        !signature?.returnType &&
        !fn.attributes.thunk && !fn.attributes.noreturn &&
        this.r2.isSignalHandler?.(addr)
      ) {
        fn.args.push({
          name: "signum",
          type: new TypeInfo("int", 32),
          ref: "rdi",
        });
        fn.returnType = new TypeInfo("void", 0);
        fn.factNotes.push("signal handler registered through GNU libc");
      }
      recoverVoidReturn(fn, this.arch, this.r2);
      if (
        inferInputs && this.sourceLanguage === "c" && !fn.returnType &&
        !signature?.ret && !signature?.returnType && !fn.attributes.thunk &&
        !fn.attributes.noreturn && !fn.attributes.naked &&
        !fn.observableRegisters &&
        !fn.callsPreserveRegisters && fn.returnRegister &&
        (/^(amd64|arm16|arm32)$/.test(info.callconv ?? "") ||
          info.callconv === "cdecl" && fn.returnRegister === "eax" &&
            this.arch.stackSlotSize() === 4) &&
        discardedResult(
          cfg,
          addr,
          fn.returnRegister,
          this.arch,
          this.r2,
          fn.args.length === 0,
          fn.factNotes,
        )
      ) {
        fn.discardedResult = true;
        fn.returnType = new TypeInfo("void", 0);
      }
    }
    walkIR(fn, {
      visitExpression: (expr) => {
        if (!(expr instanceof MemoryExpression)) return;
        const mr = expr.memref;
        // Hardwired zero registers contribute no address term. Resolve them
        // before device lookup so a direct MMIO access remains volatile.
        if (mr.base && this.arch.isZeroRegister(mr.base.name)) {
          mr.base = undefined;
        }
        if (mr.index && this.arch.isZeroRegister(mr.index.name)) {
          mr.index = undefined;
        }
        if (mr.base || mr.index) return;
        const bits = (mr.size ?? 0) * (mr.sizeUnit === "bytes" ? 8 : 1);
        const address = mr.addressMask === undefined
          ? mr.offset
          : Number(BigInt(mr.offset) & BigInt(mr.addressMask));
        mr.hardwareRegister = this.r2.getHardwareRegisterAt?.(address, bits);
      },
    });
    const hints = this.r2.getAnalysisHints?.();
    const nativeOps = new Map(
      cfg.blocks.flatMap((block) =>
        block.ops.filter((op) => op.immbase || hints?.has(op.addr)).map((op) =>
          [op.addr, op] as const
        )
      ),
    );
    if (nativeOps.size) {
      for (const block of fn.basicBlocks.values()) {
        for (const inst of block.instructions) {
          const op = nativeOps.get(inst.addr);
          if (!op) continue;
          const hint = hints?.get(inst.addr);
          if (hint) inst.analysisHint = { ...hint };
          if (hint?.ret !== undefined || hint?.stackframe !== undefined) {
            const where = " at 0x" + inst.addr.toString(16);
            if (hint.ret !== undefined) {
              fn.factNotes.push("r2 return hint" + where + " = " + hint.ret);
            }
            if (hint.stackframe !== undefined) {
              fn.factNotes.push(
                "r2 frame hint" + where + " = " + hint.stackframe + " bytes",
              );
            }
          }
          this.attachIntegerFormat(inst, op, hint);
        }
      }
    }

    return fn;
  }

  private attachIntegerFormat(
    inst: IRInstruction,
    op: InstructionInfo,
    hint?: AnalysisHint,
  ): void {
    const base = op.immbase;
    if (
      !hint?.enum &&
      (base === undefined || ![2, 8, 10, 11, 16, 32].includes(base))
    ) {
      return;
    }
    const operands = op.opex?.operands;
    if (!Array.isArray(operands)) return;
    // nword counts numeric tokens, including explicit memory displacements.
    const numeric = operands.flatMap((operand) => {
      if (operand.type === "imm") return [operand];
      if (operand.type === "mem" && operand.disp) return [operand];
      return [];
    });
    const immediate = numeric[hint?.nword ?? op.nword ?? 0];
    if (immediate?.type !== "imm") return;
    const destination = operands[0];
    const bits =
      destination?.type === "reg" && typeof destination.value === "string"
        ? this.arch.registerBitWidth(destination.value)
        : Number(destination?.size) * 8;
    if (!Number.isInteger(bits) || bits < 1 || bits > 64) return;
    if (
      typeof immediate.value !== "number" && typeof immediate.value !== "bigint"
    ) return;
    const value = exactInteger(immediate.value);
    if (value === undefined) return;
    let enumHint: IRConstant["enumHint"];
    if (hint?.enum) {
      const members = this.r2.getEnumsJson()?.[hint.enum];
      if (!members || typeof members !== "object") return;
      const matches = Object.entries(members).filter(([name, v]) =>
        /^[A-Za-z_]\w*$/.test(name) && typeof v === "number" &&
        Number.isSafeInteger(v) &&
        BigInt(v) === value
      );
      if (matches.length !== 1) return;
      enumHint = { type: hint.enum, member: matches[0][0] };
    }
    const candidates = new Set<IRConstant>();
    for (
      const effect of inst.exprs?.length
        ? inst.exprs
        : inst.expr
        ? [inst.expr]
        : []
    ) {
      this.rewriteReads(effect, (child) => {
        if (child instanceof ConstantExpression) {
          const constant = exactInteger(child.constant.value);
          if (
            constant !== undefined &&
            BigInt.asUintN(bits, constant) === BigInt.asUintN(bits, value)
          ) {
            if (enumHint) candidates.add(child.constant);
            else if (base !== undefined) {
              child.constant.integerFormat = { base, bits };
            }
          }
        }
        return undefined;
      }, () => {});
    }
    // A comparison can be expanded into many flag effects. Its decoded
    // operand remains the source used by condition recovery.
    if (enumHint && op.type === "cmp" && numeric.length === 1) {
      const right = flagComparison(inst)?.[1];
      if (right instanceof IRConstant && exactInteger(right.value) === value) {
        right.enumHint = enumHint;
      }
    }
    // A repeated literal can also be a shift count or another operand.
    if (enumHint && candidates.size === 1) {
      for (const constant of candidates) constant.enumHint = enumHint;
    }
  }

  /** Preserve the address/name of direct calls from either agfj shape. */
  private attachCallTarget(inst: IRInstruction, op: InstructionInfo): void {
    if (inst.opcode === IROpcode.Jmp && typeof op?.jump === "number") {
      // IL2CPP tail-calls managed methods (`b String_op_Equality_m…`);
      // name the branch by the managed signature its target carries.
      const managed = this.r2.getCSharpMethodAt?.(op.jump);
      if (managed) {
        inst.tailCall = true;
        inst.callTarget = managed;
        inst.callTargetAddr = op.jump;
      }
      return;
    }
    if (inst.opcode !== IROpcode.Call) return;
    if (op.type === "ccall" || op.type === "uccall") {
      inst.conditionalCall = new UnknownValueExpression(
        "call condition",
        inst.addr,
      );
    }
    const callRef = Array.isArray(op?.refs)
      ? op.refs.find((ref) =>
        String(ref?.type || "").toUpperCase() === "CALL" &&
        typeof ref?.addr === "number"
      )
      : undefined;
    // Current r2 puts direct branch targets in `jump`; older versions often
    // exposed only a CALL ref. Both are authoritative and neither exists for
    // an ordinary register-indirect invocation.
    const targetAddr = typeof callRef?.addr === "number"
      ? callRef.addr
      : typeof op?.jump === "number"
      ? op.jump
      : undefined;
    if (targetAddr === undefined) return;
    const cpp = this.r2.getCPlusPlusFunctionAt?.(targetAddr);
    inst.callSummary = this.r2.getFunctionSummary?.(targetAddr);
    if (inst.callSummary && !inst.callStorage) {
      const convention = this.r2.getCallConventionRegs?.(targetAddr);
      if (convention) {
        inst.callStorage = this.arch.callStorage(
          convention,
          isDynamicConvention(this.r2.getFunctionAt?.(targetAddr)?.callconv),
          inst.callSummary.attributes.interrupt,
        );
      }
    }
    const target = inst.callSummary?.forwardTarget?.name ??
      this.r2.getJavaMethodAt?.(targetAddr) ??
      this.r2.getCSharpMethodAt?.(targetAddr) ??
      this.r2.getGoFunctionAt?.(targetAddr)?.name ??
      cpp?.qualifiedName ??
      swiftNameFromMangled(this.r2.getMangledName?.(targetAddr)) ??
      this.r2.getNameAt?.(targetAddr);
    if (target) inst.callTarget = target;
    inst.callTargetAddr = targetAddr;
  }

  /** Parse afsj's return type; null leaves it available for inference. */
  private returnTypeFromR2(
    signature: AnalyzedSignature | null,
  ): TypeInfo | undefined {
    const ret = typeof signature?.ret === "string" ? signature.ret.trim() : "";
    if (!ret) return undefined;
    return this.signatureTypeInfo(ret);
  }

  /** Preserve JNI typedef semantics before falling back to ordinary C types. */
  private signatureTypeInfo(type: unknown): TypeInfo | undefined {
    const bits = this.arch.stackSlotSize() * 8;
    return signatureType(type, bits, (name) => {
      const scalar = this.sourceLanguage === "go"
        ? goScalarType(name, bits)
        : this.sourceLanguage === "rust"
        ? rustScalarType(name, bits)
        : undefined;
      return scalar ?? jniTypeInfo(name, bits, this.typeSizes());
    });
  }

  /**
   * Overlay afsj's authoritative parameters onto the afvj-derived argument
   * list.  Match register-backed arguments by calling-convention storage
   * first (including width aliases), then by name or signature position.
   * Rebuild the authoritative prefix in signature order and retain only
   * genuinely additional afvj arguments.
   */
  private mergeSignatureArgTypes(
    fn: IRFunction,
    signature: AnalyzedSignature | null,
  ): void {
    const sigArgs = Array.isArray(signature?.args) ? signature.args : [];
    if (sigArgs.length === 0) {
      if (signature?.reflowExactSignature === true) fn.args.length = 0;
      return;
    }

    const existing = [...fn.args];
    const used = new Set<number>();
    const merged: IRFunction["args"] = [];
    const signatureNames = new Set<string>();
    const signatureRegs: string[] = [];

    const refRegister = (arg: IRFunction["args"][number]): string | undefined =>
      typeof arg?.ref === "string" ? arg.ref : undefined;
    const findUnused = (
      predicate: (arg: IRFunction["args"][number]) => boolean,
    ): number =>
      existing.findIndex((arg, index) => !used.has(index) && predicate(arg));

    for (let sigIndex = 0; sigIndex < sigArgs.length; sigIndex++) {
      const sigArg = sigArgs[sigIndex];
      if (sigArg && isVariadicParameter(sigArg)) {
        merged.push({ name: "...", type: new TypeInfo("...", 0) });
        break;
      }
      if (!sigArg || typeof sigArg.name !== "string" || !sigArg.name) continue;
      const type = this.signatureTypeInfo(sigArg.type);
      const cc = typeof sigArg.cc === "string" && sigArg.cc
        ? sigArg.cc
        : undefined;
      signatureNames.add(sigArg.name);
      if (cc) signatureRegs.push(cc);

      let match = -1;
      if (cc) {
        match = findUnused((arg) =>
          this.arch.sameRegister(refRegister(arg), cc)
        );
      }
      if (match < 0) {
        match = findUnused((arg) => {
          if (arg?.name !== sigArg.name) return false;
          const ref = refRegister(arg);
          return !cc || !ref || this.arch.sameRegister(ref, cc);
        });
      }
      if (match < 0 && !cc && sigIndex < existing.length) {
        if (!used.has(sigIndex)) match = sigIndex;
      }

      const arg: IRFunction["args"][number] = match >= 0 ? existing[match] : {
        name: sigArg.name,
        type: TypeInfo.integer(32),
      };
      if (match >= 0) used.add(match);
      arg.name = sigArg.name;
      // An inferred afsj often reports the register width even when afvt
      // supplies a tagged pointer or enum at exactly the same storage.
      const tagged = /^(struct|union|enum) (\w+)/.exec(arg.type.name);
      if (
        !tagged || !cc || !this.arch.sameRegister(refRegister(arg), cc) ||
        signature?.reflowExactSignature || signature?.ret != null ||
        !/^u?int\d+_t$/.test(type?.name ?? "") ||
        !this.typeSizes()?.has(tagged[2])
      ) {
        arg.type = type ?? arg.type;
      }
      if (cc) arg.ref = cc;
      merged.push(arg);
    }

    if (signature?.reflowExactSignature !== true) {
      for (let index = 0; index < existing.length; index++) {
        if (used.has(index)) continue;
        const arg = existing[index];
        const ref = refRegister(arg);
        if (
          ref && signatureRegs.some((reg) => this.arch.sameRegister(ref, reg))
        ) {
          continue;
        }
        if (signatureNames.has(arg?.name)) continue;
        merged.push(arg);
      }
    }
    fn.args.splice(0, fn.args.length, ...merged);
  }

  // A wrapper can forward registers without ever reading them in ESIL.
  // Require both a matching ABI slot and an actual read in the callee.
  private forwardsEntryInputs(
    cfg: FunctionCFG,
    addr: number,
    prefix: string[],
  ): boolean {
    const entry = cfg.blocks.find((b) => b.addr === addr);
    const call = entry?.ops.find((op) => op.type?.includes("call"));
    const target = call?.jump;
    if (
      call?.type !== "call" || target === undefined || target === addr ||
      this.r2.getFunctionAt?.(target)?.callconv !== "amd64"
    ) return false;
    const args = this.r2.getFunctionSignature?.(target)?.args;
    if (!args || !prefix.every((reg, i) => args[i]?.cc === reg)) return false;
    let callee: FunctionCFG;
    try {
      callee = this.r2.getFunctionCFG(target);
    } catch {
      return false;
    }
    const normalized = new CFGNormalizer(this.r2).normalize(callee);
    const reads = registerInputs(normalized, target, this.arch);
    const forwarded = prefix.filter((reg) => reads.has(reg));
    const live = registerInputs(
      cfg,
      addr,
      this.arch,
      (op) => op === call ? forwarded : [],
    );
    return prefix.every((reg) => live.has(reg));
  }

  /**
   * r2's arg detection can miss parameters that are only read in untracked
   * instructions (e.g. arm64 smulh). Its ESIL access facts (`aeafj`) list the
   * registers a function reads before writing; the contiguous prefix of
   * calling-convention argument registers among those inputs is the true
   * minimum argument count, so append the missing ones.
   */
  private extendArgsFromEsilInputs(
    fn: IRFunction,
    addr: number,
    cfg?: FunctionCFG,
    bodyInputs?: ReadonlySet<string>,
    convention?: string,
  ): void {
    // Stack ABIs (notably i386 cdecl) expose general-purpose registers in the
    // A0/A1 profile roles even though parameters live on the stack.  Treating
    // those register reads as missing parameters invents arguments such as
    // `arg2` from ordinary eax/ebx temporaries.
    if (this.arch.usesStackArguments()) return;

    const access = this.r2.getEsilFunctionAccess?.(addr);
    if (!access?.I?.length) return;
    const inputs = access.I;
    // `.N` includes registers with unknown ESIL values, including real input
    // parameters. Confirm such inputs against actual reads in `.R` rather
    // than discarding an argument merely because its value is unknown.
    const argRegs = this.arch.getArgumentRegisters();
    if (argRegs.length === 0) return;

    let used = 0;
    for (const reg of argRegs) {
      if (
        !this.arch.includesRegister(inputs, reg) ||
        (this.arch.includesRegister(access.N, reg) &&
          !this.arch.includesRegister(access.R, reg))
      ) break;
      used++;
    }
    while (
      bodyInputs && used > fn.args.length && !bodyInputs.has(argRegs[used - 1])
    ) used--;
    // A read of a narrow alias after a full write can look like an input
    // in aeafj. Never trim a declared argument or close a positional gap.
    if (cfg && used > fn.args.length && this.sourceLanguage === "c") {
      const observed = registerInputFacts(cfg, addr, this.arch);
      while (used > fn.args.length) {
        const reg = argRegs[used - 1];
        if (observed.inputs.has(reg) || !access.W?.includes(reg)) break;
        // Zeroing idioms name the full register in aeafj without reading it.
        if (
          observed.possible.has(reg) &&
          (!observed.leafWrites?.has(reg) || inputs.includes(reg))
        ) break;
        used--;
      }
    }
    if (
      cfg && !bodyInputs && this.sourceLanguage === "c" &&
      convention === "amd64" && fn.args.length && used <= fn.args.length
    ) {
      const count = 1 +
        Math.max(...fn.args.map((arg) => argRegs.indexOf(String(arg.ref))));
      if (
        count > fn.args.length &&
        this.forwardsEntryInputs(cfg, addr, argRegs.slice(0, count))
      ) {
        used = count;
      }
    }
    // A guessed argument list can start at a later ABI slot. Appending
    // by count would put both parameters in the same register. For a
    // confirmed contiguous input prefix, retain types by physical slot.
    if (
      this.sourceLanguage !== "swift" && used > fn.args.length && fn.args.length
    ) {
      const prefix = argRegs.slice(0, used);
      const positions = fn.args.map((arg) =>
        prefix.findIndex((reg) =>
          typeof arg.ref === "string" && this.arch.sameRegister(reg, arg.ref)
        )
      );
      if (
        new Set(positions).size === positions.length &&
        positions.some((pos, i) => pos !== i) &&
        fn.args.every((arg, i) =>
          positions[i] >= 0 && /^arg\d+$/.test(arg.name) &&
          (!arg.type || /^u?int(?:8|16|32|64)_t$/.test(arg.type.name) &&
              arg.type.size <= this.arch.registerBitWidth(prefix[positions[i]]))
        )
      ) {
        fn.args = prefix.map((ref, i) => {
          const prev = fn.args[positions.indexOf(i)];
          return {
            ...prev,
            ref: prev?.ref ?? ref,
            name: "arg" + (i + 1),
            type: prev?.type ??
              TypeInfo.integer(this.arch.registerBitWidth(ref)),
          };
        });
        return;
      }
    }
    // Swift integer and FP banks advance independently. Count occupied
    // integer slots, including the tail of a typed multiword parameter.
    const swift = this.sourceLanguage === "swift";
    const occupied = new Set<number>();
    if (swift) {
      for (const arg of fn.args) {
        if (typeof arg.ref !== "string") continue;
        const slot = argRegs.findIndex((r) =>
          typeof arg.ref === "string" && this.arch.sameRegister(r, arg.ref)
        );
        if (slot < 0) continue;
        const width = this.arch.registerBitWidth(argRegs[slot]);
        const words = width ? Math.ceil((arg.type?.size || width) / width) : 1;
        for (let n = 0; n < words && slot + n < used; n++) {
          occupied.add(slot + n);
        }
      }
    }
    for (let i = swift ? 0 : fn.args.length; i < used; i++) {
      if (occupied.has(i)) continue;
      const reg = argRegs[i];
      if (
        !swift && fn.args.some((arg) =>
          typeof arg.ref === "string" &&
          this.arch.sameRegister(reg, arg.ref)
        )
      ) continue;
      let index = i + 1;
      while (swift && fn.args.some((arg) => arg.name === `arg${index}`)) {
        index++;
      }
      fn.args.push({
        name: `arg${index}`,
        type: TypeInfo.integer(this.arch.registerBitWidth(reg)),
        ref: reg,
      });
    }
  }

  /**
   * Post-processes the IR to clean up and enhance memory references and control flow.
   * This is where we can make additional improvements to the IR based on pattern recognition.
   */
  /**
   * arm64 ESIL spells zero-extension of 32-bit writes as a trailing
   * `wN,xN,=` effect ("0x0,w0,=,w0,x0,="). Reflow models wN/xN as one
   * width-canonicalized storage, so the alias copy carries no information
   * and only confuses downstream folding (a call preceding `x0 = w0`
   * looks like its consumer). Drop such copies when another effect
   * remains.
   */
  /**
   * Replace program-counter READS with the instruction's end address. x86
   * RIP-relative addressing (`lea rcx, [rip + X]`) reads the PC as a value,
   * and at execution time it holds the address of the next instruction.
   * Assignment destinations are branch semantics and stay untouched, as do
   * memory-reference base registers (they carry their own resolution path).
   */
  private resolveProgramCounterReads(expr: IRExpression, end: number): void {
    this.rewriteReads(
      expr,
      (child) =>
        child instanceof RegisterExpression &&
          this.arch.isProgramCounter(child.register.name)
          ? new ConstantExpression(new IRConstant(end, 64))
          : undefined,
      (node) => {
        const base = node.memref?.base;
        if (base && this.arch.isProgramCounter(base.name)) {
          // `[rip + X]` becomes an absolute reference at end+X.
          node.memref = new IRMemoryRef(
            undefined,
            end + (node.memref.offset || 0),
            node.memref.index,
            node.memref.scale,
            node.memref.size,
            node.memref.typeInfo,
            node.memref.sizeUnit,
            node.memref.addressMask,
            node.memref.address,
            node.memref.indexSignedBits,
          );
        }
      },
    );
  }

  /**
   * x86 ESIL drops segment prefixes, so `mov rax, fs:[0x28]` (glibc's
   * stack canary in TLS) lifts to a read of absolute address 0x28. Give
   * such loads the segment register as base so they render as
   * `*(fs + 40)` rather than a dereference of a small literal.
   */
  private attachSegmentBase(expr: IRExpression, segment: string): void {
    this.rewriteReads(expr, () => undefined, (node) => {
      const mr = node.memref;
      if (mr && !mr.base && !mr.index) {
        node.memref = new IRMemoryRef(
          new IRRegister(segment, 64),
          mr.offset,
          undefined,
          mr.scale,
          mr.size,
          mr.typeInfo,
          mr.sizeUnit,
          mr.addressMask,
          mr.address,
        );
      }
    });
  }

  /** Materialize surviving entry assumptions before address/string recovery. */
  private resolveFixedRegisterReads(fn: IRFunction): void {
    fn.diagnostics.push(...this.facts.errors);
    if (this.facts.samples) {
      fn.samples = this.facts.samples.filter((s) => s.fn === fn.addr);
    }
    if (!this.facts.entries.length) return;
    const views = entryViews(this.arch, this.facts.entries, fn);
    if (!views.size) return;
    const used = new Set<EntryAssumption>();
    visitEntryReads(
      fn,
      this.arch,
      views.keys(),
      (effect, live, inst, flag) => {
        const replace = (child: IRExpression): IRExpression | undefined => {
          if (
            !(child instanceof RegisterExpression) ||
            !live.has(child.register.name)
          ) return;
          const view = views.get(child.register.name);
          if (!view) return;
          used.add(view.origin);
          const value = view.value;
          const bits = BigInt.asUintN(child.register.size, value);
          return new ConstantExpression(
            new IRConstant(
              bits <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bits) : bits,
              child.register.size,
            ),
          );
        };
        if (flag) {
          const holder = new UnaryOpExpression("!", effect);
          this.rewriteReads(holder, replace, () => {});
          inst.flagResult = holder.operand;
          return;
        }
        this.rewriteReads(effect, replace, (memory) => {
          const mr = memory.memref;
          if (!Number.isSafeInteger(mr.offset)) return;
          let offset = BigInt(mr.offset);
          const width = mr.address?.bits ?? mr.base?.size ?? mr.index?.size;
          const resolved: ("base" | "index")[] = [];
          for (
            const [key, scale] of [["base", 1], [
              "index",
              mr.scale ?? 1,
            ]] as const
          ) {
            const register = mr[key];
            if (!register || !live.has(register.name)) continue;
            const view = views.get(register.name);
            if (!view) continue;
            const value = view.value;
            offset += BigInt.asUintN(register.size, value) * BigInt(scale);
            resolved.push(key);
          }
          if (width === undefined || !resolved.length) return;
          const address = BigInt.asUintN(width, offset);
          // IRMemoryRef offsets are Numbers: retain the original form if
          // an absolute address cannot be represented without rounding.
          if (address > BigInt(Number.MAX_SAFE_INTEGER)) return;
          for (const key of resolved) {
            used.add(views.get(mr[key]!.name)!.origin);
            mr[key] = undefined;
          }
          mr.offset = Number(address);
          if (!mr.base && !mr.index) {
            const flag = this.r2.getFlagAt?.(mr.offset);
            if (flag?.addr === mr.offset) mr.symbol = flag.name;
          }
        });
      },
    );
    for (const origin of used) {
      fn.factNotes.push(assumptionNote(origin, this.r2));
    }
  }

  /**
   * Walk an effect's value reads: `replace` may substitute a child (branch
   * targets in assignment destinations stay untouched) and `onMemory` may
   * rewrite a memory reference in place.
   */
  private rewriteReads(
    expr: IRExpression,
    replace: (child: IRExpression) => IRExpression | undefined,
    onMemory: (node: MemoryExpression) => void,
  ): void {
    const substitute = (
      child: IRExpression | undefined,
    ): IRExpression | undefined => {
      if (!child) return child;
      const replaced = replace(child);
      if (replaced) return replaced;
      walk(child);
      return child;
    };
    const walk = (node: IRExpression): void => {
      if (node instanceof AssignExpression) {
        node.src = substitute(node.src)!;
        if (
          node.dst instanceof IRExpression &&
          !(node.dst instanceof RegisterExpression)
        ) {
          walk(node.dst);
        }
      } else if (node instanceof BinaryOpExpression) {
        node.left = substitute(node.left)!;
        node.right = substitute(node.right)!;
      } else if (node instanceof UnaryOpExpression) {
        node.operand = substitute(node.operand)!;
      } else if (node instanceof ConversionExpression) {
        node.value = substitute(node.value)!;
      } else if (node instanceof OpaqueValueExpression) {
        node.operands = node.operands.map((operand) => substitute(operand)!);
      } else if (node instanceof SystemEffectExpression) {
        node.operands = node.operands.map((operand) => substitute(operand)!);
      } else if (node instanceof ConditionalExpression) {
        node.condition = substitute(node.condition)!;
        node.whenTrue = substitute(node.whenTrue)!;
        node.whenFalse = substitute(node.whenFalse)!;
      } else if (node instanceof ConditionalEffectExpression) {
        node.condition = substitute(node.condition)!;
        for (const effect of node.whenTrue) walk(effect);
        for (const effect of node.whenFalse) walk(effect);
      } else if (node instanceof MemoryExpression) {
        onMemory(node);
      }
    };
    walk(expr);
  }

  private dropWidthAliasCopies(exprs: IRExpression[]): IRExpression[] {
    if (exprs.length < 2) return exprs;
    const out = exprs.filter((e) => {
      if (!(e instanceof AssignExpression)) return true;
      const dst = e.dst;
      const src = e.src;
      return !(
        dst instanceof RegisterExpression &&
        src instanceof RegisterExpression &&
        dst.register.name !== src.register.name &&
        this.arch.sameRegister(dst.register.name, src.register.name)
      );
    });
    return out.length > 0 ? out : exprs;
  }

  /**
   * Fold an expression whose register reads ALL hold block-locally KNOWN
   * constants (the aarch64 adrp/add page+lo12 idiom and mov/movk packed
   * immediate chains). Evaluation runs in BigInt: movk masks are 64-bit
   * and JS number bitwise ops truncate to 32. NOTE: r2's aae refs cannot
   * replace this — emulation records a ref even when the base register
   * held an arbitrary emulated value (e.g. `arg1 + 104` in the /bin/ls
   * comparator gets a bogus absolute ref), so the known-constant gate is
   * what keeps the fold sound.
   */
  private foldWithKnownRegisters(
    src: IRExpression,
    constRegs: Map<string, bigint>,
    allowArithmetic = true,
  ): bigint | undefined {
    const MASK64 = (1n << 64n) - 1n;
    const evalBig = (e: IRExpression): bigint | undefined => {
      if (e instanceof ConstantExpression) {
        const v = e.constant.value;
        if (typeof v === "bigint") return BigInt.asUintN(e.constant.size, v);
        const n = Number(v);
        return Number.isSafeInteger(n)
          ? BigInt.asUintN(e.constant.size, BigInt(n))
          : undefined;
      }
      if (e instanceof RegisterExpression) {
        if (this.arch.isZeroRegister(e.register.name)) return 0n;
        const known = constRegs.get(e.register.name);
        return known === undefined
          ? undefined
          : BigInt.asUintN(e.register.size, known);
      }
      if (e instanceof BinaryOpExpression) {
        if (e.floating) return undefined;
        const l = evalBig(e.left);
        const r = evalBig(e.right);
        if (l === undefined || r === undefined) return undefined;
        if (e.integer) {
          if (
            !allowArithmetic &&
            [BinaryOperator.Add, BinaryOperator.Sub, BinaryOperator.Mul].some(
              (op) => op === e.op,
            )
          ) return undefined;
          const folded = foldIntegerBinary(
            e.op,
            new IRConstant(l, e.integer.bits),
            new IRConstant(r, e.integer.bits),
            e.integer,
          );
          return folded ? exactInteger(folded.value) : undefined;
        }
        switch (e.op) {
          case BinaryOperator.Add:
            return allowArithmetic ? (l + r) & MASK64 : undefined;
          case BinaryOperator.Sub:
            return allowArithmetic ? (l - r) & MASK64 : undefined;
          case BinaryOperator.Mul:
            return allowArithmetic ? (l * r) & MASK64 : undefined;
          case BinaryOperator.And:
            return l & r;
          case BinaryOperator.Or:
            return l | r;
          case BinaryOperator.Xor:
            return l ^ r;
          case BinaryOperator.Shl:
            return (l << (r & 63n)) & MASK64;
          case BinaryOperator.Shr:
            return l >> (r & 63n);
          default:
            return undefined;
        }
      }
      return undefined;
    };
    if (
      !(src instanceof BinaryOpExpression) &&
      !(src instanceof RegisterExpression)
    ) {
      return undefined;
    }
    // A plain register copy carries no new information; only fold real
    // computations.
    if (src instanceof RegisterExpression) return undefined;
    return evalBig(src);
  }

  /** Keep exact literals at their operation width and within JS safe range. */
  private foldedConstantValue(folded: bigint, bits = 64): number | bigint {
    // Preserve a compact signed spelling without changing the stored width.
    const signed = BigInt.asIntN(bits, folded);
    const asNumber = Number(signed);
    return Number.isSafeInteger(asNumber) ? asNumber : folded;
  }

  /**
   * Decode a register constant whose little-endian bytes spell a short
   * printable ASCII run (Swift/Rust build short strings from packed
   * immediates). Printable bytes up to the first NUL become the string;
   * after that only zero padding is allowed, except a single Swift
   * small-string discriminator byte (0xE0|len, len 0..15) in the most
   * significant position — that byte marks a String's high half (e.g.
   * "123" + 0xEB for the tail of "password123").
   */
  private packedAsciiString(value: number | bigint): string | undefined {
    const full = (typeof value === "bigint" ? value : BigInt(value)) &
      ((1n << 64n) - 1n);
    if (full <= 0n) return undefined;
    // A Swift small-string high half carries the discriminator (0xE0|len)
    // in the top byte; strip it before decoding so the payload is read.
    const msb = (full >> 56n) & 0xffn;
    const hasDiscriminator = msb >= 0xe0n && msb <= 0xefn;
    let big = hasDiscriminator ? full & ((1n << 56n) - 1n) : full;
    let out = "";
    while (big > 0n) {
      const byte = Number(big & 0xffn);
      big >>= 8n;
      if (byte === 0) break;
      if (byte < 0x20 || byte > 0x7e) return undefined;
      out += String.fromCharCode(byte);
    }
    // After the first NUL, only zero padding may remain.
    if (big !== 0n) return undefined;
    return out.length >= 2 ? out : undefined;
  }

  /** A double constant's readable value from its 64-bit pattern. */
  private decodeDoubleBits(bits: number | bigint): number | undefined {
    const u = (typeof bits === "bigint" ? bits : BigInt(bits)) &
      ((1n << 64n) - 1n);
    // Skip small integers that are not really floats (0, tiny counts).
    if (u < 0x10000n) return undefined;
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    view.setBigUint64(0, u, true);
    const d = view.getFloat64(0, true);
    if (!Number.isFinite(d) || d === 0) return undefined;
    // Only annotate "clean" values (short decimal) to avoid noise on
    // integers that merely look like doubles.
    const str = Number.isInteger(d) ? `${d}.0` : `${d}`;
    return str.length <= 12 ? d : undefined;
  }

  private postProcessIR(fn: IRFunction): void {
    const resolveString = (constant: IRConstant) => {
      if (constant.size === 1) return;
      const address = Number(constant.value);
      if (!Number.isSafeInteger(address) || address < 0) return;
      const text = this.r2.getStringAt?.(address)?.string;
      if (typeof text === "string") constant.resolvedString = text;
    };
    // Only constants carry string metadata. A memory read yields the
    // contents of an address and cannot inherit the address's annotation.
    const transformExpr = (
      expr: IRExpression,
      allowArithmetic = true,
    ): IRExpression => {
      if (!expr) return expr;
      try {
        if (expr instanceof UnaryOpExpression) {
          if (expr.floating) return expr;
          const opnd = transformExpr(expr.operand, allowArithmetic);
          const folded = allowArithmetic && opnd instanceof ConstantExpression
            ? foldIntegerUnary(expr.op, opnd.constant)
            : undefined;
          if (folded) return transformExpr(new ConstantExpression(folded));
          return new UnaryOpExpression(expr.op, opnd, expr.integer);
        }
        if (expr instanceof BinaryOpExpression) {
          if (expr.floating) return expr;
          const left = transformExpr(expr.left, allowArithmetic);
          const right = transformExpr(expr.right, allowArithmetic);
          const folded = (allowArithmetic ||
              [
                BinaryOperator.And,
                BinaryOperator.Or,
                BinaryOperator.Xor,
                BinaryOperator.Shl,
                BinaryOperator.Shr,
              ].some((operation) => operation === expr.op)) &&
              left instanceof ConstantExpression &&
              right instanceof ConstantExpression
            ? foldIntegerBinary(
              expr.op,
              left.constant,
              right.constant,
              expr.integer,
            )
            : undefined;
          if (folded) return transformExpr(new ConstantExpression(folded));
          return new BinaryOpExpression(expr.op, left, right, expr.integer);
        }
        if (expr instanceof ConstantExpression) resolveString(expr.constant);
      } catch (e) {
        // ignore failures
      }
      return expr;
    };

    // Loop through all instructions to enhance memory references and control flow
    for (const bb of fn.basicBlocks.values()) {
      // registers holding known constants within this block
      const constRegs = new Map<string, bigint>();
      for (const inst of bb.instructions) {
        const trackingBarrier = inst.isCall() ||
          instructionHasStateBarrier(inst) || Boolean(inst.unlifted?.length) ||
          (!inst.expr && inst.opcode !== IROpcode.Nop) ||
          (inst.exprs ?? [inst.expr]).some((effect) =>
            effect instanceof ConditionalEffectExpression
          );
        if (trackingBarrier) constRegs.clear();
        if (!inst.expr) continue;

        // Scalar FP instructions also carry upper-register zeroing effects.
        // Process every effect in order so those extra writes do not bypass
        // literal annotation, constant tracking, or register invalidation.
        const effects = inst.exprs?.length ? inst.exprs : [inst.expr];
        for (let index = 0; index < effects.length; index++) {
          try {
            const original = effects[index];
            const destination = original instanceof AssignExpression &&
                original.dst instanceof RegisterExpression
              ? original.dst.register.name
              : inst.operands[0] instanceof IRRegister
              ? inst.operands[0].name
              : undefined;
            const effect = transformExpr(
              original,
              !destination || !this.arch.isFloatRegister(destination),
            );
            effects[index] = effect;

            // Temporal folding: expressions over block-locally known
            // register constants collapse (adrp/add address
            // materialization, mov/movk packed immediates).
            if (effect instanceof AssignExpression) {
              if (effect.dst instanceof RegisterExpression) {
                const rname = effect.dst.register.name;
                const scalarFloat = /^(?:float|double)$/.test(
                  effect.dst.register.typeInfo?.name ?? "",
                );
                if (
                  !trackingBarrier && !scalarFloat &&
                  cancelledRegisterBits(effect.src, this.arch)
                ) {
                  effect.src = new ConstantExpression(
                    new IRConstant(0, effect.dst.register.size),
                  );
                }
                const folded = trackingBarrier || scalarFloat
                  ? undefined
                  : this.foldWithKnownRegisters(
                    effect.src,
                    constRegs,
                    !this.arch.isFloatRegister(rname),
                  );
                // A narrower/overlapping write invalidates the old wider
                // value too. Read the old value first for self-updates.
                for (const alias of this.arch.overlappingRegisters(rname)) {
                  constRegs.delete(alias);
                }
                if (folded !== undefined) {
                  // Comparison inputs can be full words while the destination
                  // holds a single bit. Its true value is 1, never signed -1.
                  const predicate = effect.dst.register.size === 1;
                  const bits = predicate ? 1 : effect.src.integer?.bits ?? 64;
                  const stored = predicate ? folded & 1n : folded;
                  constRegs.set(rname, stored);
                  const c = predicate
                    ? new IRConstant(Number(stored), 1, TypeInfo.boolean())
                    : new IRConstant(
                      this.foldedConstantValue(stored, bits),
                      bits,
                    );
                  resolveString(c);
                  if (c.resolvedString === undefined) {
                    if (this.arch.isFloatRegister(rname)) {
                      const dbl = this.decodeDoubleBits(folded);
                      if (dbl !== undefined) c.doubleValue = dbl;
                    } else {
                      const ascii = this.packedAsciiString(folded);
                      if (ascii) c.asciiString = ascii;
                    }
                  }
                  effect.src = new ConstantExpression(c);
                } else if (!trackingBarrier && !scalarFloat) {
                  // A non-constant assignment invalidates the tracked value.
                  const raw = effect.src instanceof ConstantExpression
                    ? effect.src.constant.value
                    : undefined;
                  if (typeof raw === "bigint") {
                    constRegs.set(rname, raw & ((1n << 64n) - 1n));
                  } else if (typeof raw === "number" && Number.isFinite(raw)) {
                    constRegs.set(
                      rname,
                      BigInt(Math.trunc(raw)) & ((1n << 64n) - 1n),
                    );
                  } else {
                    constRegs.delete(rname);
                  }
                }
                // Only fold immutable loads with a known width and byte order.
                const scalarWidth = this.sourceLanguage === "swift" &&
                  arm64ScalarWidth(rname);
                if (scalarWidth) {
                  if (
                    inst.mnemonic === "ldr" &&
                    effect.src instanceof MemoryExpression
                  ) {
                    effect.src = scalarFloatLoad(
                      effect.src.memref,
                      scalarWidth,
                      this.r2,
                      constRegs,
                    ) ?? effect.src;
                  }
                } else if (this.arch.isFloatRegister(rname) && !scalarFloat) {
                  this.rewriteReads(
                    effect,
                    (child) =>
                      child instanceof MemoryExpression
                        ? scalarFloatLoad(child.memref, 64, this.r2)
                        : undefined,
                    () => {},
                  );
                }
                // A constant loaded directly into an FP register (fmov /
                // movi) is a float literal — decode its bits for display.
                if (
                  this.arch.isFloatRegister(rname) &&
                  effect.src instanceof ConstantExpression &&
                  !effect.src.constant.typeInfo &&
                  effect.src.constant.doubleValue === undefined
                ) {
                  const dbl = this.decodeDoubleBits(
                    effect.src.constant.value,
                  );
                  if (dbl !== undefined) {
                    effect.src.constant.doubleValue = dbl;
                  }
                }
              }

              // ESIL stores historically used a bare IRMemoryRef as their
              // assignment destination.  Normalize it to a MemoryExpression so
              // downstream lvalue mapping recognizes a real dereference/local.
              // Keep the ESIL source expression: for compound stores (`+=[4]`)
              // the disassembly source operand alone would lose the read/modify/
              // write operation.
              if (
                effects.length === 1 &&
                (effect.dst instanceof IRMemoryRef ||
                  effect.dst instanceof MemoryExpression) &&
                inst.operands && inst.operands.length > 0
              ) {
                // Debug: log operands and current dst
                try {
                  const opsStr = inst.operands.map((o) =>
                    (o && typeof o.toString === "function")
                      ? o.toString()
                      : String(o)
                  ).join(", ");
                  const opsTypes = inst.operands.map((o) =>
                    (o && o.constructor) ? o.constructor.name : typeof o
                  ).join(", ");
                  this.log.debug(
                    `postProcessIR: inst @${
                      inst.addr.toString(16)
                    } operands: ${opsStr} (types: ${opsTypes}), dst=${effect.dst.toString()}`,
                  );
                } catch (e) {
                  this.log.debug("suppressed: " + e);
                }

                if (effect.dst instanceof IRMemoryRef) {
                  effect.dst = new MemoryExpression(effect.dst);
                }
              }

              // NOTE: an old "normalization" here swapped (const - reg)
              // into (reg - const). That was a compensation for the
              // pre-Phase-2 lifter's wrong pop order; with the lifter
              // fixed, the swap CORRUPTED genuine negations (arm64 negs:
              // 0 - w9 became w9 - 0). Deleted.
            }
          } catch (e) {
            this.log.warn("postProcessIR error", e);
          }
        }
        if (trackingBarrier) constRegs.clear();
        if (inst.exprs?.length) inst.exprs = effects;
        inst.expr = effects[effects.length - 1];
      }
    }

    this.coalesceSmallStringHalves(fn);
    this.log.debug(`Post-processed IR for function ${fn.name}`);
  }

  /**
   * Swift/Rust small strings longer than 8 bytes are materialized as two
   * 64-bit immediates: a low half of 8 payload bytes and a high half whose
   * top byte is the discriminator (0xE0|len). Each half is decoded on its own
   * to `/* "password" *​/` and `/* "123" *​/`, which hides that together they
   * spell one literal. Pair a high half (carrying the total length) with its
   * nearest low-half sibling and rewrite BOTH comments to the full string, so
   * a `cmp/ccmp` against the two halves reads as one `== "password123"`.
   */
  private coalesceSmallStringHalves(fn: IRFunction): void {
    type Half = { c: IRConstant; value: bigint; addr: number };
    const halves: Half[] = [];
    const mask64 = (1n << 64n) - 1n;
    for (const bb of fn.basicBlocks.values()) {
      for (const inst of bb.instructions) {
        const exprs = inst.exprs && inst.exprs.length
          ? inst.exprs
          : (inst.expr ? [inst.expr] : []);
        for (const e of exprs) {
          if (!(e instanceof AssignExpression)) continue;
          const src = e.src;
          if (!(src instanceof ConstantExpression)) continue;
          const c = src.constant;
          if (typeof c.asciiString !== "string") continue;
          const raw = typeof c.value === "bigint"
            ? c.value
            : BigInt(Math.trunc(Number(c.value)));
          halves.push({ c, value: raw & mask64, addr: inst.addr });
        }
      }
    }
    if (halves.length < 2) return;

    for (const hi of halves) {
      const msb = (hi.value >> 56n) & 0xffn;
      if (msb < 0xe0n || msb > 0xefn) continue; // not a high half
      const len = Number(msb & 0x0fn);
      if (len <= 8 || len > 15) continue; // fits in one word, or invalid
      const hiPayload = this.packedAsciiString(hi.value);
      if (hiPayload === undefined || hiPayload.length !== len - 8) continue;

      // Nearest low half: exactly 8 printable payload bytes, no discriminator.
      let best: Half | undefined;
      let bestDist = 128; // sibling immediates are only a few insts apart
      for (const lo of halves) {
        if (lo === hi) continue;
        const loMsb = (lo.value >> 56n) & 0xffn;
        if (loMsb >= 0xe0n && loMsb <= 0xefn) continue;
        const loPayload = this.packedAsciiString(lo.value);
        if (loPayload === undefined || loPayload.length !== 8) continue;
        const dist = Math.abs(lo.addr - hi.addr);
        if (dist < bestDist) {
          bestDist = dist;
          best = lo;
        }
      }
      if (!best) continue;
      const full = this.packedAsciiString(best.value)! + hiPayload;
      hi.c.asciiString = full;
      best.c.asciiString = full;
    }
  }
}
