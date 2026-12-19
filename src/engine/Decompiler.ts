import { walkAst } from "../ast/AstTraversal.ts";
import { CallExpr, GotoNode } from "../ast/HighLevelAST.ts";
import { recoverByteSwapLoops } from "../passes/ByteSwapLoop.ts";
import { recoverReadOnlyTables } from "../passes/ReadOnlyTablePass.ts";
import { simplifyIntegerLocals } from "../passes/IntegerCleanup.ts";
import { recoverCheckedCallResults } from "../semantics/CheckedCallResult.ts";
import { eliminateUnusedPureCalls } from "../analysis/CallEffects.ts";
import { recoverGoRuntime } from "../semantics/GoRuntime.ts";
import { finishGoValues, recoverGoValues } from "../semantics/GoRecovery.ts";
import {
  normalizeBpfIntegerWidths,
  recoverBpfUnalignedLoads,
} from "../semantics/Bpf.ts";
import { isInlineSyscall } from "../arch/Syscalls.ts";
import { Radare2Client } from "../r2/Radare2Client.ts";
import { Structurer } from "../analysis/Structurer.ts";
import { CallInlining, type InlineBody } from "../analysis/CallInlining.ts";
import { TypePropagator } from "../analysis/TypePropagator.ts";
import {
  rewriteTypedMemoryAccess,
  structLayoutsFrom,
} from "../structurer/TypedMemoryAccess.ts";
import {
  coreFoundationPrototype,
  coreFoundationTypeInfo,
  resolveCoreFoundationTypeConstraints,
  resolveCoreFoundationTypeJoin,
} from "../semantics/CoreFoundation.ts";
import { inferSwiftLiteralType } from "../semantics/SwiftTypes.ts";
import {
  combineSwiftSmallStringReturn,
  swiftABIReturnWordCount,
  swiftIndirectResultRegister,
} from "../semantics/SwiftABI.ts";
import { isJNIType, jniPrototype, jniTypeInfo } from "../semantics/JNI.ts";
import { recoverValaSemantics } from "../semantics/Vala.ts";
import { applyGoBuiltin } from "../semantics/GoBuiltins.ts";
import { recoverRustLeaf } from "../semantics/RustLeaf.ts";
import { recoverRustLoopCopies } from "../semantics/Rust.ts";
import {
  safeValaGirPath,
  safeValaVapiPath,
  type ValaBindings,
  valaBindingsFromGir,
} from "../semantics/ValaBindings.ts";
import { inferDartLiteralType } from "../semantics/DartTypes.ts";
import { recoverDartRuntime } from "../semantics/DartRuntime.ts";
import { recoverIl2CppRuntime } from "../semantics/Il2CppRuntime.ts";
import { recoverHermesForIn } from "../semantics/Hermes.ts";
import { Logger } from "../utils/Logger.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { ReachingDefsPass } from "../passes/ReachingDefsPass.ts";
import { LoopRecoveryPass } from "../passes/LoopRecoveryPass.ts";
import { ConstPropPass } from "../passes/ConstPropPass.ts";
import { MemoryLiftingPass } from "../passes/MemoryLiftingPass.ts";
import { MemoryInitializationPass } from "../passes/MemoryInitializationPass.ts";
import { StridedMemoryLoopPass } from "../passes/StridedMemoryLoopPass.ts";
import {
  recoverSwiftDirectParameter,
  recoverSwiftOptionalResult,
  recoverSwiftParameters,
  reuseSwiftBranchCalls,
} from "../semantics/SwiftValues.ts";
import {
  recoverSwiftInitializer,
  recoverSwiftReceiver,
} from "../semantics/SwiftLayout.ts";
import { recoverSwiftBools } from "../semantics/SwiftBool.ts";
import { recoverSwiftCollections } from "../semantics/SwiftCollections.ts";
import { recoverSwiftObjCForwarder } from "../semantics/SwiftObjCForwarder.ts";
import {
  recoverSwiftSuperCall,
  recoverSwiftVTableCall,
} from "../semantics/SwiftVTable.ts";
import { recoverSwiftSuperInitializer } from "../semantics/SwiftInterop.ts";
import { recoverSwiftLiteralPrint } from "../semantics/SwiftPrint.ts";
import { recoverSwiftIndirectResult } from "../semantics/SwiftIndirectResult.ts";
import { swiftDirectValue } from "../semantics/SwiftDirect.ts";
import { recoverSwiftDirectCalls } from "../semantics/SwiftDirectCalls.ts";
import { recoverSwiftDirectResult } from "../semantics/SwiftDirectResults.ts";
import { recoverSwiftGetterPairs } from "../semantics/SwiftGetters.ts";
import {
  recoverSwiftSlotGetter,
  recoverSwiftWitnessGetter,
} from "../semantics/SwiftWitnessGetter.ts";
import { recoverSwiftEnums } from "../semantics/SwiftEnums.ts";
import { recoverSwiftEnumSwitch } from "../semantics/SwiftEnumSwitch.ts";
import { recoverSwiftErrors } from "../semantics/SwiftErrors.ts";
import { recoverSwiftAsyncReturn } from "../semantics/SwiftAsync.ts";
import { recoverSwiftPayloadSwitch } from "../semantics/SwiftPayloadSwitch.ts";
import { recoverSwiftStringSwitch } from "../semantics/SwiftStringSwitch.ts";
import { swiftSymbolInfo } from "../semantics/SwiftDemangler.ts";
import { TypeInfo } from "../ir/IR.ts";
import { recoverArmVfpValues } from "../semantics/ArmVfp.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { recoverAddressSemantics } from "../analysis/AddressRecovery.ts";
import { DeadCodeElimPass } from "../passes/DeadCodeElimPass.ts";
import { recoverJvmStack } from "../analysis/JvmStackRecovery.ts";
import { CilStackRecovery } from "../analysis/CilStackRecovery.ts";
import {
  recoverCPlusPlusRuntimeSemantics,
  splitCatchSelectorDispatch,
} from "../semantics/CPlusPlus.ts";
import type { IRFunction } from "../ir/IR.ts";
import { functionArchitecture } from "../analysis/FunctionArchitecture.ts";
import type { Snapshot } from "../passes/ReachingDefsPass.ts";
import type { LoopInfo } from "../passes/LoopRecoveryPass.ts";
import type { OptimizationPass } from "../passes/OptimizationPass.ts";
import type { CodeGenerator } from "../codegen/codegen.ts";
import {
  createRenderer,
  gotoStrategy,
  normalizeLanguage,
} from "../codegen/Renderers.ts";
import { eliminateGotos } from "../structurer/GotoElimination.ts";
import { IRBuilder } from "../analysis/IRBuilder.ts";
import type { ASTContext, PipelineHooks } from "./Hooks.ts";
import { invokeHook } from "./Hooks.ts";

