import {
  recoverBytePredicates,
  recoverCallerObjects,
} from "../analysis/CallerObjects.ts";
import { recoverScaledPredicates } from "../passes/IntegerSelection.ts";
import { shareConstantReturns } from "../structurer/SharedTailCall.ts";
import { simplifyTlsStackProtector } from "../passes/TlsStackProtector.ts";
import { simplifyDirectBranches } from "../passes/DirectBranchCleanup.ts";
import { recoverPackedWords } from "../passes/PackedWords.ts";
import { recoverIndexedStackArray } from "../structurer/IndexedStackArray.ts";
import { recoverStringPointerTables } from "../passes/StringPointerTable.ts";
import { outputResidue } from "../analysis/OutputCheck.ts";
import { annotateObservations } from "../analysis/ExternalFacts.ts";
import { unassignedLocalReads, walkAst } from "../ast/AstTraversal.ts";
import { CallExpr, GotoNode } from "../ast/HighLevelAST.ts";
import { recoverByteSwapLoops } from "../passes/ByteSwapLoop.ts";
import { recoverReadOnlyTables } from "../passes/ReadOnlyTablePass.ts";
import { stackScalars } from "../passes/ScalarSROA.ts";
import { simplifyIntegerLocals } from "../passes/IntegerCleanup.ts";
import {
  recoverCheckedCallResults,
  recoverCheckedZeroReturns,
} from "../semantics/CheckedCallResult.ts";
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
import { recoverIndirectCursors } from "../analysis/IndirectCursor.ts";
import { recoverParameterSpills } from "../analysis/ParameterSpills.ts";
import { recoverLoopCounters } from "../passes/LoopCounters.ts";
import { rewriteTypedMemoryAccess } from "../structurer/TypedMemoryAccess.ts";
import { structLayoutsFrom } from "../types/StructLayout.ts";
import {
  coreFoundationPrototype,
  coreFoundationTypeInfo,
  resolveCoreFoundationTypeConstraints,
  resolveCoreFoundationTypeJoin,
} from "../semantics/CoreFoundation.ts";
import { inferSwiftLiteralType } from "../semantics/SwiftTypes.ts";
import {
  prepareSwiftRecovery,
  swiftStringReturn,
} from "../semantics/SwiftRecovery.ts";
import { isJNIType, jniPrototype, jniTypeInfo } from "../semantics/JNI.ts";
import { recoverValaSemantics } from "../semantics/Vala.ts";
import { applyGoBuiltin } from "../semantics/GoBuiltins.ts";
import { recoverRustLeaf } from "../semantics/RustLeaf.ts";
import { recoverRustLoopCopies, recoverRustValues } from "../semantics/Rust.ts";
import {
  safeValaGirPath,
  safeValaVapiPath,
  type ValaBindings,
  valaBindingsFromGir,
} from "../semantics/ValaBindings.ts";
import { inferDartLiteralType } from "../semantics/DartTypes.ts";
import {
  recoverDartBooleanSelections,
  recoverDartFields,
  recoverDartNullable,
  recoverDartRuntime,
  recoverDartSdkCalls,
} from "../semantics/DartRuntime.ts";
import {
  il2cppReceiver,
  recoverIl2CppRuntime,
} from "../semantics/Il2CppRuntime.ts";
import {
  recoverHermesConstructors,
  recoverHermesForIn,
} from "../semantics/Hermes.ts";
import { Logger } from "../utils/Logger.ts";
import {
  type AnalysisOptions,
  analysisOptions,
  GlobalConfig,
} from "../utils/Config.ts";
import { ReachingDefsPass } from "../passes/ReachingDefsPass.ts";
import { LoopRecoveryPass } from "../passes/LoopRecoveryPass.ts";
import { ConstPropPass } from "../passes/ConstPropPass.ts";
import { MemoryLiftingPass } from "../passes/MemoryLiftingPass.ts";
import { MemoryInitializationPass } from "../passes/MemoryInitializationPass.ts";
import { StridedMemoryLoopPass } from "../passes/StridedMemoryLoopPass.ts";
import { recoverArmVfpValues } from "../semantics/ArmVfp.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { recoverAddressSemantics } from "../analysis/AddressRecovery.ts";
import { DeadCodeElimPass } from "../passes/DeadCodeElimPass.ts";
import { recoverJvmStack } from "../analysis/JvmStackRecovery.ts";
import { CilStackRecovery } from "../analysis/CilStackRecovery.ts";
import {
  recoverCPlusPlusRuntimeSemantics,
  recoverOutlinedExceptions,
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
import { invokePipelineHook, rewrites } from "./Hooks.ts";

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
  const options = analysisOptions(normalizeLanguage(lang));
  r2Client.beginInvocation?.(options);
  return transformFunction(irFn, r2Client, options, hooks);
}

