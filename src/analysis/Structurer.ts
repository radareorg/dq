import { retainStackMoves } from "../structurer/StackSlot.ts";
import { recoverGuardedBits } from "../structurer/GuardedBit.ts";
import { threadPointerReads } from "../semantics/X86Tls.ts";
import { recoverLoopPaths } from "../structurer/LoopPaths.ts";
import { exposeGuardedReturn } from "../semantics/GuardedReturn.ts";
import {
  recoverNestedGuards,
  recoverSharedReturnGuards,
} from "../structurer/NestedGuard.ts";
import { recoverGuardedSkips } from "../structurer/GuardedSkip.ts";
import { recoverLoopCallGuards } from "../structurer/LoopCallGuard.ts";
import {
  recoverFlagDefaults,
  recoverGuardedInitializers,
} from "../structurer/GuardedInitializer.ts";
import {
  exposeStatusReturns,
  shareReturnGuard,
  shareTailCall,
} from "../structurer/SharedTailCall.ts";
import {
  recoverCountedLoops,
  recoverRetryCount,
} from "../structurer/CountedLoop.ts";
import type { ScalarSlot } from "../passes/ScalarSROA.ts";
import { recoverIndexedStackArray } from "../structurer/IndexedStackArray.ts";
import { bindPairedSelect } from "../structurer/PairedSelect.ts";
import { visitEntryReads } from "./EntryRegisters.ts";
import { removeRuntimeNoiseCalls } from "../semantics/RuntimeCalls.ts";
import {
  resolveSwiftPropertyAccessors,
  resolveSwiftStateSetters,
} from "../semantics/SwiftState.ts";
import { isInlineSyscall } from "../arch/Syscalls.ts";
// src/analysis/Structurer.ts
// -----------------------------------------------------------------------------
// Converts unstructured IR (CFG, instructions) into a high-level AST with
// structured control flow. Maps IRExpressions to AST nodes and wraps
// IRInstructions into AST statements.
// -----------------------------------------------------------------------------