const log = new Logger("Decompiler");
const PASSES: Record<string, (arch: ArchModel) => OptimizationPass> = {
  constprop: (arch) => new ConstPropPass(arch),
  memlift: (arch) => new MemoryLiftingPass(arch),
  dce: (arch) => new DeadCodeElimPass(arch),
};

export interface Decompilation extends ASTContext {
  snapshots: Map<number, Snapshot>;
  loops: LoopInfo[];
  diagnostics: string[];
  renderer: CodeGenerator;
}

/** Transform one lifted function without printing or exporting to radare2. */
export function decompileFunction(
  irFn: IRFunction,
  r2Client: Radare2Client,
  lang = (GlobalConfig.getString("lang") || "C").toLowerCase(),
  hooks?: PipelineHooks,
): Decompilation {
  r2Client.beginInvocation?.();
  return transformFunction(irFn, r2Client, lang, hooks);
}

/** The selection engine has already established this invocation's freshness. */
function transformFunction(
  irFn: IRFunction,
  r2Client: Radare2Client,
  lang: string,
  hooks?: PipelineHooks,
  expandCalls = true,
): Decompilation {
  lang = normalizeLanguage(lang);
  log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);
  CilStackRecovery.clear(irFn);
  if (hooks?.ir) {
    invokeFreshHook(r2Client, hooks.ir, {
      ir: irFn,
      r2: r2Client,
      language: lang,
    });
  }

  const arch = functionArchitecture(irFn, r2Client);
  for (const name of GlobalConfig.getList("passes")) {
    const key = name.toLowerCase();
    const create = Object.prototype.hasOwnProperty.call(PASSES, key)
      ? PASSES[key]
      : undefined;
    if (!create) {
      log.warn(`Unknown pass '${name}', skipping`);
      continue;
    }
    try {
      create(arch).apply(irFn);
    } catch (error) {
      log.warn(`${name} pass failed: ${error}`);
    }
  }

  // Conditionally run analysis passes based on config
  if (lang === "go") recoverGoValues(irFn, r2Client, arch);
  let snapshots = new Map<number, Snapshot>();
  if (GlobalConfig.getBoolean("analysis.reachingdefs") !== false) {
    snapshots = new ReachingDefsPass(arch).analyze(
      irFn,
    );
    log.info(
      "ReachingDefsPass produced " + String(snapshots.size) +
        " snapshots for " + irFn.name,
    );
  } else {
    log.debug("Skipping ReachingDefs analysis");
  }
  recoverAddressSemantics(irFn, arch, snapshots);
  if (
    (lang === "java" || lang === "kotlin") &&
    /^java(?:\s|$)/i.test(r2Client.getBinLang?.() ?? "")
  ) {
    recoverJvmStack(irFn);
  }
  if (lang === "csharp") {
    // Decode CIL stack/local facts before generic loop recovery so ESIL's
    // interpreter-sp bookkeeping cannot be mistaken for a source iterator.
    new CilStackRecovery(r2Client).apply(irFn);
  }
  let loops: LoopInfo[] = [];
  if (GlobalConfig.getBoolean("analysis.loops") !== false) {
    loops = new LoopRecoveryPass(arch).analyze(irFn);
  } else {
    log.debug("Skipping LoopRecovery analysis");
  }

  // Record incomplete lifts even if a later rewrite loses their AST node.
  // A syscall's ESIL trap operator counts as understood when syscall recovery
  // is on and the platform exposes a syscall-number register: the structurer
  // models it as an explicit call rather than losing the effect.
  const syscallsHandled = GlobalConfig.getBoolean("syscalls") !== false &&
    !!r2Client.getSyscallNumberRegister?.();
  const unlifted = new Set<number>();
  const pendingErrors = new Set<number>();
  const continuations = new Set<number>();
  for (const bb of irFn.basicBlocks.values()) {
    if (
      lang === "swift" && (irFn.isAsync || irFn.swiftResume) &&
      !bb.successors.size
    ) {
      const last = bb.instructions.at(-1);
      if (
        last && /^(?:b|br|braa|brab|braaz|brabz)$/.test(last.mnemonic ?? "")
      ) {
        continuations.add(last.addr);
      }
    }
    for (const inst of bb.instructions) {
      if (lang === "swift" && inst.swiftErrorResult) {
        pendingErrors.add(inst.addr);
      }
      if (!inst.unlifted?.length) continue;
      if (
        syscallsHandled &&
        isInlineSyscall(inst, arch)
      ) {
        continue;
      }
      unlifted.add(inst.addr);
    }
  }
  const jumps = gotoStrategy(lang);
  const structurer = new Structurer(r2Client, {
    sourceLanguage: lang,
    structureJumps: !!jumps,
    ...(lang === "swift"
      ? {
        multiRegisterReturn: {
          wordCount: (type, bits) =>
            type.name === "String"
              ? swiftABIReturnWordCount(type, bits)
              : undefined,
          combine: combineSwiftSmallStringReturn,
        },
      }
      : {}),
  });
  const resultRegister = lang === "swift"
    ? swiftIndirectResultRegister(arch)
    : undefined;
  const swift =
    resultRegister && !irFn.sharedSwiftMethod && !irFn.swiftResume &&
      r2Client.getFunctionSignature?.(irFn.addr)?.reflowExactSignature !== true
      ? swiftSymbolInfo(r2Client.getMangledName?.(irFn.addr))
      : undefined;
  const swiftFacts = swift ? r2Client.getClassFacts?.() ?? [] : [];
  const initializer = swift &&
    !((r2Client.getMangledNames?.(irFn.addr)?.length ?? 0) > 1) &&
    recoverSwiftInitializer(irFn, swift, swiftFacts);
  const direct = swift && r2Client.getByteOrder?.() !== "big" &&
    (r2Client.getMangledNames?.(irFn.addr)?.length ?? 0) <= 1 &&
    swift.kind === "function" && !swift.wrappers.length &&
    !swift.isAsync && !swift.throws;
  const layout = direct && swift.result
    ? swiftDirectValue(
      swift.result,
      swift.path[0],
      swiftFacts,
      irFn.callingConvention,
    )
    : undefined;
  const directResult = direct && (
    (layout && recoverSwiftDirectResult(irFn, swift, layout)) ||
    recoverSwiftDirectCalls(irFn, swift, r2Client, swiftFacts, layout)
  );
  const optionalResult = !directResult && swift &&
    recoverSwiftOptionalResult(irFn, swift);
  if (resultRegister) {
    for (const block of irFn.basicBlocks.values()) {
      recoverSwiftGetterPairs(
        block,
        (addr) => r2Client.getMangledName?.(addr),
        (slot) => r2Client.getRelocNameAt?.(slot),
      );
    }
  }
  // Capture the original tag comparisons before structuring introduces
  // temporaries for flags whose operands are overwritten before a select.
  const applyPayload = direct && resultRegister === "x8" && !unlifted.size &&
    !hooks?.ast && recoverSwiftPayloadSwitch(irFn, swift, r2Client, swiftFacts);
  const applyStrings = swift && resultRegister === "x8" && !unlifted.size &&
    !hooks?.ast && !hooks?.ir && r2Client.getByteOrder?.() !== "big" &&
    recoverSwiftStringSwitch(irFn, swift, r2Client, swiftFacts);
  const applyErrors = pendingErrors.size && swift && resultRegister === "x8" &&
    !unlifted.size &&
    !hooks?.ast && !hooks?.ir && r2Client.getByteOrder?.() !== "big" &&
    recoverSwiftErrors(irFn, swift, swiftFacts, r2Client);
  const astFn = structurer.structure(irFn, snapshots, loops, arch, {
    stackRecovered: true,
  });
  const pointerBits = structurer.pointerBitWidth();
  const swiftArm64 = resultRegister === "x8" && pointerBits === 64 &&
    r2Client.getByteOrder?.() !== "big";
  const collections = swiftArm64 &&
    recoverSwiftCollections(astFn, irFn, r2Client);
  const diagnostics = [...irFn.diagnostics];
  if (GlobalConfig.getBoolean("deadcode") !== false) {
    eliminateUnusedPureCalls(astFn);
  }
  const context = {
    ir: irFn,
    ast: astFn,
    snapshots,
    loops,
    r2: r2Client,
    language: lang,
  };
  if (hooks?.ast) invokeFreshHook(r2Client, hooks.ast, context);
  const cPlusPlusResolver = (addr: number | undefined, name: string) =>
    (addr !== undefined ? r2Client.getCPlusPlusFunctionAt(addr) : undefined) ??
      r2Client.findCPlusPlusFunction(name);
  if (lang === "cpp") {
    recoverCPlusPlusRuntimeSemantics(astFn.body, cPlusPlusResolver, irFn);
    splitCatchSelectorDispatch(astFn.body);
  }
  if (r2Client.isDartSnapshot()) {
    recoverDartRuntime(
      astFn.body,
      (addr) => r2Client.resolveDartPoolAddress(addr),
    );
  }
  if (lang === "csharp") {
    recoverIl2CppRuntime(
      astFn.body,
      (slot) => r2Client.getIl2CppStringLiteral?.(slot),
    );
  }
  if (
    arch.registerBitWidth("r0") === 32 && arch.isRegister("cpsr") ||
    arch.isRegister("x0") && arch.registerBitWidth("x0") === 64 &&
      arch.isRegister("d0")
  ) {
    recoverArmVfpValues(astFn, arch.registerBitWidth("x0") === 64);
  }

  new TypePropagator({
    getFunctionType: (name) =>
      jniPrototype(name) ?? coreFoundationPrototype(name) ??
        r2Client.getFunctionType?.(name),
    parseType: (type) =>
      isJNIType(type) ? jniTypeInfo(type, pointerBits) : coreFoundationTypeInfo(
        type,
        pointerBits,
        r2Client.getNamedTypeSizes?.(),
      ),
    pointerBits,
    arch,
    isReturnRegister: (name) => structurer.isReturnRegister(name),
    resolveTypeConstraints: (types) =>
      resolveCoreFoundationTypeConstraints(types, pointerBits),
    joinSemanticTypes: (types) =>
      resolveCoreFoundationTypeJoin(types, pointerBits),
    inferLiteralType: lang === "swift"
      ? inferSwiftLiteralType
      : lang === "dart"
      ? inferDartLiteralType
      : undefined,
  }).propagate(astFn);
  if (lang === "c") recoverCheckedCallResults(astFn, irFn, arch);
  if (
    lang === "c" && !unlifted.size &&
    GlobalConfig.getBoolean("deadcode") !== false
  ) {
    simplifyIntegerLocals(astFn, (name) => structurer.isRegister(name));
    recoverByteSwapLoops(astFn, irFn, arch);
  }
  // With types known, rewrite raw pointer derefs into struct-field/array
  // access (`*(p + 4)` -> `p->y`, `*(a + 8)` -> `a[2]`).
  if (lang === "c" || lang === "cpp") {
    new MemoryInitializationPass(pointerBits, r2Client.getByteOrder?.()).apply(
      astFn,
    );
    new StridedMemoryLoopPass(pointerBits).apply(astFn);
  }
  rewriteTypedMemoryAccess(
    astFn.body,
    r2Client.getStructLayouts?.() ??
      structLayoutsFrom(r2Client.getStructsJson?.()),
  );
  if (irFn.javascriptVm === "hermes") recoverHermesForIn(astFn.body);
  if (lang === "rust") {
    const source = r2Client.getRustSource?.(irFn.addr);
    astFn.rust = source?.attributes;
    if (
      source?.signature && !hooks?.ast && !hooks?.ir && !unlifted.size &&
      arch.isRegister("x0") && arch.registerBitWidth("x0") === 64 &&
      pointerBits === 64 && r2Client.getByteOrder?.() !== "big"
    ) {
      recoverRustLeaf(astFn, irFn, source.signature);
    }
    recoverRustLoopCopies(astFn, arch);
    if (arch.isBpf()) {
      normalizeBpfIntegerWidths(astFn);
      recoverBpfUnalignedLoads(astFn);
    }
  }
  recoverReadOnlyTables(astFn, r2Client);
  if (lang === "swift") reuseSwiftBranchCalls(astFn.body);
  if (swiftArm64 && !collections) {
    recoverSwiftLiteralPrint(astFn, irFn, r2Client);
  }
  const forwarder = swiftArm64 && !hooks?.ast && !hooks?.ir && !unlifted.size &&
    recoverSwiftObjCForwarder(astFn, irFn, r2Client);
  const slotGetter = !forwarder && swiftArm64 && !hooks?.ast && !hooks?.ir &&
    !unlifted.size && recoverSwiftSlotGetter(astFn, irFn, r2Client);
  const getter = !slotGetter && !forwarder && swiftArm64 &&
    recoverSwiftWitnessGetter(astFn, irFn, r2Client);
  if (getter) {
    astFn.signature.indirectResultStorage = resultRegister;
  } else if (applyStrings && swiftArm64) {
    applyStrings(astFn);
  } else if (applyPayload && swiftArm64) {
    applyPayload(astFn);
  } else if (swift && !forwarder) {
    const param = direct && !swift.owner && swift.params.length === 1
      ? swiftDirectValue(swift.params[0], swift.path[0], swiftFacts)
      : undefined;
    const forwarded = directResult &&
      irFn.entryBlock?.instructions[0]?.forwardsEntryArguments;
    if (!param || !recoverSwiftDirectParameter(astFn, param, forwarded)) {
      recoverSwiftParameters(astFn, swift);
    }
    recoverSwiftIndirectResult(astFn, swift.result, resultRegister!);
    recoverSwiftReceiver(astFn, swift, swiftFacts);
    if (direct && swiftArm64 && !hooks?.ast && !hooks?.ir && !unlifted.size) {
      if (swift.owner) {
        recoverSwiftSuperCall(astFn, irFn, swift, swiftFacts, r2Client);
      } else {
        recoverSwiftVTableCall(astFn, irFn, swift, swiftFacts, r2Client);
      }
    }
    if (
      swiftArm64 && swift.kind === "init" && !hooks?.ast && !hooks?.ir &&
      !unlifted.size &&
      r2Client.getMangledNames?.(irFn.addr)?.length === 1
    ) {
      recoverSwiftSuperInitializer(astFn, swift);
    }
    if (!direct || !recoverSwiftEnumSwitch(astFn, swift, swiftFacts)) {
      recoverSwiftEnums(astFn, swift, swiftFacts);
    }
    recoverSwiftBools(astFn, swiftFacts);
    if (swiftArm64 && applyErrors) applyErrors(astFn);
    if (
      continuations.size && swiftArm64 && !unlifted.size && !hooks?.ast &&
      !hooks?.ir && recoverSwiftAsyncReturn(astFn, irFn, swift)
    ) continuations.clear();
    if (initializer) {
      astFn.signature.returnType = new TypeInfo(swift.result!, 0) as any;
    }
    if (directResult && layout) {
      astFn.signature.returnType = new TypeInfo(
        layout.type,
        layout.fields.length * 64 + (layout.tag ? 8 : 0),
      ) as any;
    }
    if (optionalResult) {
      astFn.signature.returnType = new TypeInfo(swift.result!, 72) as any;
    }
  } else if (!slotGetter && lang === "swift" && astFn.swiftWitnesses?.length) {
    // A requirement can establish Bool even when the implementation has
    // no symbol. It cannot supply the receiver layout or lowered parameters.
    recoverSwiftBools(astFn, swiftFacts);
  }
  if (lang === "go" && r2Client.getGoFunctionAt?.(irFn.addr)) {
    recoverGoRuntime(astFn, r2Client);
    finishGoValues(astFn, irFn, arch);
    if (!hooks?.ast && !hooks?.ir && irFn.goBuiltin && irFn.goSignature) {
      applyGoBuiltin(astFn, irFn.goSignature, irFn.goBuiltin);
    }
  }
  let valaBindings: ValaBindings | undefined;
  if (lang === "vala") {
    const path = GlobalConfig.getString("vala.gir");
    const vapi = GlobalConfig.getString("vala.vapi");
    if (path && vapi) {
      if (safeValaGirPath(path) && safeValaVapiPath(vapi)) {
        valaBindings = valaBindingsFromGir(
          r2Client.readTextFile(path),
          r2Client.readTextFile(vapi),
        );
      } else {log.warn(
          "vala.gir/vala.vapi require explicit .gir/.vapi paths with letters, digits, _, /, . or -",
        );}
    }
    recoverValaSemantics(astFn, valaBindings, pointerBits);
  }
  if (expandCalls && GlobalConfig.getBoolean("inline") === true) {
    const bodies = new Map<number, InlineBody | undefined>();
    new CallInlining(
      (address) => {
        if (bodies.has(address)) return bodies.get(address);
        let body: InlineBody | undefined;
        const info = r2Client.getFunctionAt?.(address);
        if (
          info?.addr === address && info.attributes?.inline && info.size > 0 &&
          !info.attributes.interrupt &&
          !info.attributes.variadic
        ) {
          try {
            const ir = new IRBuilder(r2Client, lang).buildIRForFunctionAt(
              address,
            );
            if (ir && ir.basicBlocks.size && !ir.exceptionHandlers.length) {
              const result = transformFunction(
                ir,
                r2Client,
                lang,
                undefined,
                false,
              );
              if (!result.diagnostics.length) {
                body = {
                  ast: result.ast,
                  unboundArguments: ir.localVarFacts
                    .filter((v) =>
                      v.kind === "arg" &&
                      !result.ast.signature.parameters.some((p) =>
                        p.name === v.name
                      )
                    ).map((v) => v.name),
                  locals: [
                    ...ir.locals.map((v) => v.name),
                    ...ir.localVarFacts.filter((v) => v.kind === "local").map((
                      v,
                    ) => v.name),
                  ],
                };
              }
            }
          } catch (error) {
            log.debug(`Cannot inline 0x${address.toString(16)}: ${error}`);
          }
        }
        bodies.set(address, body);
        return body;
      },
      (name) => arch.isRegister(name),
      lang,
    ).apply(astFn);
  }
  const renderer = createRenderer(lang, r2Client, valaBindings);
  renderer.prepareFunction?.(astFn);
  if (jumps) eliminateGotos(astFn, jumps === "scoped");
  if (hooks?.beforeRender) {
    invokeFreshHook(r2Client, hooks.beforeRender, context);
  }
  // Report only residual operations. A recovered comparison or switch has
  // already replaced its low-level branch by this point.
  const unresolved = new Set<number>();
  const missing = new Set<number>();
  const opaque = new Set<number>();
  walkAst(astFn.body, (node) => {
    if (
      node instanceof GotoNode &&
      (jumps || lang === "swift" || !irFn.basicBlocks.has(node.target))
    ) {
      unresolved.add(node.target);
    }
    if (!(node instanceof CallExpr)) return;
    if (node.swiftError) pendingErrors.delete(node.addrRange[0]);
    if (node.callKind === "unknown-value") missing.add(node.addrRange[0]);
    if (node.callKind === "opaque-effect") opaque.add(node.addrRange[0]);
    if (
      node.callKind === "system-effect" &&
      node.func === "__reflow_control_indirect_jump"
    ) {
      unresolved.add(node.addrRange[0]);
    }
  });
  const report = (what: string, sites: Set<number>) => {
    if (!sites.size) return;
    const addresses = [...sites].map((addr) => "0x" + addr.toString(16));
    diagnostics.push(
      `/* reflow: ${what} (${
        addresses.join(", ")
      }); output may be incomplete */`,
    );
  };
  for (const addr of continuations) unresolved.delete(addr);
  report("unresolved control flow", unresolved);
  report("unresolved Swift async continuation", continuations);
  report("unresolved Swift error path", pendingErrors);
  report("unknown values", missing);
  for (const addr of opaque) unlifted.delete(addr);
  report("unlifted ESIL tokens", unlifted);
  report("unknown effects", opaque);
  if (diagnostics.length) astFn.diagnostics = diagnostics;
  return { ...context, diagnostics, renderer };
}