/** The selection engine has already established this invocation's freshness. */
function transformFunction(
  irFn: IRFunction,
  r2Client: Radare2Client,
  options: AnalysisOptions,
  hooks?: PipelineHooks,
  expandCalls = true,
): Decompilation {
  const lang = options.language;
  log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);
  CilStackRecovery.clear(irFn);
  if (hooks?.ir) {
    invokePipelineHook(hooks, r2Client, hooks.ir, {
      ir: irFn,
      r2: r2Client,
      language: lang,
    });
  }

  const arch = functionArchitecture(irFn, r2Client);
  if (lang === "cpp") recoverOutlinedExceptions(irFn, r2Client);
  for (const name of options.passes) {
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
      irFn.diagnostics.push(
        `/* reflow: ${name} pass failed; output may be incorrect */`,
      );
    }
  }

  if (
    (lang === "c" || lang === "cpp") && options.deadCode &&
    options.gotos !== "true" &&
    !rewrites(hooks, "ir")
  ) {
    if (lang === "c" && !rewrites(hooks, "ast")) {
      simplifyTlsStackProtector(irFn, arch);
    }
    simplifyDirectBranches(irFn, arch);
  }

  // Conditionally run analysis passes based on config
  if (lang === "c" && options.reachingDefs && !rewrites(hooks, "ir")) {
    recoverStringPointerTables(irFn, arch, r2Client);
  }
  if (lang === "go") recoverGoValues(irFn, r2Client, arch);
  let snapshots = new Map<number, Snapshot>();
  if (options.reachingDefs) {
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
  if (options.loops) {
    loops = new LoopRecoveryPass(arch).analyze(irFn);
  } else {
    log.debug("Skipping LoopRecovery analysis");
  }

  // Record incomplete lifts even if a later rewrite loses their AST node.
  // A syscall's ESIL trap operator counts as understood when syscall recovery
  // is on and the platform exposes a syscall-number register: the structurer
  // models it as an explicit call rather than losing the effect.
  const syscallsHandled = options.syscalls &&
    !!r2Client.getSyscallNumberRegister?.();
  const unlifted = new Set<number>();
  for (const bb of irFn.basicBlocks.values()) {
    for (const inst of bb.instructions) {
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
  const scalarSlots = lang === "c" && options.deadCode && !unlifted.size &&
      !rewrites(hooks, "ir") && !rewrites(hooks, "ast")
    ? stackScalars(irFn, arch, snapshots)
    : [];
  const jumps = gotoStrategy(lang, options.gotos);
  const structurer = new Structurer(r2Client, {
    analysis: options,
    sourceLanguage: lang,
    structureJumps: !!jumps,
    scalarSlots,
    multiRegisterReturn: lang === "swift" ? swiftStringReturn : undefined,
  });
  const swift = lang === "swift"
    ? prepareSwiftRecovery(
      irFn,
      r2Client,
      arch,
      unlifted.size === 0,
      hooks,
      snapshots,
    )
    : undefined;
  const astFn = structurer.structure(irFn, snapshots, loops, arch, {
    stackRecovered: true,
  });
  // The checked bits belong to the native result register regardless of
  // how the recovered function will be printed.
  if (!irFn.javascriptVm) {
    const callees = new Map<number, IRFunction | undefined>();
    recoverCheckedZeroReturns(astFn, irFn, arch, (address) => {
      if (callees.has(address)) return callees.get(address);
      if (callees.size >= 8 || rewrites(hooks, "ir")) return;
      callees.set(address, undefined);
      try {
        const info = r2Client.getFunctionAt?.(address);
        if (
          info?.addr === address && info.size > 0 && info.size <= 512 &&
          !info.attributes?.library && !info.attributes?.thunk
        ) {
          const ir = new IRBuilder(r2Client, lang).buildIRForFunctionAt(
            address,
          );
          if (ir) callees.set(address, ir);
        }
      } catch (error) {
        log.debug(`Cannot check result of 0x${address.toString(16)}: ${error}`);
      }
      return callees.get(address);
    });
  }
  if (
    lang === "c" && options.deadCode && !astFn.hasCustomFrame &&
    !irFn.observableRegisters
  ) shareConstantReturns(astFn.body.statements);
  const pointerBits = structurer.pointerBitWidth();
  const scalarResult = /^(?:u?int32_t|int)$/.test(
    astFn.signature.returnType.name,
  );
  swift?.afterStructure(astFn);
  if (irFn.samples?.length) {
    annotateObservations(irFn, arch, snapshots, astFn.body, r2Client);
  }
  const diagnostics = [...irFn.diagnostics];
  if (options.deadCode) {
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
  if (hooks?.ast) invokePipelineHook(hooks, r2Client, hooks.ast, context);
  const cPlusPlusResolver = (addr: number | undefined, name: string) =>
    (addr !== undefined ? r2Client.getCPlusPlusFunctionAt(addr) : undefined) ??
      r2Client.findCPlusPlusFunction(name);
  if (lang === "cpp") {
    recoverCPlusPlusRuntimeSemantics(
      astFn.body,
      cPlusPlusResolver,
      irFn,
      diagnostics,
      (addr) => r2Client.getNameAt(addr),
    );
    splitCatchSelectorDispatch(astFn.body);
  }
  if (r2Client.isDartSnapshot()) {
    if (arch.arm.aarch64) recoverDartBooleanSelections(astFn.body);
    recoverDartRuntime(
      astFn.body,
      (addr) => r2Client.resolveDartPoolAddress(addr),
    );
    if (lang === "dart" && arch.arm.aarch64) {
      recoverDartNullable(astFn);
      recoverDartFields(astFn, irFn.addr, r2Client);
    }
  }
  if (lang === "csharp") {
    recoverIl2CppRuntime(
      astFn.body,
      (slot) => r2Client.getIl2CppStringLiteral?.(slot),
    );
  }
  if (arch.arm.vfp) {
    recoverArmVfpValues(astFn, arch.arm.aarch64, options.deadCode);
  }

  new TypePropagator({
    javascript: !!irFn.javascriptVm,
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
  if (
    lang === "c" && irFn.callingConvention?.name === "amd64" &&
    pointerBits === 64 && !irFn.observableRegisters
  ) {
    recoverCallerObjects(astFn, irFn.addr, arch, r2Client);
    recoverBytePredicates(astFn, irFn.addr, arch, r2Client);
  }
  if (lang === "c") recoverIndirectCursors(astFn, pointerBits);
  if (lang === "dart" && arch.arm.aarch64 && r2Client.isDartSnapshot()) {
    recoverDartSdkCalls(astFn.body, r2Client);
  }
  if (lang === "c") recoverCheckedCallResults(astFn, irFn, arch);
  if (
    lang === "c" && !unlifted.size &&
    options.deadCode
  ) {
    if (!astFn.hasCustomFrame && !irFn.observableRegisters) {
      recoverScaledPredicates(astFn, (n) => arch.isRegister(n));
      recoverLoopCounters(astFn, (n) => arch.isCalleeSavedRegister(n));
      recoverParameterSpills(astFn, irFn.localVarFacts, pointerBits);
    }
    simplifyIntegerLocals(
      astFn,
      (name) => structurer.isRegister(name),
      scalarSlots,
    );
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
  if (
    lang === "c" && options.recompile && !rewrites(hooks, "ir") &&
    !rewrites(hooks, "ast")
  ) {
    recoverIndexedStackArray(astFn, irFn, arch);
  }
  if (
    lang === "c" && options.recompile && scalarResult && pointerBits === 64 &&
    (arch.arm.aarch64 || arch.isRegister("rax")) && !rewrites(hooks, "ir") &&
    !rewrites(hooks, "ast") &&
    recoverPackedWords(astFn, irFn, loops, arch.arm.aarch64, r2Client)
  ) unlifted.clear();
  const layouts = r2Client.getStructLayouts?.() ??
    structLayoutsFrom(r2Client.getStructsJson?.());
  rewriteTypedMemoryAccess(
    astFn.body,
    layouts,
    r2Client.getBaseTypeSizes?.(),
    arch,
    lang === "csharp" &&
      !/^(?:cil|msil|dotnet|csharp)$/i.test(r2Client.getBinLang())
      ? il2cppReceiver(astFn, r2Client.getCSharpMethodAt?.(irFn.addr), layouts)
      : undefined,
  );
  if (irFn.javascriptVm === "hermes") {
    recoverHermesForIn(astFn.body);
    recoverHermesConstructors(astFn.body);
  }
  if (lang === "rust") {
    const source = r2Client.getRustSource?.(irFn.addr);
    astFn.rust = source?.attributes;
    if (
      source?.signature && !rewrites(hooks, "ast") &&
      !rewrites(hooks, "ir") && !unlifted.size &&
      arch.isRegister("x0") && arch.registerBitWidth("x0") === 64 &&
      pointerBits === 64 && r2Client.getByteOrder?.() !== "big"
    ) {
      if (!recoverRustLeaf(astFn, irFn, source.signature)) {
        recoverRustValues(
          astFn,
          source.signature,
          (addr) => r2Client.getRustSource?.(addr)?.signature?.name,
        );
      }
    }
    recoverRustLoopCopies(astFn, arch);
    if (arch.isBpf()) {
      normalizeBpfIntegerWidths(astFn);
      recoverBpfUnalignedLoads(astFn);
    }
  }
  recoverReadOnlyTables(astFn, r2Client);
  swift?.afterTypes(astFn);
  if (lang === "go" && r2Client.getGoFunctionAt?.(irFn.addr)) {
    recoverGoRuntime(astFn, r2Client);
    finishGoValues(astFn, irFn, arch);
    if (
      !rewrites(hooks, "ast") && !rewrites(hooks, "ir") && irFn.goBuiltin &&
      irFn.goSignature
    ) {
      applyGoBuiltin(astFn, irFn.goSignature, irFn.goBuiltin);
    }
  }
  let valaBindings: ValaBindings | undefined;
  if (lang === "vala") {
    const path = options.gir;
    const vapi = options.vapi;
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
  if (expandCalls && options.inline) {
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
                options,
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
  const renderer = createRenderer(
    lang,
    r2Client,
    valaBindings,
    options,
    pointerBits,
  );
  renderer.prepareFunction?.(astFn);
  if (jumps) eliminateGotos(astFn, jumps === "scoped");
  if (hooks?.beforeRender) {
    invokePipelineHook(hooks, r2Client, hooks.beforeRender, context);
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
    if (node.swiftError) swift?.pendingErrors.delete(node.addrRange[0]);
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
  if (swift) {
    for (const addr of swift.continuations) {
      unresolved.delete(addr);
    }
  }
  report("unresolved control flow", unresolved);
  if (swift) {
    report("unresolved Swift async continuation", swift.continuations);
    report("unresolved Swift error path", swift.pendingErrors);
  }
  report("unknown values", missing);
  report(
    "possibly uninitialized local reads",
    unassignedLocalReads(astFn.body, arch),
  );
  const residue = outputResidue(astFn, arch);
  // Other renderers bind implicit registers such as the Swift context.
  if ((lang === "c" || lang === "cpp") && residue.machineState.size) {
    diagnostics.push(
      `/* reflow: machine state without a known value (${
        [...residue.machineState].join(", ")
      }); output may be incorrect */`,
    );
  }
  report("assignments to a computed value", residue.invalidStores);
  report("branches that cannot make progress", residue.stuckBranches);
  for (const addr of opaque) unlifted.delete(addr);
  report("unlifted ESIL tokens", unlifted);
  report("unknown effects", opaque);
  if (irFn.factNotes.length) {
    astFn.factNotes = [
      ...new Set([...irFn.factNotes, ...astFn.factNotes ?? []]),
    ];
  }
  if (diagnostics.length) astFn.diagnostics = diagnostics;
  return { ...context, diagnostics, renderer };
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
    const options = analysisOptions(normalizeLanguage(this.language));
    this.client.beginInvocation?.(options);
    for (
      const ir of new IRBuilder(this.client, options.language).buildProgramIR(
        addresses,
      )
    ) {
      yield transformFunction(ir, this.client, options, hooks);
    }
  }
}