import {
  captureArmComparisons,
  captureArmOrdering,
  captureArmOverflow,
} from "../semantics/ArmPredicates.ts";
import {
  localSwitchRegions,
  recoverLoopLatch,
  simplifyRegionLoops,
  structureLoopRegions,
} from "../structurer/LoopRegions.ts";
import {
  applySwiftDispatch,
  applySwiftSignature,
} from "../semantics/SwiftSignature.ts";
import { swiftDecisionTrees } from "./SwiftDecisionTree.ts";
import {
  foldSwiftSmallStringArgs,
  swiftIndirectResultRegister,
} from "../semantics/SwiftABI.ts";
import { type ReceiverLayout, receiverLayout } from "./ReceiverLayout.ts";
import { classMethodsAt } from "../semantics/CPlusPlusTypes.ts";
import {
  AssignExpression,
  instructionExprs,
  IRBasicBlock,
  type IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  type IROperand,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { functionArchitecture } from "./FunctionArchitecture.ts";
import { Radare2Interface } from "../r2/RadareInterface.ts";
import {
  AstKind,
  AstNode,
  BlockNode,
  ExprNode,
  FunctionNode,
  GotoNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  captureIntegerFlag,
  carryConsumers,
} from "../semantics/IntegerPredicates.ts";
import { containsCall, someAst } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { recoverAmd64VaList } from "../structurer/Amd64VaList.ts";
import type { FunctionType } from "../ir/IRTypes.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";
import type { LoopInfo } from "../passes/LoopRecoveryPass.ts";
import type { Snapshot } from "../passes/ReachingDefsPass.ts";

import { Logger } from "../utils/Logger.ts";
import { type AnalysisOptions, analysisOptions } from "../utils/Config.ts";
import { foldStackProtector } from "../structurer/StackProtector.ts";
import {
  nameNativeLocals,
  recoverInputBuffers,
} from "../structurer/InputBuffers.ts";
import { recoverStandardStreams } from "../semantics/StandardStreams.ts";
import { recoverUnlockedOutput } from "../semantics/UnlockedOutput.ts";
import {
  recoverSignalAction,
  recoverStackRecord,
} from "../structurer/StackRecords.ts";
import { recoverBooleanReturns } from "../structurer/BooleanReturn.ts";
import { recoverSelectorCases } from "../structurer/SelectorCases.ts";
import { recoverScaledCalls } from "../structurer/ScaledCall.ts";
import { removeForwardedLoads } from "../structurer/ForwardedLoad.ts";
import { recoverFormatWrapper } from "./FormatWrapper.ts";
import { structureDalvikExceptions } from "../semantics/DalvikExceptions.ts";

// Import extracted helper modules
import {
  AstFixup,
  CallArgRecovery,
  ExceptionSynthesizer,
  ExprMapper,
  GotoLabeler,
  IfElseSynthesizer,
  InstructionMapper,
  LocalVarMapper,
  LoopSynthesizer,
  PrologueEpilogueFilter,
  StackSlotNameMap,
  SwitchSynthesizer,
  TernarySynthesizer,
} from "../structurer/index.ts";
import { CallSiteAnalyzer } from "./CallSiteAnalyzer.ts";
import { CRecompilePass } from "./CRecompilePass.ts";
import { buildFunctionFacts, type FunctionFacts } from "./FunctionFacts.ts";
import { SimdLaneFold } from "../structurer/SimdLaneFold.ts";
import { isAbiWidthFallbackParameter } from "./TypeProvenance.ts";
import { CilStackRecovery } from "./CilStackRecovery.ts";
import { applyJvmSignature } from "./JvmStackRecovery.ts";
import {
  bindForwardedDoubles,
  functionParameterIndexForRegister,
  refineEqualityInputs,
  refineWordInputs,
} from "./FunctionParameterStorage.ts";

export interface MultiRegisterReturnSemantics {
  wordCount: (
    type: { name: string; size: number },
    wordBits: number,
  ) => number | undefined;
  combine: (parts: readonly ExprNode[]) => ExprNode | undefined;
}

export interface StructurerOptions {
  scalarSlots?: readonly ScalarSlot[];
  analysis?: AnalysisOptions;
  multiRegisterReturn?: MultiRegisterReturnSemantics;
  sourceLanguage?: string;
  structureJumps?: boolean;
}

export class Structurer {
  // Helper modules for cleaner separation of concerns
  private prologueFilter!: PrologueEpilogueFilter;
  private localVarMapper = new LocalVarMapper();
  private loopSynthesizer!: LoopSynthesizer;
  private switchSynthesizer = new SwitchSynthesizer();
  private ternarySynthesizer = new TernarySynthesizer();
  private ifElseSynthesizer = new IfElseSynthesizer();
  private gotoLabeler = new GotoLabeler();
  private exceptionSynthesizer = new ExceptionSynthesizer();
  private simdLaneFold = new SimdLaneFold();
  private astFixup = new AstFixup();
  private callArgRecovery!: CallArgRecovery;
  private exprMapper!: ExprMapper;
  private instMapper!: InstructionMapper;

  private settings!: AnalysisOptions;
  private activeArch?: ArchModel;
  private log = new Logger("Structurer");
  // flattened instruction list for the function being processed
  private currentInsts: IRInstruction[] = [];
  private currentInstructionBlocks = new Map<number, number>();
  private localVarMap = new StackSlotNameMap();
  private currentFunctionReturnStorage?: string;

  constructor(
    private r2?: Radare2Interface,
    private options: StructurerOptions = {},
  ) {}

  private get arch(): ArchModel {
    return this.activeArch ??= ArchModel.fromRadare2(this.r2);
  }

  /** Helpers cache recovered arguments and expressions for one function. */
  private beginFunction(arch: ArchModel): void {
    this.activeArch = arch;
    const r2 = this.r2;
    this.callArgRecovery = new CallArgRecovery(r2, arch);
    this.loopSynthesizer = new LoopSynthesizer(arch);
    this.exprMapper = new ExprMapper({
      instructionBlocks: this.currentInstructionBlocks,
      r2,
      currentInsts: this.currentInsts,
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => this.callArgRecovery.getArgRegisters(),
      arch,
    });
    this.instMapper = new InstructionMapper({
      options: this.settings,
      r2,
      currentInsts: this.currentInsts,
      exprMapper: this.exprMapper,
      callArgRecovery: this.callArgRecovery,
    });
  }

  /** Target ABI pointer width used by later semantic type propagation. */
  pointerBitWidth(): number {
    return this.arch.stackSlotSize() * 8;
  }

  /** Register-profile-aware return register check for later AST passes. */
  isReturnRegister(name: string): boolean {
    return this.currentFunctionReturnStorage
      ? this.arch.sameRegister(
        this.currentFunctionReturnStorage,
        name,
      )
      : this.arch.isPrimaryReturnRegister(name);
  }

  /** Register-profile-aware raw register check for later AST passes. */
  isRegister(name: string): boolean {
    return this.arch.isRegister(name);
  }

  sameRegister(left: string, right: string): boolean {
    return this.arch.sameRegister(left, right);
  }

  registerAliases(name: string): ReadonlySet<string> {
    return this.arch.aliasesOf(name);
  }

  registerBitWidth(name: string): number {
    return this.arch.registerBitWidth(name);
  }

  /**
   * Entry: build a high-level AST FunctionNode from IRFunction.
   */
  structure(
    irf: IRFunction,
    argSnapshots?: Map<number, Snapshot>,
    loops?: LoopInfo[],
    arch = functionArchitecture(irf, this.r2),
    { stackRecovered = false } = {},
  ): FunctionNode {
    this.settings = this.options.analysis ??
      analysisOptions(this.options.sourceLanguage);
    this.beginFunction(arch);
    const outputLanguage = this.settings.language;
    if (!stackRecovered) {
      if (outputLanguage === "csharp" || outputLanguage === "cs") {
        new CilStackRecovery(this.r2).apply(irf);
      } else {
        CilStackRecovery.clear(irf);
      }
    }
    const recompile = outputLanguage === "c" && this.settings.recompile
      ? new CRecompilePass(
        this.arch,
        this.callArgRecovery.retainedStackEffects,
      )
      : undefined;
    this.callArgRecovery.recompile = recompile;
    try {
      return this.buildFunction(irf, outputLanguage, argSnapshots, loops);
    } finally {
      recompile?.restore();
      this.callArgRecovery.recompile = undefined;
    }
  }

  private buildFunction(
    irf: IRFunction,
    outputLanguage: string,
    argSnapshots?: Map<number, Snapshot>,
    loops?: LoopInfo[],
  ): FunctionNode {
    // Radare2 also marks ordinary frameless functions as naked. Preserve a
    // naked function's custom frame when the body explicitly writes one.
    const arch = this.arch;
    const customFrame = irf.observableRegisters || irf.attributes.interrupt ||
      irf.attributes.naked &&
        [...irf.basicBlocks.values()].some((block) =>
          block.instructions.some((inst) =>
            inst.opcode === IROpcode.Assign &&
            instructionExprs(inst).some((expr) =>
              expr instanceof AssignExpression &&
              expr.dst instanceof RegisterExpression &&
              arch.isStackBase(expr.dst.register.name)
            )
          )
        );
    this.prologueFilter = new PrologueEpilogueFilter(
      arch,
      customFrame,
      (addr) => this.r2?.isProfileCounter?.(addr) === true,
    );
    this.currentFunctionReturnStorage = irf.returnRegister ??
      arch.returnValueRegisters()[0];

    // Build function signature
    const swift = outputLanguage === "swift";
    const sig = this.buildFunctionSignature(irf, customFrame, swift);
    const facts = this.r2?.getClassFacts?.() ?? [];
    const methods = classMethodsAt(facts, irf.addr);
    const selfLayout = receiverLayout(
      irf,
      facts,
      methods,
      this.r2,
      arch,
    );
    // Setup function node
    const blocks = Array.from(irf.basicBlocks.values());
    const start = irf.addr;
    const end = blocks.reduce((e, b) => Math.max(e, b.endAddr), start);
    const fnNode = new FunctionNode(
      [start, end],
      sig.name,
      sig,
      new BlockNode([start, end]),
    );
    if (swift) applySwiftDispatch(fnNode, irf, methods, this.r2);
    const resultSemantics = this.options.multiRegisterReturn;
    const { name, size } = sig.returnType;
    const resultWordCount = size === undefined
      ? undefined
      : resultSemantics?.wordCount({ name, size }, this.pointerBitWidth());
    // A frameless function can still have a known ABI result, including a
    // return type decoded from a Swift symbol.
    const hasKnownReturnType = sig.returnTypeSource !== "default";
    const returnsVoid = irf.attributes.interrupt ||
      (hasKnownReturnType
        ? sig.returnType.name.trim().toLowerCase() === "void"
        : customFrame);
    this.instMapper.updateContext({
      currentFunctionReturnStorage: this.currentFunctionReturnStorage,
      currentFunctionReturnsVoid: returnsVoid,
      javascriptVm: irf.javascriptVm,
      isAsyncFunction: irf.isAsync,
      multiRegisterReturn:
        resultSemantics && resultWordCount !== undefined && resultWordCount > 1
          ? {
            registerCount: resultWordCount,
            combine: resultSemantics.combine,
          }
          : undefined,
    });

    for (const local of irf.locals) {
      if (local.synthetic) {
        fnNode.body.statements.push(
          new VariableDeclNode(
            // A hoisted declaration has no executable machine address.
            // Labels must attach to the capture, not to this declaration.
            [0, 0],
            local.name,
            local.type,
          ),
        );
      }
    }
    fnNode.isAsync = irf.isAsync === true;
    fnNode.attributes = irf.attributes;
    fnNode.hasCustomFrame = customFrame;
    fnNode.summary = irf.summary;
    fnNode.callingConvention = irf.callingConvention;
    fnNode.receiver = irf.receiver;
    fnNode.isGenerator = irf.isGenerator === true;

    // Flatten instructions
    const sorted = blocks.sort((a, b) => a.addr - b.addr);
    this.currentInsts = [];
    this.currentInstructionBlocks.clear();
    for (const bb of sorted) {
      for (const inst of bb.instructions) {
        this.currentInsts.push(inst);
        this.currentInstructionBlocks.set(inst.addr, bb.addr);
      }
    }
    // Machine evidence for the result width: r2's default `int` return can be
    // widened to `int64_t` by return-value inference when the returned value
    // reads an over-typed 64-bit stack slot. The width the function actually
    // writes to the result register is authoritative — if it only ever writes
    // the 32-bit view (w0, never x0), the return is 32-bit.
    sig.returnRegisterWriteWidth = this.returnRegisterWriteWidth(
      this.currentFunctionReturnStorage,
    );
    this.logInstructions();

    // Build local var map
    this.localVarMap = this.localVarMapper.buildLocalVarMap(
      irf,
      this.arch,
    );
    if (!customFrame) {
      for (const slot of this.options.scalarSlots ?? []) {
        if (
          !slot.inferred || sig.parameters.some((p) => p.name === slot.name)
        ) continue;
        this.localVarMap.setSlot(slot, slot.name);
        fnNode.body.statements.push(
          new VariableDeclNode([0, 0], slot.name, slot.type),
        );
      }
    }
    const functionFacts = buildFunctionFacts(
      irf,
      loops || [],
      this.arch,
    );
    this.logFunctionFactDiagnostics(functionFacts);

    // Update context for helper modules
    this.updateHelperContexts(irf, sig.parameters, selfLayout, argSnapshots);

    // Keep case-local diamonds intact until their enclosing switch is
    // structured. The later AST pass can fold branch assignments safely.
    const decisions = swift ? swiftDecisionTrees(blocks, irf.addr) : [];
    // A dispatch loop can have a separate latch for each case. Recover
    // them as one loop before a flat switch splits off the shared tails.
    const structureJumps = this.options.structureJumps;
    const hasSwitch = functionFacts.switches.length > 0;
    const sharedHeader = structureJumps && hasSwitch && loops &&
      new Set(loops.map((l) => l.header)).size < loops.length;
    const regionSwitches = decisions.length > 0 ||
      functionFacts.switches.some((f) =>
        !!f.switchOp.checkedIndex && (f.requiresRegions ||
          [...f.caseBlocks.values()].some((b) =>
            [...b.successors].some((s) => f.block.successors.has(s))
          ))
      ) ||
      (swift && hasSwitch) || sharedHeader;
    const ternaryDecls = regionSwitches
      ? []
      : this.ternarySynthesizer.synthesizeFromSlots(
        this.currentInsts,
        this.localVarMap,
        this.ternaryContext(functionFacts, sig.parameters),
      );
    const ternaryConsumedAddrs = regionSwitches
      ? new Set<number>()
      : this.ternarySynthesizer.consumedInstructionAddrs();

    const recompile = this.callArgRecovery.recompile;
    recompile?.apply(
      sorted,
      ternaryConsumedAddrs,
      this.exprMapper,
      this.instMapper,
    );
    // Call argument recovery must see the same saved conditions as the
    // statements, before it tries to expand a conditional move at a call.
    const native = ["c", "cpp", "c++", "cxx"].includes(outputLanguage);
    const selectTests = new Map<IRInstruction, VariableDeclNode>();
    if (native) {
      for (const block of sorted) {
        block.instructions.forEach((inst, index) => {
          if (inst.mnemonic !== "test") return;
          const saved = this.instMapper.captureSelectTest(
            block,
            index,
            ternaryConsumedAddrs,
          );
          if (saved) selectTests.set(inst, saved);
        });
      }
    }
    const callSiteFacts = new CallSiteAnalyzer({
      ir: irf,
      sourceLanguage: this.settings.language,
      callables: this.settings.callables,
      r2: this.r2,
      currentInsts: this.currentInsts,
      localVarMap: this.localVarMap,
      exprMapper: this.exprMapper,
      callArgRecovery: this.callArgRecovery,
      argSnapshots,
      currentFunctionName: irf.name,
      currentFunctionParams: sig.parameters,
      instructionBlocks: this.currentInstructionBlocks,
      basicBlocks: irf.basicBlocks,
      consumedInstAddrs: ternaryConsumedAddrs,
    }).analyze();
    this.instMapper.updateContext({ callSiteFacts });

    // Map instructions to statements
    const entryIndex = sorted.findIndex((bb) => bb.addr === irf.addr);
    const layout = entryIndex > 0
      ? [...sorted.slice(entryIndex), ...sorted.slice(0, entryIndex)]
      : sorted;
    // A side exit can sit inside the loop's address range and share its
    // epilogue with the normal exit. Follow the CFG to retain both paths.
    const nativeRegions = native &&
      layout.length <= 64 &&
      loops?.some(
        ({ header, blocks, headerReloadsIterator, spilledCounter }) => {
          // A rotated loop may put the latch before the real entry. Flattening
          // by address executes the increment before the first iteration.
          if ([...blocks].some((addr) => addr < header)) return true;
          if (headerReloadsIterator || spilledCounter) return true;
          const exits = new Set<number>();
          for (const block of layout) {
            if (!blocks.has(block.addr)) continue;
            for (const edge of block.successors) {
              if (!blocks.has(edge.addr)) exits.add(edge.addr);
            }
          }
          // Two arms that both jump to the same header are one loop.
          // Structuring the back edges separately can strand the second
          // arm behind an unconditional loop.
          return exits.size !== 1 ||
            loops.some((other) =>
              other.header === header && other.blocks !== blocks
            );
        },
      );
    // A three-way join can end multiple nested arms at once. Use the CFG
    // when execution continues past it. Keep terminal joins on the normal
    // path so return-tail inlining can expose distinct per-arm results.
    const hasTrap = layout.some((b) =>
      b.instructions.at(-1)?.opcode === IROpcode.Trap
    );
    // A terminal call shared by multiple branches is a real continuation.
    // Keep it outside the arms, especially when cold blocks follow it.
    const exits = native && !loops?.length && layout.length <= 64 &&
        !irf.exceptionHandlers.length
      ? layout.filter((b) => !b.successors.size)
      : [];
    // Leave ordinary forward diamonds flat until prologue removal has
    // consumed conditional register saves (e.g. SysV variadic XMM spills).
    const sharedCall = exits.length === 1 && exits[0].predecessors.size >= 2 &&
      (exits[0].predecessors.size > 2 ||
        [...exits[0].predecessors].some((pred) => pred.addr > exits[0].addr)) &&
      exits[0].instructions.some((i) =>
        i.isCall() || i.tailCall || i.opcode === IROpcode.Jmp
      );
    const needsRegions = nativeRegions || sharedCall ||
      (native || swift) && hasTrap ||
      swift &&
        (loops?.length || irf.locals.some((local) => local.sourceValue) ||
          layout.some((b) =>
            (b.predecessors.size >= 3 && b.successors.size > 0) ||
            [...b.successors].some((s) => s.addr < b.addr)
          ));
    const regionBlocks = regionSwitches || (needsRegions &&
        this.settings.loops &&
        !ternaryConsumedAddrs.size && !functionFacts.switches.length)
      ? new Map<IRBasicBlock, AstNode[]>()
      : undefined;
    const chains = native && !irf.exceptionHandlers.length
      ? carryConsumers(layout, this.arch, ternaryConsumedAddrs)
      : undefined;
    const firstStatement = fnNode.body.statements.length;
    const offsets: number[] = [];
    for (let blockIndex = 0; blockIndex < layout.length; blockIndex++) {
      const bb = layout[blockIndex];
      if (swift || native) captureArmComparisons(bb, ternaryConsumedAddrs);
      const start = fnNode.body.statements.length;
      if (swift && regionSwitches) offsets.push(start);
      for (let i = 0; i < bb.instructions.length; i++) {
        const inst = bb.instructions[i];
        if (ternaryConsumedAddrs.has(inst.addr)) {
          // The condition may read locals assigned before the store.
          for (const decl of ternaryDecls) {
            if (decl.addrRange[0] === inst.addr) {
              fnNode.body.statements.push(decl);
            }
          }
          continue;
        }
        if (native && inst.opcode === IROpcode.Cmp) {
          const inLoop = loops?.some((l) => l.blocks.has(bb.addr));
          const controlsLoop = (use: IRInstruction | undefined) =>
            !!use && loops?.some((l) =>
              l.condInst === use ||
              l.extraCondInsts?.some((t) => t.inst === use)
            );
          let saved = selectTests.get(inst);
          if (!saved && inLoop && !controlsLoop(bb.instructions[i + 2])) {
            saved = this.instMapper.captureLoopTest(
              bb,
              i,
              ternaryConsumedAddrs,
            );
          }
          // Keep the predicate in scope. A loop test may move into the
          // header while its defining comparison stays in the body.
          if (
            !saved && !controlsLoop(bb.instructions.at(-1)) &&
            !loops?.some((l) => l.header === bb.addr || l.tail === bb.addr)
          ) {
            saved = this.instMapper.captureMemoryBranch(
              bb,
              i,
              ternaryConsumedAddrs,
            );
          }
          if (saved) fnNode.body.statements.push(saved);
        }
        const stmts = this.instMapper.mapInstructionStmts(inst, bb, i);
        const next = chains?.get(inst) ?? bb.instructions[i + 1];
        if (
          native && inst.setsFlags && next &&
          !ternaryConsumedAddrs.has(next.addr) &&
          !(next.opcode === IROpcode.CJmp &&
            loops?.some((l) => l.header === bb.addr || l.tail === bb.addr))
        ) {
          const flag = captureIntegerFlag(this.arch, inst, next, stmts, chains);
          if (flag) fnNode.body.statements.push(flag);
        }
        if (
          (native || swift) && inst.setsFlags &&
          !ternaryConsumedAddrs.has(inst.endAddr)
        ) {
          const saved = captureArmOverflow(bb, i, stmts);
          if (saved) fnNode.body.statements.push(saved);
        }
        if (native && inst.setsFlags && stmts.length === 1) {
          const predicate = captureArmOrdering(bb, i, stmts[0], (use) => {
            if (ternaryConsumedAddrs.has(use.addr)) return false;
            if (use.opcode === IROpcode.Cmov) return true;
            // Do not move a local predicate into a loop header outside
            // the scope in which it was defined.
            if (
              loops?.some((l) => l.header === bb.addr || l.tail === bb.addr)
            ) return false;
            const condition = this.instMapper.recoverBranchCondition(use);
            return !!condition &&
              someAst(
                condition,
                (node) =>
                  node instanceof VarRefExpr &&
                  this.arch.isFlagRegister(node.name),
              );
          });
          if (predicate) fnNode.body.statements.push(predicate);
        }
        for (const stmt of stmts) fnNode.body.statements.push(stmt);
      }
      // The region graph already carries the fallthrough edge.
      regionBlocks?.set(bb, fnNode.body.statements.slice(start));
      // Moving shared code below entry must preserve physical fallthrough.
      const last = bb.instructions.at(-1);
      const fallthrough = last?.opcode === IROpcode.CJmp
        ? last.fail
        : last && !last.isJump() && !last.isReturn()
        ? swift && bb.successors.size === 1
          ? [...bb.successors][0].addr
          : [...bb.successors].find((succ) => succ.addr === bb.endAddr)?.addr
        : undefined;
      if (
        (entryIndex > 0 || swift) && fallthrough !== undefined &&
        layout[blockIndex + 1]?.addr !== fallthrough
      ) {
        fnNode.body.statements.push(
          new GotoNode([last!.addr, last!.endAddr], fallthrough),
        );
      }
    }
    const switchContext = {
      mapOperandFn: (op: IROperand) => this.exprMapper.mapOperand(op),
    };
    const regions = regionBlocks &&
      structureLoopRegions(
        irf.addr,
        regionBlocks,
        loops ?? [],
        functionFacts.switches,
        switchContext,
        decisions,
        swift ? "swift" : structureJumps ? "portable" : undefined,
      );
    if (regions) {
      fnNode.body.statements = [
        ...fnNode.body.statements.slice(0, firstStatement),
        ...regions,
      ];
    } else {
      if (swift && regionSwitches && regionBlocks) {
        const replacements = localSwitchRegions(
          irf.addr,
          regionBlocks,
          functionFacts.switches,
          switchContext,
          decisions,
        );
        // Keep the original fallthrough statements for every untouched
        // block. Replace exact block slices, never an address interval.
        const original = fnNode.body.statements;
        const result = original.slice(0, firstStatement);
        for (const [i, block] of layout.entries()) {
          result.push(
            ...(replacements.get(block) ??
              original.slice(offsets[i], offsets[i + 1])),
          );
        }
        fnNode.body.statements = result;
      }
      // Fold NEON lane writes before they can enter a loop iterator.
      this.simdLaneFold.fold(fnNode.body.statements);

      // Leave unsupported Swift transfers explicit. A flat reconstruction
      // can invent a default or swallow a target needed by another branch.
      if (!swift) {
        this.switchSynthesizer.synthesizeSwitches(
          fnNode.body.statements,
          functionFacts.switches,
          switchContext,
        );
      }

      this.ifElseSynthesizer.synthesizeFromCfgDiamonds(
        fnNode.body.statements,
        irf,
        this.currentInsts,
        (op) => this.exprMapper.mapOperand(op),
        (branch) => this.instMapper.recoverBranchCondition(branch),
      );

      // Synthesize loops
      const loopsList = functionFacts.loops;
      this.loopSynthesizer.synthesizeLoops(
        fnNode.body.statements,
        loopsList,
        {
          currentInsts: this.currentInsts,
          localVarMap: this.localVarMap,
          mapExprFn: (expr) => this.exprMapper.mapExpr(expr),
          mapOperandFn: (op) => this.exprMapper.mapConditionOperand(op),
          mapConditionOperandFn: (branch, op) =>
            this.instMapper.mapConditionOperand(branch, op),
          mapInstructionFn: (inst) =>
            inst.sourceStatement === undefined
              ? this.instMapper.mapInstruction(inst)
              : inst.sourceStatement,
        },
      );
      // Structure loop-local forward skips while their latch marker is still
      // present. Later temporary folding may legitimately remove that marker.
      this.ifElseSynthesizer.synthesizeForwardBranchesInLoops(
        fnNode.body.statements,
        irf.javascriptVm === "hermes",
      );
    }
    if (recompile) fnNode.body.statements.unshift(...recompile.declarations);
    const cPlusPlusExceptions = /^(?:cpp|c\+\+|cxx)$/i.test(
      this.settings.language,
    );
    const dalvikExceptions = irf.callsPreserveRegisters === true &&
      irf.exceptionHandlers.length > 0;
    if (dalvikExceptions) {
      // DEX try tables name every protected range and handler exactly;
      // structure them before if/else synthesis while jumps are still
      // explicit, so handler trampolines and finally copies are visible.
      const regions = structureDalvikExceptions(
        fnNode.body.statements,
        irf.exceptionHandlers,
      );
      this.log.debug(
        `dalvik exceptions: ${regions} region(s)\n${fnNode.body.toString(0)}`,
      );
    }
    if (irf.javascriptVm === "hermes" || cPlusPlusExceptions) {
      // Exception-table ranges end immediately before their handler. Structure
      // conditional skips while the normal jump-over-handler landing marker is
      // still present; ExceptionSynthesizer deliberately consumes that marker
      // when it folds the protected and handler regions into a TryNode.
      this.ifElseSynthesizer.synthesizeForwardBranches(
        fnNode.body.statements,
        true,
      );
      this.ifElseSynthesizer.synthesizeEscapingArmBranches(
        fnNode.body.statements,
      );
      this.exceptionSynthesizer.synthesize(
        fnNode.body.statements,
        irf.exceptionHandlers,
        this.currentInsts,
        irf.javascriptVm === "hermes",
      );
    }
    // Arms that merely pick an argument-register value and jump to the
    // join are a select: drop that fallthrough jump so the arms fold into
    // `reg = c ? a : b`, which later travels into the consuming call. Other
    // arms keep their jump for return-tail duplication (Kotlin `when`
    // recovery reads the duplicated `return` arms).
    this.ifElseSynthesizer.dropSelectArmFallthroughGotos(
      fnNode.body.statements,
      (name) => arch.argumentIndex(name) >= 0,
    );
    this.astFixup.foldBranchAssignments(fnNode.body.statements, arch);
    // Drop argument setup and spill stores consumed by callsite facts, and
    // dead flag writes left over from comparison instructions.
    const calls = new Map<number, IRInstruction>();
    for (const inst of this.currentInsts) {
      if (inst.isCall()) calls.set(inst.addr, inst);
    }
    this.prologueFilter.removeCallConsumedArgAssignments(
      fnNode.body.statements,
      calls,
    );
    this.trace("removeCallConsumedArgAssignments", fnNode.body.statements);
    const consumed = new Set<number>();
    for (const fact of callSiteFacts.values()) {
      for (const addr of fact.consumedAddrs ?? []) consumed.add(addr);
    }
    this.prologueFilter.removeConsumedCallsiteStatements(
      fnNode.body.statements,
      consumed,
    );
    this.trace("removeConsumedCallsiteStatements", fnNode.body.statements);
    this.prologueFilter.removeDeadFlagAssignments(
      fnNode.body.statements,
      (name) => this.arch.isFlagRegister(name),
    );
    this.trace("removeDeadFlagAssignments", fnNode.body.statements);

    if (
      customFrame && irf.attributes.naked && !hasKnownReturnType &&
      !irf.attributes.interrupt && blocks.length === 1 &&
      this.currentInsts.at(-1)?.sourceReturn === undefined
    ) {
      this.prologueFilter.forwardFrameResult(
        fnNode.body.statements,
        this.currentFunctionReturnStorage,
      );
    }
    // Ensure local declarations exist
    const parameterNames = new Set(sig.parameters.map((param) => param.name));
    const declareLocals = (body: AstNode[], refs?: ReadonlySet<string>) =>
      this.astFixup.ensureLocalDeclarations(
        body,
        this.localVarMap,
        (name) => this.localType(name, functionFacts),
        parameterNames,
        refs,
      );
    declareLocals(fnNode.body.statements);

    this.prologueFilter.foldCallResultsIntoAssignments(
      fnNode.body.statements,
      irf.callsPreserveRegisters === true || irf.javascriptVm === "hermes",
    );
    this.trace("foldCallResultsIntoAssignments", fnNode.body.statements);
    this.prologueFilter.removeCallsConsumedByLaterExpressions(
      fnNode.body.statements,
    );
    this.trace("removeCallsConsumedByLaterExpressions", fnNode.body.statements);

    // Filter prologue/epilogue and cleanup

    if (native && !customFrame) {
      retainStackMoves(
        this.currentInsts,
        arch,
        this.callArgRecovery.retainedStackEffects,
      );
    }
    let filtered = this.prologueFilter.filter(
      fnNode.body.statements,
      returnsVoid,
      this.callArgRecovery.retainedStackEffects,
    );
    // Forward a parameter stashed in a callee-saved register (mov x19, x0)
    // into its uses before dead-code removal drops the now-unread copy.
    this.astFixup.propagateParameterCopies(
      filtered,
      this.arch,
      sig.parameters,
      calls,
    );
    if (!customFrame) {
      this.prologueFilter.fixReturnExpression(
        filtered,
        sig.returnType,
        this.currentFunctionReturnStorage,
      );
    }
    this.trace("fixReturnExpression", filtered);
    this.prologueFilter.foldReturnRegisterUses(filtered);
    this.trace("foldReturnRegisterUses", filtered);

    // Drop epilogue restores of callee-saved registers (their prologue
    // saves were filtered, leaving loads from never-written slots).
    const slotNames = new Set(this.localVarMap.values());
    this.prologueFilter.removeUnpairedSlotRestores(
      filtered,
      (name) => slotNames.has(name),
    );
    this.trace("removeUnpairedSlotRestores", filtered);
    const simplifyNative = native && !customFrame &&
      this.settings.deadCode;
    if (simplifyNative) {
      recoverStandardStreams(filtered, arch, this.currentInstructionBlocks);
    }

    // Stack ABIs need instruction temporaries folded after outgoing argument
    // stores disappear. Register ABIs also profit — reaching-def-backed
    // value recovery resolves values at call sites but leaves single-use
    // register temporaries (`x9 = this; w8 = *(x9 + 24)`) in expression
    // position — yet only in fully structured functions: with gotos in
    // play, a branch's register setup may be the only remaining witness of
    // per-path call arguments that snapshot recovery resolved from a
    // different path, and folding or sweeping it misleads.
    const joinAddrs = new Set<number>();
    for (const bb of irf.basicBlocks.values()) {
      if (bb.predecessors.size > 1) joinAddrs.add(bb.addr);
    }
    const hasJumps = (stmts: AstNode[]) =>
      someAst(
        stmts,
        (node) => node.kind === AstKind.Goto || node.kind === AstKind.Label,
      );
    const deferTemporaries = !this.callArgRecovery.usesStackArguments() &&
      hasJumps(filtered);
    if (!customFrame && !deferTemporaries) {
      this.astFixup.propagateRegisterTemporaries(
        filtered,
        this.arch,
        true,
        joinAddrs,
      );
      this.trace("propagateRegisterTemporaries", filtered);
    }

    // Name frame-object addresses via the function's sp-relative variable
    // table: `(sp + 32)` reads as `&var_20h` once a slot sits there.
    const spVariables = new Map<number, string>();
    for (const { storage, name } of irf.localVarFacts) {
      if (storage.kind === "stack" && storage.baseRole === "stack") {
        spVariables.set(storage.offset, name);
      }
    }
    if (
      !customFrame && !this.localVarMap.movingStack &&
      irf.localVarFacts.length > 0 &&
      !this.currentInsts.some((inst) => isInlineSyscall(inst, this.arch))
    ) {
      const added = this.astFixup.resolveStackAddresses(
        filtered,
        this.arch,
        irf.localVarFacts,
        this.localVarMap.frame,
      );
      if (added.size) declareLocals(filtered, added);
    }
    // Connect Swift @State getter calls to the field they read before the now
    // unread field copies are dropped by dead-code elimination. A generic
    // getter returns through the indirect-result register into a named
    // slot pair; the sp-relative table locates the second word.
    const indirectRegister = swiftIndirectResultRegister(
      this.arch,
    );
    const slotOffsets = new Map(
      Array.from(spVariables, ([offset, name]) => [name, offset]),
    );
    resolveSwiftPropertyAccessors(
      filtered,
      indirectRegister === undefined ? undefined : {
        register: indirectRegister,
        nextWord: (slot) => {
          const offset = slotOffsets.get(slot);
          return offset === undefined ? undefined : spVariables.get(
            offset + this.arch.stackSlotSize(),
          );
        },
      },
    );
    this.trace("resolveSwiftPropertyAccessors", filtered);
    // Recover implicit getter outputs before liveness can discard their ABI setup.
    const reduced = this.prologueFilter.reduceToMeaningful(filtered);
    this.trace("reduceToMeaningful", reduced);
    if (simplifyNative) {
      this.ifElseSynthesizer.recoverColdArm(reduced, irf, arch);
      this.ifElseSynthesizer.dropEmptySkips(reduced);
    }
    this.ifElseSynthesizer.synthesizeForwardBranches(
      reduced,
      irf.javascriptVm === "hermes",
    );
    this.trace("synthesizeForwardBranches", reduced);
    // Expose shared returns before tail duplication and call-result liveness.
    if (simplifyNative) {
      foldStackProtector(
        reduced,
        arch,
        this.currentInsts,
        this.currentInstructionBlocks,
      );
    }
    this.ifElseSynthesizer.synthesizeShortCircuits(reduced);
    this.trace("synthesizeShortCircuits", reduced);
    if (irf.javascriptVm === "hermes") {
      this.ifElseSynthesizer.synthesizeEscapingArmBranches(reduced);
      this.trace("synthesizeEscapingArmBranches", reduced);
    }
    const gotoInlineLimit = Math.max(
      0,
      Math.floor(this.settings.inlineGotos),
    );
    // One source-level Hermes expression commonly spans many bytecode
    // register assignments. Its terminal tails therefore need a larger
    // default budget, while an explicit user limit (especially 0) remains
    // authoritative.
    const effectiveGotoInlineLimit = irf.javascriptVm === "hermes" &&
        !this.settings.explicitInlineGotos
      ? 16
      : gotoInlineLimit;
    if (
      !irf.observableRegisters && this.settings.deadCode
    ) {
      this.prologueFilter.dropInstrumentationCounters(reduced);
    }
    const managedCode = irf.callsPreserveRegisters === true ||
      irf.javascriptVm === "hermes";
    // Each duplicated return now sits behind its own producer.
    const inlineReturns = () => {
      if (
        !this.ifElseSynthesizer.inlineReturnRegions(
          reduced,
          effectiveGotoInlineLimit,
          !managedCode,
        )
      ) return false;
      this.prologueFilter.foldReturnRegisterUses(reduced);
      this.trace("inlineReturnRegions", reduced);
      return true;
    };
    inlineReturns();
    this.ifElseSynthesizer.relocateSingleEntryTails(reduced);
    this.trace("relocateSingleEntryTails", reduced);
    // Removing terminal jumps may expose an if-arm that jumps over its
    // alternative. Duplicated tails are out of address order, so only
    // accept exact forward skips here.
    const closedBranches = simplifyNative && deferTemporaries &&
      hasJumps(reduced) &&
      this.ifElseSynthesizer.synthesizeForwardBranches(reduced, false, true);
    this.ifElseSynthesizer.inlineLoopContinueRegions(reduced);
    this.trace("inlineLoopContinueRegions", reduced);
    this.ifElseSynthesizer.dropFallthroughGotos(reduced);
    this.trace("dropFallthroughGotos", reduced);
    this.loopSynthesizer.invertSingleStatementSkips(reduced);
    this.trace("invertSingleStatementSkips", reduced);
    // Introduce call temporaries only after the branch containing each
    // use is known. A forward jump can otherwise split a declaration and
    // its test into different scopes.
    this.prologueFilter.materializeStandaloneCallResults(reduced);
    this.trace("materializeStandaloneCallResults", reduced);
    // Some producer/consumer pairs only become neighbors after CFG regions
    // are nested above. Preserve the typed call result at that final shape.
    this.prologueFilter.foldCallResultsIntoAssignments(
      reduced,
      irf.callsPreserveRegisters === true || irf.javascriptVm === "hermes",
    );
    this.trace("foldCallResultsIntoAssignments", reduced);
    // Rewrite inlined Swift @State setters to `self.field = value` from the IR,
    // after control-flow structuring so returns/gotos are already resolved.
    if (selfLayout) {
      resolveSwiftStateSetters(
        reduced,
        this.currentInsts,
        arch,
        (ref, at) =>
          this.exprMapper.atInstruction(
            at,
            () => this.exprMapper.selfFieldMemberFor(ref),
          ),
      );
    }
    if (swift) {
      foldSwiftSmallStringArgs(reduced);
      this.trace("foldSwiftSmallStringArgs", reduced);
    }
    // Drop instrumentation-counter RMW and write-only locals (callee-saved
    // spills, dead constant loads) that survived structuring. On by
    // default; disable with pdqe.deadcode=false to see raw statements.
    if (
      !irf.observableRegisters && this.settings.deadCode
    ) {
      this.prologueFilter.removeLinkRegisterSaves(reduced);
      if (
        (closedBranches ||
          deferTemporaries && simplifyNative && !containsCall(reduced)) &&
        !hasJumps(reduced)
      ) {
        this.astFixup.propagateRegisterTemporaries(
          reduced,
          arch,
          true,
          joinAddrs,
        );
      }
      // Fixed stores can look dead until the indexed read names the same array.
      if (recompile && !customFrame && !hasJumps(reduced)) {
        recoverIndexedStackArray(fnNode, irf, arch, reduced);
      }
      this.prologueFilter.eliminateDeadCode(reduced);
      if (inlineReturns()) {
        // Resolved return tails expose counter uses that were hidden by gotos.
        this.prologueFilter.dropInstrumentationCounters(reduced);
      }
      if (!customFrame) {
        this.astFixup.removeOverwrittenRegisterAssignments(
          reduced,
          arch,
          native && !irf.callsPreserveRegisters ? calls : undefined,
        );
      }
      if (!customFrame && native) {
        foldStackProtector(reduced, arch, this.currentInsts);
        this.prologueFilter.removeUnusedFrame(reduced);
      }
    }
    this.astFixup.pruneUnusedDeclarations(reduced);
    this.trace("pruneUnusedDeclarations", reduced);
    if (/^(?:c|cpp)$/.test(outputLanguage) && !irf.exceptionHandlers.length) {
      this.gotoLabeler.threadJumps(reduced, irf.basicBlocks, arch);
    }
    this.gotoLabeler.labelGotos(
      new BlockNode(fnNode.body.addrRange, reduced),
      irf.basicBlocks,
      simplifyNative
        ? (list) => {
          this.ifElseSynthesizer.synthesizeEscapingArmBranches(list, true);
          if (!irf.observableRegisters) recoverGuardedSkips(list, arch);
          this.loopSynthesizer.recoverDispatchTails(list);
        }
        : undefined,
    );
    this.trace("labelGotos", reduced);
    if (
      simplifyNative && !irf.observableRegisters && outputLanguage === "c" &&
      !irf.exceptionHandlers.length
    ) recoverGuardedBits(reduced, arch);
    if (native && !customFrame) {
      this.prologueFilter.forwardPointerCopies(
        reduced,
        new Set(
          irf.localVarFacts.filter((f) => f.storage.kind === "stack").map((f) =>
            f.name
          ),
        ),
      );
    }

    // Drop returns rendered unreachable by a preceding all-paths-return, then
    // ensure a return exists for functions that still fall through.
    this.astFixup.removeUnreachableTrailingReturns(reduced);
    this.trace("removeUnreachableTrailingReturns", reduced);
    // Ensure return statement
    if (
      !customFrame && !irf.attributes.noreturn && !irf.summary?.doesNotReturn
    ) {
      this.astFixup.ensureReturn(reduced, end, sig.returnType);
    }
    this.trace("ensureReturn", reduced);
    if (
      simplifyNative && outputLanguage === "c" && !hasJumps(reduced) &&
      !irf.observableRegisters
    ) {
      // Group common call exits before local declarations attach to their
      // first assignments and split the conditional region.
      shareTailCall(reduced, arch);
      this.astFixup.foldBranchAssignments(reduced, arch, "string");
      recoverUnlockedOutput(reduced, arch);
      recoverStackRecord(reduced, irf, arch, parameterNames, this.r2);
    }
    const bufferNames = simplifyNative
      ? recoverInputBuffers(reduced, irf, this.currentInsts, arch)
      : undefined;

    // Only untouched ABI input reads are source-level parameters. This must
    // run after call-result folding because x0/eax are also return registers.
    if (native && !customFrame) bindForwardedDoubles(irf, sig, reduced, arch);
    fnNode.body.statements = reduced;
    this.astFixup.finishDeclarations(fnNode, arch, {
      observableRegisters: !!irf.observableRegisters,
      prune: simplifyNative && !hasJumps(reduced) && !containsCall(reduced),
      stackArrays: native && !customFrame,
    });
    if (simplifyNative && !irf.callsPreserveRegisters) {
      this.prologueFilter.simplifyCallSetup(reduced, calls);
    }
    this.trace("finishDeclarations", reduced);
    if (
      !customFrame && !irf.javascriptVm && !hasJumps(reduced)
    ) {
      exposeGuardedReturn(fnNode, irf, arch, this.currentFunctionReturnStorage);
    }

    if (regions) simplifyRegionLoops(reduced);
    if (simplifyNative && !hasJumps(reduced) && !irf.observableRegisters) {
      recoverLoopLatch(reduced);
      recoverCountedLoops(fnNode);
      shareTailCall(reduced, arch);
      shareReturnGuard(reduced);
      recoverGuardedInitializers(fnNode);
      if (outputLanguage === "c") {
        removeForwardedLoads(fnNode);
        recoverLoopPaths(reduced);
        recoverScaledCalls(fnNode);
        recoverLoopCallGuards(fnNode);
        recoverNestedGuards(fnNode);
        recoverFlagDefaults(fnNode);
        recoverBooleanReturns(fnNode);
        exposeStatusReturns(reduced);
        recoverSharedReturnGuards(fnNode, this.pointerBitWidth());
        recoverSelectorCases(reduced);
        recoverFormatWrapper(fnNode, irf.addr, this.r2);
        if (
          !irf.attributes.variadic && !irf.attributes.interrupt &&
          !containsCall(reduced)
        ) {
          refineEqualityInputs(fnNode.signature, reduced, arch);
        }
      }
    } else if (
      simplifyNative && !irf.observableRegisters && outputLanguage === "c"
    ) {
      // Labels are explicit now. Unrelated jumps outside a label-free
      // return suffix do not prevent sharing it.
      shareReturnGuard(reduced);
    }
    if (native) {
      this.astFixup.materializeIndirectResults(
        reduced,
        sig.parameters.map((p) => p.name),
      );
    }
    // Runtime noise is a display choice. Keep the calls through all CFG,
    // branch, loop and return recovery, including calls inside guarded arms.
    if (!customFrame && this.settings.elideArc) {
      removeRuntimeNoiseCalls(reduced);
      // A projected State getter can leave a copy of the String's high
      // word alive solely for a bridge release until this point.
      if (
        swift && selfLayout?.aliases && this.settings.deadCode &&
        !hasJumps(reduced)
      ) {
        this.prologueFilter.eliminateDeadCode(reduced);
      }
    }
    if (simplifyNative) {
      if (!irf.observableRegisters && outputLanguage === "c") {
        recoverAmd64VaList(fnNode, irf, this.currentInsts, arch);
        if (this.r2) {
          recoverSignalAction(reduced, irf, this.currentInsts, this.r2);
        }
      }
      nameNativeLocals(fnNode, bufferNames, this.r2, {
        arch,
        calls,
        cpp: outputLanguage !== "c",
      });
    }
    if (simplifyNative && outputLanguage === "c" && returnsVoid) {
      if (hasKnownReturnType && sig.returnType.name === "void") {
        this.astFixup.splitVoidTailCalls(reduced);
      }
      this.astFixup.omitFinalVoidReturn(reduced);
      if (!irf.observableRegisters) recoverRetryCount(fnNode);
    }
    if (native) bindPairedSelect(fnNode, irf);

    const managedReturn = CilStackRecovery.returnDiamond(irf);
    if (managedReturn) fnNode.body.statements = [managedReturn];
    return fnNode;
  }

  private localType(name: string, facts: FunctionFacts): TypeInfo | undefined {
    const fact = facts.localVars.find((candidate) => candidate.name === name);
    if (!fact) return undefined;
    const storage = fact.storage;
    if (fact.type?.isPointer && storage.kind === "stack") {
      // Argument setup can give a narrow spill the next callee's pointer
      // type. A slot written only as a 32-bit word cannot hold a 64-bit pointer.
      const widths = new Set<number>();
      for (const inst of this.currentInsts) {
        const dst = inst.expr instanceof AssignExpression
          ? inst.expr.dst
          : undefined;
        if (!(dst instanceof MemoryExpression)) continue;
        const mr = dst.memref;
        if (
          mr.index || mr.offset !== storage.offset ||
          !this.arch.sameRegister(mr.base?.name, storage.base)
        ) continue;
        if (dst.integer?.bits === 8) return new TypeInfo("char", 8);
        widths.add(dst.integer?.bits ?? 0);
      }
      if (
        widths.size === 1 && widths.has(32) && this.pointerBitWidth() === 64
      ) {
        return TypeInfo.integer(32);
      }
    }
    return fact.type;
  }

  /**
   * Widest write to the ABI result register (or its width aliases) across the
   * function body, in bits. `undefined` when the result register is unknown or
   * never written directly — callers then fall back to inference. A function
   * that only ever writes the 32-bit view (`w0`) returns a 32-bit value even
   * when a returned stack slot was over-typed as 64-bit.
   */
  private returnRegisterWriteWidth(retReg?: string): number | undefined {
    if (!retReg) return undefined;
    const arch = this.arch;
    let width: number | undefined;
    for (const inst of this.currentInsts) {
      for (const effect of instructionExprs(inst)) {
        if (!(effect instanceof AssignExpression)) continue;
        const dst = effect.dst;
        if (!(dst instanceof RegisterExpression)) continue;
        if (!arch.sameRegister(dst.register.name, retReg)) continue;
        const w = arch.registerBitWidth(dst.register.name);
        if (typeof w === "number" && w > 0) {
          width = width === undefined ? w : Math.max(width, w);
        }
      }
    }
    return width;
  }

  private buildFunctionSignature(
    irf: IRFunction,
    customFrame: boolean,
    swift: boolean,
  ): FunctionType {
    const sig: FunctionType = {
      name: irf.name,
      // int32 here is only the display default for functions r2 has no
      // return type for; a real r2 type is never overwritten downstream.
      returnType: irf.returnType ??
        (irf.attributes.interrupt
          ? new TypeInfo("void", 0)
          : TypeInfo.integer(32)),
      parameters: irf.args.map((arg) => ({
        name: arg.name,
        type: arg.type,
        storage: arg.ref,
        weakType: this.isAbiWidthParameter(arg),
      })),
    };
    sig.returnTypeSource =
      irf.discardedResult && irf.returnType?.name === "void"
        ? "discarded"
        : irf.returnType
        ? "r2"
        : "default";
    if (
      this.settings.language === "java" || this.settings.language === "kotlin"
    ) {
      const isStatic = this.r2?.getJavaStaticAt?.(irf.addr);
      if (
        isStatic !== undefined &&
        applyJvmSignature(sig, this.r2?.getJavaMethodAt?.(irf.addr), isStatic)
      ) return sig;
    }

    if (
      this.settings.language === "c" && !customFrame &&
      (!irf.returnType || sig.returnTypeSource === "discarded") &&
      !irf.attributes.interrupt && !irf.attributes.variadic &&
      !irf.observableRegisters
    ) {
      refineWordInputs(irf, sig, this.arch);
    }
    applySwiftSignature(sig, irf, swift, this.arch, this.r2);
    // Canonical signature for main
    if (this.isMainName(irf.name) && !customFrame) {
      const sizes = this.r2?.getBaseTypeSizes?.();
      const argc = typeInfoFromCType("int", sizes);
      const argv = typeInfoFromCType("char **", sizes, this.pointerBitWidth());
      if (argc && argv) {
        sig.parameters = [
          { name: "argc", type: argc },
          { name: "argv", type: argv },
        ];
      }
    }

    return sig;
  }

  /** r2's `argN: int{register-width}_t` is an ABI display guess, not a fact. */
  private isAbiWidthParameter(arg: { name: string; type: TypeInfo }): boolean {
    return isAbiWidthFallbackParameter(
      arg,
      (name) => this.arch.registerBitWidth(name),
    );
  }

  private isMainName(name: string): boolean {
    return name === "main" || /^(?:sym\.|dbg\.)?main$/.test(name);
  }

  private logInstructions(): void {
    try {
      this.log.info(
        `flattened instructions: ${
          this.currentInsts
            .map((i) => `[0x${i.addr.toString(16)}] ${i.toString()}`)
            .join(" | ")
        }`,
      );
    } catch (e) {
      this.log.debug("suppressed: " + e);
    }
  }

  /** Debug-level dump of the statement list after a structuring stage. */
  private trace(stage: string, stmts: AstNode[]): void {
    if (!this.log.debugEnabled()) return;
    this.log.debug(
      `stage ${stage}: ${stmts.map((s) => s.toString()).join(" | ")}`,
    );
  }

  private updateHelperContexts(
    irf: IRFunction,
    currentFunctionParams: FunctionType["parameters"],
    layout: ReceiverLayout | undefined,
    argSnapshots?: Map<number, Snapshot>,
  ): void {
    this.exprMapper.updateContext({
      sourceRegisters: irf.sourceRegisters,
      currentInsts: this.currentInsts,
      threadPointerReads:
        !irf.observableRegisters && !irf.attributes.interrupt &&
          ["c", "cpp", "c++", "cxx"].includes(this.settings.language)
          ? threadPointerReads(this.currentInsts, this.r2)
          : undefined,
      preserveStackMemory: this.currentInsts.some((inst) =>
        isInlineSyscall(inst, this.arch)
      ),
      localVarMap: this.localVarMap,
      currentFunctionParams,
      receiverLayout: layout,
      currentInstruction: undefined,
      receiverInputs: layout
        ? visitEntryReads(irf, this.arch, [layout.register])
        : undefined,
      localVarFacts: irf.localVarFacts,
      addressSnapshots: this.settings.language === "c"
        ? argSnapshots
        : undefined,
    });
    this.instMapper.updateContext({
      currentInsts: this.currentInsts,
      instructionBlocks: this.currentInstructionBlocks,
      basicBlocks: irf.basicBlocks,
      functionEntry: irf.addr,
      argSnapshots,
      currentFunctionParams,
      javascriptVm: irf.javascriptVm,
      isAsyncFunction: irf.isAsync,
    });
  }

  private logFunctionFactDiagnostics(facts: FunctionFacts): void {
    for (const diagnostic of facts.diagnostics) {
      const addr = diagnostic.addr !== undefined
        ? ` @0x${diagnostic.addr.toString(16)}`
        : "";
      this.log.debug(
        `${diagnostic.phase}${addr}: ${diagnostic.message}`,
      );
    }
  }

  private ternaryContext(
    facts: FunctionFacts,
    params: FunctionType["parameters"],
  ) {
    const arch = this.arch;
    return {
      arch,
      localType: this.callArgRecovery.recompile
        ? (name: string) => this.localType(name, facts)
        : undefined,
      mapExprFn: (expr: IRExpression) => this.exprMapper.mapExpr(expr),
      mapOperandFn: (op: IROperand) => this.exprMapper.mapConditionOperand(op),
      getArgumentIndex: (regName: string) => {
        const index = functionParameterIndexForRegister(
          params,
          regName,
          arch,
        );
        if (index >= 0) return index;
        const hasExplicitStorage = params.some((parameter) =>
          parameter.storage
        );
        return hasExplicitStorage ? -1 : this.arch.argumentIndex(regName);
      },
      getArgumentName: (index: number) => params[index]?.name,
      pointerSizeForRegister: (regName: string) =>
        this.arch.pointerSizeForRegister(regName),
    };
  }
}