/** Extension callbacks may issue arbitrary host commands, including on failure. */
function invokeFreshHook<Context>(
  client: Radare2Client,
  hook: (context: Context) => void,
  context: Context,
): void {
  client.invalidateMetadata?.();
  try {
    invokeHook(hook, context);
  } finally {
    client.invalidateMetadata?.();
  }
}

/** Shared session context, refreshed per invocation; rendering/export are explicit. */
export class Decompiler {
  constructor(
    public readonly client = new Radare2Client(),
    public readonly language = GlobalConfig.getString("lang") || "C",
  ) {}

  decompileAt(address: number, hooks?: PipelineHooks): Decompilation {
    const [result] = this.decompileMany([address], hooks);
    return result;
  }

  decompileMany(
    addresses: readonly number[],
    hooks?: PipelineHooks,
  ): IterableIterator<Decompilation> {
    return this.decompileSelection(addresses, hooks);
  }

  decompileAll(hooks?: PipelineHooks): IterableIterator<Decompilation> {
    return this.decompileSelection(undefined, hooks);
  }

  private *decompileSelection(
    addresses?: readonly number[],
    hooks?: PipelineHooks,
  ): IterableIterator<Decompilation> {
    this.client.beginInvocation?.();
    for (
      const ir of new IRBuilder(this.client, this.language).buildProgramIR(
        addresses,
      )
    ) {
      yield transformFunction(ir, this.client, this.language, hooks);
    }
  }
}
