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
  simplifyRegionLoops,
  structureLoopRegions,
} from "../structurer/LoopRegions.ts";
import { swiftCallableType } from "../semantics/SwiftFunctionTypes.ts";
import { swiftDecisionTrees } from "./SwiftDecisionTree.ts";
import {
  swiftIndirectResultRegister,
  swiftParameterParts,
} from "../semantics/SwiftABI.ts";
import { swiftSymbolInfo } from "../semantics/SwiftDemangler.ts";
import { applySharedSwiftMethodTypes } from "../semantics/SwiftVTable.ts";
import {
  classMethodsAt,
  type CPlusPlusClassFact,
} from "../semantics/CPlusPlusTypes.ts";
import { swiftStringTypeInfo } from "../semantics/SwiftTypes.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionExprs,
  IRBasicBlock,
  type IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  MemoryExpression,
  RegisterExpression,
  temporaryRegisters,
} from "../ir/IR.ts";
import { Radare2Interface } from "../r2/RadareInterface.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  MemberAccessExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  containsCall,
  someAst,
} from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { FunctionType, TypeKind } from "../ir/IRTypes.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";
import {
  decodeFunctionSignature,
  isSwiftVoidClosureMangledName,
  swiftTypeNameFromMangled,
} from "../semantics/SwiftMangling.ts";
import type { LoopInfo } from "../passes/LoopRecoveryPass.ts";
import type { Snapshot } from "../passes/ReachingDefsPass.ts";

import { Logger } from "../utils/Logger.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { foldStackProtector } from "../structurer/StackProtector.ts";
import {
  nameInputBuffers,
  recoverInputBuffers,
} from "../structurer/InputBuffers.ts";
import { recoverStackArrays } from "../structurer/StackArrays.ts";
import { recoverStandardStreams } from "../semantics/StandardStreams.ts";
import { structureDalvikExceptions } from "../semantics/DalvikExceptions.ts";

// Import extracted helper modules
import {
  AstFixup,
  CallArgRecovery,
  CallSiteFact,
  ControlFlowSynthesizer,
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
import { CallRecoveryPass } from "./CallRecoveryPass.ts";
import { CRecompilePass } from "./CRecompilePass.ts";
import { buildFunctionFacts, type FunctionFacts } from "./FunctionFacts.ts";
import { SimdLaneFold } from "../structurer/SimdLaneFold.ts";
import { isAbiWidthFallbackParameter } from "./TypeProvenance.ts";
import { CilStackRecovery } from "./CilStackRecovery.ts";
import {
  functionParameterForRegister,
  functionParameterIndexForRegister,
  type LocatedFunctionParameter,
} from "./FunctionParameterStorage.ts";

export interface MultiRegisterReturnSemantics {
  wordCount: (
    type: { name: string; size: number },
    wordBits: number,
  ) => number | undefined;
  combine: (parts: readonly ExprNode[]) => ExprNode | undefined;
}

export interface StructurerOptions {
  multiRegisterReturn?: MultiRegisterReturnSemantics;
  sourceLanguage?: string;
}

export class Structurer {
  // Helper modules for cleaner separation of concerns
  private cfSynthesizer: ControlFlowSynthesizer;
  private prologueFilter: PrologueEpilogueFilter;
  private localVarMapper = new LocalVarMapper();
  private loopSynthesizer: LoopSynthesizer;
  private switchSynthesizer = new SwitchSynthesizer();
  private ternarySynthesizer = new TernarySynthesizer();
  private ifElseSynthesizer = new IfElseSynthesizer();
  private gotoLabeler = new GotoLabeler();
  private exceptionSynthesizer = new ExceptionSynthesizer();
  private simdLaneFold = new SimdLaneFold();
  private astFixup = new AstFixup();
  private callArgRecovery: CallArgRecovery;
  private exprMapper: ExprMapper;
  private instMapper: InstructionMapper;

  private r2?: Radare2Interface;
  private log = new Logger("Structurer");
  // flattened instruction list for the function being processed
  private currentInsts: IRInstruction[] = [];
  private currentInstructionBlocks = new Map<number, number>();
  private currentBasicBlocks = new Map<number, IRBasicBlock>();
  private localVarMap = new StackSlotNameMap();
  private callSiteFacts = new Map<number, CallSiteFact>();
  private argSnapshots?: Map<number, Snapshot>;
  private currentFunctionReturnStorage?: string;

  constructor(
    r2?: Radare2Interface,
    private options: StructurerOptions = {},
  ) {
    this.r2 = r2;
    this.callArgRecovery = new CallArgRecovery(r2);
    const arch = this.callArgRecovery.archModel();
    this.cfSynthesizer = new ControlFlowSynthesizer(arch);
    this.prologueFilter = new PrologueEpilogueFilter(arch);
    this.loopSynthesizer = new LoopSynthesizer(arch);
    this.exprMapper = new ExprMapper({
      r2,
      currentInsts: this.currentInsts,
      localVarMap: new StackSlotNameMap(),
      getArgRegisters: () => this.callArgRecovery.getArgRegisters(),
      arch,
    });
    this.instMapper = new InstructionMapper({
      r2,
      currentInsts: this.currentInsts,
      exprMapper: this.exprMapper,
      callArgRecovery: this.callArgRecovery,
    });
  }

  /** Target ABI pointer width used by later semantic type propagation. */
  pointerBitWidth(): number {
    return this.callArgRecovery.archModel().stackSlotSize() * 8;
  }

  /** Register-profile-aware return register check for later AST passes. */
  isReturnRegister(name: string): boolean {
    return this.currentFunctionReturnStorage
      ? this.callArgRecovery.sameRegister(
        this.currentFunctionReturnStorage,
        name,
      )
      : this.callArgRecovery.isPrimaryReturnRegister(name);
  }

  /** Register-profile-aware raw register check for later AST passes. */
  isRegister(name: string): boolean {
    return this.callArgRecovery.archModel().isRegister(name);
  }

  sameRegister(left: string, right: string): boolean {
    return this.callArgRecovery.sameRegister(left, right);
  }

  registerAliases(name: string): ReadonlySet<string> {
    return this.callArgRecovery.archModel().aliasesOf(name);
  }

  registerBitWidth(name: string): number {
    return this.callArgRecovery.archModel().registerBitWidth(name);
  }

  /**
   * Entry: build a high-level AST FunctionNode from IRFunction.
   */
  structure(
    irf: IRFunction,
    argSnapshots?: Map<number, Snapshot>,
    loops?: LoopInfo[],
  ): FunctionNode {
    const outputLanguage = (this.options.sourceLanguage ||
      GlobalConfig.getString("lang") || "C").toLowerCase();
    const recompile =
      outputLanguage === "c" && GlobalConfig.getBoolean("recompile")
        ? new CRecompilePass()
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
    const arch = this.callArgRecovery.archModel();
    const customFrame = irf.attributes.interrupt || irf.attributes.naked &&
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
      this.callArgRecovery.archModel(),
      customFrame,
    );
    this.callArgRecovery.archModel().setTemporaryRegisters(
      temporaryRegisters(irf),
    );
    // Argument/return registers of THIS function's calling convention
    // (afcrj), not the drpj default-convention aliases.
    this.currentBasicBlocks = irf.basicBlocks;
    const cc = (this.r2 as any)?.getCallConventionRegs?.(irf.addr);
    this.currentFunctionReturnStorage = irf.returnRegister ?? cc?.ret;
    if (cc) {
      this.callArgRecovery.archModel().applyCallingConvention(
        cc.args || [],
        cc.ret,
        cc.self,
        cc.rets,
      );
    }
    if (
      cc && Array.isArray(cc.args) && cc.args.length === 0 &&
      (irf.callingConvention?.name.startsWith("dyncc:") ||
        this.callArgRecovery.usesStackArguments())
    ) {
      // Explicit dynamic slots and stack conventions override profile defaults.
      this.callArgRecovery.archModel().clearArgumentRegisters();
    }

    // Build function signature
    const swift = outputLanguage === "swift";
    const sig = this.buildFunctionSignature(irf, customFrame, swift);
    const facts = this.r2?.getClassFacts?.() ?? [];
    const methods = classMethodsAt(facts, irf.addr);
    if (swift && irf.sharedSwiftMethod) {
      applySharedSwiftMethodTypes(
        sig,
        this.r2?.getMangledNames?.(irf.addr) ?? [],
        methods,
      );
    }
    const selfFields = irf.sharedSwiftMethod
      ? undefined
      : this.selfClassFieldsFor(irf.addr, facts, methods);
    const unnamed = swift &&
      (irf.sharedSwiftMethod || !this.r2?.getMangledName?.(irf.addr));
    const generatedName = /^(?:sym\.)?(?:func|fcn)\.(?:0x)?[0-9a-f]+$/i.test(
      irf.name,
    );
    const vtable = unnamed
      ? methods.map((m) => m.method).filter((m) => m.swiftSlot)
      : [];
    // A loader-generated method flag may describe just one of several
    // roles. Use a valid address-based identifier and retain every slot.
    const generatedMethod = vtable.length > 0 &&
      (generatedName ||
        vtable.some((m) =>
          m.flagName === irf.name &&
          (irf.sharedSwiftMethod ||
            /^(?:func\.[a-f\d]+|\w+\.\d+)$/i.test(m.name))
        ));
    if (generatedMethod) {
      sig.name = "func_" + irf.addr.toString(16);
      if (!irf.sharedSwiftMethod && vtable[0].isStatic && vtable[0].owner) {
        sig.memberOf = vtable[0].owner;
        sig.name = sig.memberOf + "." + sig.name;
        sig.isStaticMember = true;
      }
    }
    // An imported requirement can identify a stripped implementation.
    // Keep user names and existing Swift symbols authoritative.
    const stripped = unnamed && !vtable.length && generatedName;
    const witnesses = stripped
      ? this.r2?.getSwiftWitnesses?.(irf.addr) ?? []
      : [];
    const slots = stripped
      ? this.r2?.getSwiftProtocolSlots?.(irf.addr) ?? []
      : [];
    const conditional = witnesses.some((w) => w.conditional);
    if (witnesses.length === 1 && !conditional) {
      const { owner, member, requirement } = witnesses[0];
      sig.name = owner + "." + member;
      sig.memberOf = owner;
      sig.isStaticMember = requirement.isStatic;
    } else if (witnesses.length || slots.length) {
      // Match the identifier used by forwarding calls to a shared target.
      sig.name = "func_" + irf.addr.toString(16);
    }
    const result = witnesses[0]?.requirement.result;
    if (
      !conditional && sig.returnTypeSource === "default" && result &&
      witnesses.every((w) => w.requirement.result === result)
    ) {
      const ret = result === "()"
        ? new TypeInfo("Void", 0)
        : swiftScalarTypeInfo(result);
      if (ret) {
        sig.returnType = ret;
        sig.returnTypeSource = "swift-mangled";
      }
    }
    (this as any).currentFunctionName = irf.name;
    (this as any).currentFunctionParams = sig.parameters;
    const resultSemantics = this.options.multiRegisterReturn;
    const resultWordCount = resultSemantics?.wordCount(
      sig.returnType as any,
      this.pointerBitWidth(),
    );
    // A frameless function can still have a known ABI result, including a
    // return type decoded from a Swift symbol.
    const hasKnownReturnType = sig.returnTypeSource !== "default";
    const returnsVoid = irf.attributes.interrupt ||
      (hasKnownReturnType
        ? sig.returnType.name.trim().toLowerCase() === "void"
        : customFrame);
    this.instMapper.updateContext({
      currentFunctionReturnStorage: irf.returnRegister ?? cc?.ret,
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
    for (const local of irf.locals) {
      if (local.synthetic) {
        fnNode.body.statements.push(
          new VariableDeclNode(
            // A hoisted declaration has no executable machine address.
            // Labels must attach to the capture, not to this declaration.
            [0, 0],
            local.name,
            local.type as any,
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
    if (swift) {
      if (generatedMethod) {
        fnNode.swiftVTableSlots = vtable.map((m) =>
          m.owner + "[" + m.swiftSlot + "]" +
          (m.swiftOverride ? " overrides " + m.swiftOverride : "")
        ).sort();
      }
      const names = this.r2?.getMangledNames?.(irf.addr);
      if (names && names.length > 1) fnNode.symbolAliases = names;
      if (witnesses.length) {
        fnNode.swiftWitnesses = witnesses.map((w) =>
          w.owner + " : " + w.requirement.path.join(".") +
          (w.conditional ? " [conditional]" : "") +
          (w.retroactive ? " [retroactive]" : "")
        );
      } else if (slots.length) {
        fnNode.swiftWitnesses = slots.map((s) =>
          s.owner + " : " + s.protocol + " [slot " + s.slot + ", " +
          (s.instance ? "instance " : "static ") + (s.async ? "async " : "") +
          s.kind + "]" + (s.conditional ? " [conditional]" : "") +
          (s.retroactive ? " [retroactive]" : "")
        );
      }
    }
    if (outputLanguage === "csharp" || outputLanguage === "cs") {
      new CilStackRecovery(this.r2).apply(irf);
    }
    this.logInstructions();

    // Build local var map
    this.localVarMap = this.localVarMapper.buildLocalVarMap(
      irf,
      this.callArgRecovery.archModel(),
    );
    const functionFacts = buildFunctionFacts(
      irf,
      loops || [],
      this.callArgRecovery.archModel(),
    );
    this.logFunctionFactDiagnostics(functionFacts);

    // Update context for helper modules
    this.updateHelperContexts(irf, selfFields, argSnapshots, loops);

    // Keep case-local diamonds intact until their enclosing switch is
    // structured. The later AST pass can fold branch assignments safely.
    const decisions = swift ? swiftDecisionTrees(blocks) : [];
    const swiftSwitches = swift &&
      (functionFacts.switches.length > 0 || decisions.length > 0);
    const ternaryDecls = swiftSwitches
      ? []
      : this.ternarySynthesizer.synthesizeFromSlots(
        this.currentInsts,
        this.localVarMap,
        this.ternaryContext(functionFacts),
      );
    const ternaryConsumedAddrs = swiftSwitches
      ? new Set<number>()
      : this.ternarySynthesizer.consumedInstructionAddrs();

    const recompile = this.callArgRecovery.recompile;
    recompile?.apply(
      sorted,
      ternaryConsumedAddrs,
      this.exprMapper,
      this.instMapper,
    );
    this.instMapper.updateContext({
      callSiteFacts: this.buildCallSiteFacts(ternaryConsumedAddrs),
    });

    // Map instructions to statements
    const entryIndex = sorted.findIndex((bb) => bb.addr === irf.addr);
    const layout = entryIndex > 0
      ? [...sorted.slice(entryIndex), ...sorted.slice(0, entryIndex)]
      : sorted;
    // A side exit can sit inside the loop's address range and share its
    // epilogue with the normal exit. Follow the CFG to retain both paths.
    const native = ["c", "cpp", "c++"].includes(outputLanguage);
    const nativeRegions = native &&
      layout.length <= 64 &&
      loops?.some(({ blocks, headerReloadsIterator }) => {
        if (headerReloadsIterator) return true;
        const exits = new Set<number>();
        for (const block of layout) {
          if (!blocks.has(block.addr)) continue;
          for (const edge of block.successors) {
            if (!blocks.has(edge.addr)) exits.add(edge.addr);
          }
        }
        return exits.size > 1;
      });
    // A three-way join can end multiple nested arms at once. Use the CFG
    // when execution continues past it. Keep terminal joins on the normal
    // path so return-tail inlining can expose distinct per-arm results.
    const hasTrap = layout.some((b) =>
      b.instructions.at(-1)?.opcode === IROpcode.Trap
    );
    const needsRegions = nativeRegions || (native || swift) && hasTrap ||
      swift &&
        (loops?.length || irf.locals.some((local) => local.sourceValue) ||
          layout.some((b) =>
            (b.predecessors.size >= 3 && b.successors.size > 0) ||
            [...b.successors].some((s) => s.addr < b.addr)
          ));
    const regionBlocks = swiftSwitches || (needsRegions &&
        GlobalConfig.getBoolean("analysis.loops") !== false &&
        !ternaryConsumedAddrs.size && !functionFacts.switches.length)
      ? new Map<IRBasicBlock, AstNode[]>()
      : undefined;
    const firstStatement = fnNode.body.statements.length;
    const offsets: number[] = [];
    for (let blockIndex = 0; blockIndex < layout.length; blockIndex++) {
      const bb = layout[blockIndex];
      if (swift || native) captureArmComparisons(bb, ternaryConsumedAddrs);
      const start = fnNode.body.statements.length;
      if (swiftSwitches) offsets.push(start);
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
        const stmts = this.instMapper.mapInstructionStmts(inst, bb, i);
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
                  this.callArgRecovery.isFlagRegister(node.name),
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
      );
    if (regions) {
      fnNode.body.statements = [
        ...fnNode.body.statements.slice(0, firstStatement),
        ...regions,
      ];
    } else {
      if (swiftSwitches && regionBlocks) {
        const replacements = localSwitchRegions(
          irf.addr,
          regionBlocks,
          functionFacts.switches,
          switchContext,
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
          mapOperandFn: (op) => this.mapConditionOperand(op),
          mapConditionOperandFn: (branch, op) =>
            this.instMapper.mapConditionOperand(branch, op),
          mapInstructionFn: (inst) =>
            (inst as any).cilStatement ?? this.instMapper.mapInstruction(inst),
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
      this.options.sourceLanguage || "",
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
    this.prologueFilter.removeCallConsumedArgAssignments(
      fnNode.body.statements,
      (name) => this.callArgRecovery.getArgumentIndex(name),
    );
    this.trace("removeCallConsumedArgAssignments", fnNode.body.statements);
    this.prologueFilter.removeConsumedCallsiteStatements(
      fnNode.body.statements,
      this.factConsumedAddrs(),
    );
    this.trace("removeConsumedCallsiteStatements", fnNode.body.statements);
    this.prologueFilter.removeDeadFlagAssignments(
      fnNode.body.statements,
      (name) => this.callArgRecovery.isFlagRegister(name),
    );
    this.trace("removeDeadFlagAssignments", fnNode.body.statements);

    // Ensure local declarations exist
    this.astFixup.ensureLocalDeclarations(
      fnNode.body.statements,
      this.localVarMap,
      (name) => this.localType(name, functionFacts),
      new Set(sig.parameters.map((param) => param.name)),
    );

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

    let filtered = this.prologueFilter.filter(
      fnNode.body.statements,
      returnsVoid,
    );
    // Forward a parameter stashed in a callee-saved register (mov x19, x0)
    // into its uses before dead-code removal drops the now-unread copy.
    this.astFixup.propagateParameterCopies(
      filtered,
      this.callArgRecovery.archModel(),
      sig.parameters,
    );
    this.prologueFilter.removeRedundantArgAssignments(filtered);
    this.trace("removeRedundantArgAssignments", filtered);
    this.prologueFilter.removeNumericArgAssignments(filtered);
    this.trace("removeNumericArgAssignments", filtered);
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
    this.prologueFilter.removeCallsConsumedByReturn(filtered);
    this.trace("removeCallsConsumedByReturn", filtered);

    // Drop epilogue restores of callee-saved registers (their prologue
    // saves were filtered, leaving loads from never-written slots).
    const slotNames = new Set(this.localVarMap.values());
    this.prologueFilter.removeUnpairedSlotRestores(
      filtered,
      (name) => slotNames.has(name),
    );
    this.trace("removeUnpairedSlotRestores", filtered);
    const simplifyNative = native && !customFrame &&
      GlobalConfig.getBoolean("deadcode") !== false;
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
        this.callArgRecovery.archModel(),
        true,
        joinAddrs,
      );
      this.trace("propagateRegisterTemporaries", filtered);
    }

    // Name frame-object addresses via the function's sp-relative variable
    // table: `(sp + 32)` reads as `&var_20h` once a slot sits there.
    const spVariables = new Map<number, string>();
    try {
      for (
        const variable of (this.r2 as any)?.getFunctionVars?.(irf.addr) ?? []
      ) {
        const ref = (variable as any)?.ref;
        if (
          ref && typeof ref === "object" &&
          this.callArgRecovery.archModel().isStackPointer(ref.base) &&
          typeof ref.offset === "number" &&
          typeof (variable as any).name === "string"
        ) {
          spVariables.set(ref.offset, (variable as any).name);
        }
      }
    } catch (_) {
      // Variable facts are an enhancement; their absence changes nothing.
    }
    if (
      !customFrame && spVariables.size > 0 &&
      !this.currentInsts.some((inst) =>
        isInlineSyscall(inst, this.callArgRecovery.archModel())
      )
    ) {
      this.astFixup.resolveStackAddresses(
        filtered,
        (name) => this.callArgRecovery.archModel().isStackPointer(name),
        (offset) => spVariables.get(offset),
      );
      this.astFixup.ensureLocalDeclarations(
        filtered,
        this.localVarMap,
        (name) => this.localType(name, functionFacts),
        new Set(sig.parameters.map((param) => param.name)),
      );
    }
    // Connect Swift @State getter calls to the field they read before the now
    // unread field copies are dropped by dead-code elimination. A generic
    // getter returns through the indirect-result register into a named
    // slot pair; the sp-relative table locates the second word.
    const indirectRegister = swiftIndirectResultRegister(
      this.callArgRecovery.archModel(),
    );
    const slotOffsets = new Map(
      Array.from(spVariables, ([offset, name]) => [name, offset]),
    );
    this.astFixup.resolveSwiftPropertyAccessors(
      filtered,
      indirectRegister === undefined ? undefined : {
        register: indirectRegister,
        nextWord: (slot) => {
          const offset = slotOffsets.get(slot);
          return offset === undefined ? undefined : spVariables.get(
            offset + this.callArgRecovery.archModel().stackSlotSize(),
          );
        },
      },
    );
    this.trace("resolveSwiftPropertyAccessors", filtered);
    // Recover implicit getter outputs before liveness can discard their ABI setup.
    const reduced = this.prologueFilter.reduceToMeaningful(filtered);
    this.trace("reduceToMeaningful", reduced);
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
      Math.floor(GlobalConfig.getNumber("inline.gotos") ?? 5),
    );
    // One source-level Hermes expression commonly spans many bytecode
    // register assignments. Its terminal tails therefore need a larger
    // default budget, while an explicit user limit (especially 0) remains
    // authoritative.
    const effectiveGotoInlineLimit = irf.javascriptVm === "hermes" &&
        !GlobalConfig.isExplicit("inline.gotos")
      ? 16
      : gotoInlineLimit;
    if (GlobalConfig.getBoolean("deadcode") !== false) {
      this.prologueFilter.dropInstrumentationCounters(reduced);
    }
    const managedCode = irf.callsPreserveRegisters === true ||
      irf.javascriptVm === "hermes";
    if (
      this.ifElseSynthesizer.inlineReturnRegions(
        reduced,
        effectiveGotoInlineLimit,
        !managedCode,
      )
    ) {
      // Each duplicated `return rax` now sits behind its own producer.
      this.prologueFilter.foldReturnRegisterUses(reduced);
      this.trace("inlineReturnRegions", reduced);
      this.prologueFilter.removeCallsConsumedByReturn(reduced);
    }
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
    if (selfFields) {
      this.resolveSwiftStateSetters(reduced);
    }
    if (swift) {
      this.astFixup.foldSwiftSmallStringArgs(reduced);
      this.trace("foldSwiftSmallStringArgs", reduced);
    }
    // Drop instrumentation-counter RMW and write-only locals (callee-saved
    // spills, dead constant loads) that survived structuring. On by
    // default; disable with pdqe.deadcode=false to see raw statements.
    if (GlobalConfig.getBoolean("deadcode") !== false) {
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
      // Liveness must see the low-word read in e.g. rax = signext(eax)
      // before it considers dropping the preceding write to rax.
      if (recompile && arch.isRegister("rax")) {
        this.astFixup.canonicalizeRegisterWidths(reduced, arch);
      }
      this.prologueFilter.eliminateDeadCode(reduced);
      if (
        this.ifElseSynthesizer.inlineReturnRegions(
          reduced,
          effectiveGotoInlineLimit,
          !managedCode,
        )
      ) {
        this.prologueFilter.foldReturnRegisterUses(reduced);
        this.prologueFilter.removeCallsConsumedByReturn(reduced);
        // Resolved return tails expose counter uses that were hidden by gotos.
        this.prologueFilter.dropInstrumentationCounters(reduced);
      }
      // Drop ESIL flag writes (vf/nf/zf/cf ...) whose value is overwritten
      // before any read. Runs after structuring so the surviving flag stores
      // reflect recovered control flow; sound and local, so an unfolded flag
      // comparison elsewhere no longer keeps every intermediate store alive.
      this.prologueFilter.removeOverwrittenFlagStores(
        reduced,
        (name) => this.callArgRecovery.isFlagRegister(name),
      );
      this.prologueFilter.removeOverwrittenRegisterStores(
        reduced,
        (name) => this.callArgRecovery.archModel().isRegister(name),
      );
      if (!customFrame && /^(?:c|cpp|c\+\+|cxx)$/.test(outputLanguage)) {
        foldStackProtector(reduced, arch, this.currentInsts);
      }
    }
    this.astFixup.pruneUnusedDeclarations(reduced);
    this.trace("pruneUnusedDeclarations", reduced);
    this.gotoLabeler.labelGotos(
      new BlockNode(fnNode.body.addrRange, reduced),
      irf.basicBlocks,
    );
    this.trace("labelGotos", reduced);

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
    const bufferNames = simplifyNative
      ? recoverInputBuffers(reduced, irf, this.currentInsts, arch)
      : undefined;

    // Only untouched ABI input reads are source-level parameters. This must
    // run after call-result folding because x0/eax are also return registers.
    this.astFixup.renameInputRegisters(
      reduced,
      sig.parameters,
      this.callArgRecovery.archModel(),
    );
    this.trace("renameInputRegisters", reduced);

    // Cosmetic: one display name per register storage (w19/x19 -> w19).
    this.astFixup.canonicalizeRegisterWidths(
      reduced,
      this.callArgRecovery.archModel(),
    );
    this.trace("canonicalizeRegisterWidths", reduced);
    // Branch folding and width normalization can leave dead copies of a
    // load or comparison behind. Only sweep a closed, call-free body.
    if (simplifyNative && !hasJumps(reduced) && !containsCall(reduced)) {
      this.astFixup.removeUnreadRegisterAssignments(reduced, arch);
      this.astFixup.pruneUnusedDeclarations(reduced);
    }
    if (!customFrame && /^(?:c|cpp|c\+\+|cxx)$/.test(outputLanguage)) {
      recoverStackArrays(reduced);
    }
    this.astFixup.ensureRegisterDeclarations(
      reduced,
      new Set(sig.parameters.map((param) => param.name)),
      this.callArgRecovery.archModel(),
    );
    this.trace("ensureRegisterDeclarations", reduced);

    // Input-register renaming and width canonicalization can collapse a copy
    // between two spellings of one storage (`x1 = arg2`) into a visible no-op
    // (`arg2 = arg2`); drop those now that names are final.
    this.prologueFilter.removeSelfAssignments(reduced);
    this.trace("removeSelfAssignments", reduced);

    // Cosmetic: `type v; ... v = x;` becomes `type v = x;` when the gap
    // has no reference to v.
    this.astFixup.mergeDeclarationsWithFirstAssignment(reduced);
    this.trace("mergeDeclarationsWithFirstAssignment", reduced);
    // `int w8 = 100; w8 = argc * w8` -> `int w8 = argc * 100`.
    this.astFixup.foldConstantSelfUpdates(reduced);
    if (!customFrame) this.astFixup.foldGuardedResult(reduced, arch);
    this.trace("foldConstantSelfUpdates", reduced);

    if (regions) simplifyRegionLoops(reduced);
    if (/^(?:c|cpp|c\+\+|cxx)$/.test(outputLanguage)) {
      this.astFixup.materializeIndirectResults(
        reduced,
        sig.parameters.map((p) => p.name),
      );
    }
    // Runtime noise is a display choice. Keep the calls through all CFG,
    // branch, loop and return recovery, including calls inside guarded arms.
    if (GlobalConfig.getBoolean("elide.arc") !== false) {
      this.prologueFilter.removeRuntimeNoiseCalls(reduced);
    }
    fnNode.body.statements = reduced;
    if (bufferNames?.size) nameInputBuffers(fnNode, bufferNames);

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
          !this.callArgRecovery.sameRegister(mr.base?.name, storage.base)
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
    const arch = this.callArgRecovery.archModel();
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
      kind: TypeKind.Function,
      name: irf.name,
      // int32 here is only the display default for functions r2 has no
      // return type for; a real r2 type is never overwritten downstream.
      returnType: (irf.returnType ??
        (irf.attributes.interrupt
          ? new TypeInfo("void", 0)
          : TypeInfo.integer(32))) as any,
      parameters: irf.args.map((arg) => ({
        name: arg.name,
        type: arg.type as any,
        storage: arg.ref,
        weakType: this.isAbiWidthParameter(arg),
      })),
    };
    sig.returnTypeSource = irf.returnType ? "r2" : "default";

    // Swift symbols encode real types in the mangled name that r2's demangler
    // drops (`...SbSSF`). Recover the return type — a single register, so it
    // maps cleanly — and parameter types when the decoded arity matches the
    // recovered args (a Swift String spans two registers, so a mismatch is
    // left alone rather than rendered wrong). Only for the Swift backend.
    if (swift) {
      const mangled = irf.sharedSwiftMethod
        ? undefined
        : this.r2?.getMangledName?.(irf.addr);
      const decoded = decodeFunctionSignature(mangled);
      const typed = this.applySwiftSymbolSignature(sig, mangled, irf);
      if (typed) {
        // The full demangler typed the signature from the source labels.
      } else if (decoded) {
        sig.returnType = decoded.ret as any;
        sig.returnTypeSource = "swift-mangled";
        const params = sig.parameters.filter((p) =>
          p.storage !== irf.receiver?.storage
        );
        if (decoded.params.length === params.length) {
          const typed = params.map((p, i) => ({
            ...p,
            type: decoded.params[i] as any,
            weakType: false,
          }));
          sig.parameters = [
            ...typed,
            ...sig.parameters.filter((p) =>
              p.storage === irf.receiver?.storage
            ),
          ];
        }
      } else if (isSwiftVoidClosureMangledName(mangled)) {
        // A thin `() -> ()` closure returns Void, not the w0-width default.
        sig.returnType = new TypeInfo("Void", 0) as any;
        sig.returnTypeSource = "swift-mangled";
      }
    }

    // DWARF implementation-function types carry authoritative thick callable
    // signatures even when the enclosing mangled function is not modelled.
    sig.parameters = sig.parameters.map((parameter) => {
      const callable = swiftCallableType(
        parameter.type?.name,
        this.pointerBitWidth(),
      );
      return callable
        ? { ...parameter, type: callable as any, weakType: false }
        : parameter;
    });

    // Canonical signature for main
    if (this.isMainName(irf.name) && !customFrame) {
      sig.parameters = [
        { name: "argc", type: typeInfoFromCType("int") as any },
        { name: "argv", type: typeInfoFromCType("char **") as any },
      ];
    }

    return sig;
  }

  /**
   * Type and name parameters from the demangled Swift signature: each source
   * parameter is lowered to its register scalars (the Swift convention
   * passes `Int`/`Bool` in one GPR, `Double` in one FPR, `String` in two
   * GPRs) and recovered register arguments take the source label and type.
   * Returns false when the symbol does not demangle to a callable.
   */
  private applySwiftSymbolSignature(
    sig: FunctionType,
    mangled: string | undefined,
    irf: IRFunction,
  ): boolean {
    const info = swiftSymbolInfo(mangled);
    if (!info || info.kind === "closure") return false;
    const parts = swiftParameterParts(info.params, info.abiParams);
    const slot = (reg: string | undefined) => {
      const m = String(reg ?? "").toLowerCase().match(
        /^(?:([xw])|([dsvqhb]))(\d+)$/,
      );
      if (!m) return undefined;
      const list = m[1] ? parts.gpr : parts.fpr;
      return list[Number(m[3])];
    };
    const used = new Set(sig.parameters.map((p) => p.name));
    let changed = false;
    sig.parameters = sig.parameters.map((p) => {
      if (p.storage === irf.receiver?.storage) return p;
      const part = slot(typeof p.storage === "string" ? p.storage : undefined);
      if (!part) return p;
      const label = info.labels[part.param];
      const base = label && /^[A-Za-z_][A-Za-z0-9_]*$/.test(label) &&
          !["self", "error"].includes(label)
        ? label
        : undefined;
      const name = base && !SWIFT_KEYWORDS.has(base)
        ? part.part > 0 ? `${base}_${part.part}` : base
        : undefined;
      const out = { ...p };
      if (label && part.part === 0) out.label = label;
      if (name && !used.has(name)) {
        used.add(name);
        out.name = name;
      }
      if (part.parts === 1) {
        const type = swiftScalarTypeInfo(info.params[part.param]);
        if (type) {
          out.type = type as any;
          out.weakType = false;
        }
      }
      changed = true;
      return out;
    });
    const ret = info.result === undefined
      ? undefined
      : info.result === "()"
      ? new TypeInfo("Void", 0)
      : info.result === "String"
      ? swiftStringTypeInfo()
      : swiftScalarTypeInfo(info.result);
    if (ret) {
      sig.returnType = ret as any;
      sig.returnTypeSource = "swift-mangled";
      changed = true;
    }
    if (info.isStatic) sig.isStaticMember = true;
    if (info.owner) sig.memberOf = info.owner;
    return changed;
  }

  /** r2's `argN: int{register-width}_t` is an ABI display guess, not a fact. */
  private isAbiWidthParameter(arg: { name: string; type: TypeInfo }): boolean {
    return isAbiWidthFallbackParameter(
      arg as any,
      (name) => this.callArgRecovery.archModel().registerBitWidth(name),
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

  /** Fields (name + offset) of the class whose method is at `addr`. */
  private selfClassFieldsFor(
    addr: number,
    facts: readonly CPlusPlusClassFact[],
    methods: ReturnType<typeof classMethodsAt>,
  ): Array<{ name: string; offset: number }> | undefined {
    if (!facts.length || methods.length > 1 || methods[0]?.method.isStatic) {
      return;
    }
    // Static members have no object in the self register: it carries the
    // metatype there (or a callee's argument once the metatype is dead).
    const swift = swiftSymbolInfo((this.r2 as any)?.getMangledName?.(addr));
    if (swift?.isStatic) return undefined;
    // Prefer an explicit method-address match; Swift closures/methods are not
    // in the class method list, so fall back to the enclosing type parsed from
    // the mangled name (PasswordCheck.ContentView.body... -> ContentView).
    let cls: CPlusPlusClassFact | undefined = methods[0]?.cls;
    if (!cls) {
      const typeName = swiftTypeNameFromMangled(
        (this.r2 as any)?.getMangledName?.(addr),
      );
      if (typeName) {
        cls = facts.find((c: any) => (c.classname || c.name) === typeName);
      }
    }
    if (!cls?.fields || cls.swiftLayoutConflict) return undefined;
    const fields = cls.fields
      .filter((f: any) =>
        typeof f.name === "string" && Number.isSafeInteger(f.offset) &&
        f.offset >= 0
      )
      .map((f: any) => ({
        name: f.name,
        offset: f.offset,
      }));
    return fields.length ? fields : undefined;
  }

  /**
   * Rewrite inlined SwiftUI `@State` setters to `self.field = value`. The
   * getter connection (resolveSwiftPropertyAccessors) works from the AST, but
   * the setter's field copy and value store are consumed by structuring, so
   * recover them from the IR near the call: the last `q = *(self + off)` field
   * load and the last byte store of 0/1 before the call site. Bails (leaving
   * the opaque call) when either is missing, so it never guesses.
   */
  private resolveSwiftStateSetters(stmts: any[]): void {
    const isSetterName = (f: string) =>
      /wrappedValue(?:.*s_?|\.setter)$/.test(f);
    const setterCall = (stmt: any): CallExpr | undefined => {
      const e = stmt?.kind === AstKind.ExprStmt
        ? (stmt as ExprStmtNode).expr
        : stmt?.kind === AstKind.Return
        ? (stmt as ReturnNode).expr
        : undefined;
      return e instanceof CallExpr && isSetterName(String(e.func))
        ? e
        : undefined;
    };
    const walk = (list: any[]) => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        const call = setterCall(stmt);
        if (call) {
          const repl = this.recoverStateSetter(call.addrRange?.[0]);
          if (repl) {
            // `return setter()` keeps its return (the closure's void result) so
            // the recovered structure is not disturbed; `setter()` becomes the
            // plain assignment.
            if (stmt.kind === AstKind.Return) {
              list.splice(i, 1, repl, new ReturnNode(stmt.addrRange));
              i++;
            } else {
              list[i] = repl;
            }
          }
          continue;
        }
        for (const child of childStatementLists(stmt)) walk(child);
      }
    };
    walk(stmts);
  }

  /** Build `self.field = value` from the IR just before a setter call. */
  private recoverStateSetter(callAddr?: number): AssignmentNode | undefined {
    if (typeof callAddr !== "number") return undefined;
    const WINDOW = 0x40;
    let field: string | undefined;
    let value: any;
    for (const inst of this.currentInsts) {
      if (inst.addr >= callAddr || inst.addr < callAddr - WINDOW) continue;
      const expr = inst.expr;
      if (!(expr instanceof AssignExpression)) continue;
      // Field load: `reg = *(self + off)`.
      if (
        expr.dst instanceof RegisterExpression &&
        expr.src instanceof MemoryExpression
      ) {
        const name = this.exprMapper.selfFieldMemberFor(expr.src.memref);
        if (name) field = name;
      }
      // Value store: a BYTE store `*(slot) = 0/1` (`strb`) — the Bool being
      // written. Skip the wide field copy (`str q0`) by size.
      if (expr.dst instanceof MemoryExpression) {
        const sz = expr.dst.memref.size;
        if (sz === 8 || sz === 1) {
          const v = this.constByteValue(expr.src, callAddr);
          if (v === 0 || v === 1) value = v;
        }
      }
    }
    if (!field || value === undefined) return undefined;
    return new AssignmentNode(
      [callAddr, callAddr],
      new MemberAccessExpr(
        [callAddr, callAddr],
        new VarRefExpr([callAddr, callAddr], "self"),
        field.replace(/^_/, ""),
      ),
      new ConstExpr([callAddr, callAddr], value, TypeInfo.boolean()),
    );
  }

  /**
   * Resolve a stored value to 0/1: a constant, the zero register, or a
   * register whose last preceding definition is `reg = const` (e.g.
   * `mov w8, 1`).
   */
  private constByteValue(src: any, before: number): number | undefined {
    if (src instanceof ConstantExpression) return Number(src.constant.value);
    if (src instanceof RegisterExpression) {
      const name = src.register.name;
      if (/^[wx]zr$/i.test(name) || name === "zr") return 0;
      let val: number | undefined;
      let best = -1;
      for (const inst of this.currentInsts) {
        if (inst.addr >= before) continue;
        const e = inst.expr;
        if (!(e instanceof AssignExpression)) continue;
        if (
          e.dst instanceof RegisterExpression &&
          e.dst.register.name === name && e.src instanceof ConstantExpression &&
          inst.addr > best
        ) {
          best = inst.addr;
          val = Number(e.src.constant.value);
        }
      }
      return val;
    }
    return undefined;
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
    selfClassFields: Array<{ name: string; offset: number }> | undefined,
    argSnapshots?: Map<number, Snapshot>,
    loops?: LoopInfo[],
  ): void {
    this.exprMapper.updateContext({
      sourceRegisters: irf.sourceRegisters,
      currentInsts: this.currentInsts,
      preserveStackMemory: this.currentInsts.some((inst) =>
        isInlineSyscall(inst, this.callArgRecovery.archModel())
      ),
      localVarMap: this.localVarMap,
      currentFunctionParams: (this as any).currentFunctionParams ||
        (irf.args as Array<{ name: string }>),
      selfClassFields,
      localVarFacts: irf.localVarFacts as any,
      stackSnapshots: this.options.sourceLanguage === "c"
        ? argSnapshots
        : undefined,
    });
    this.instMapper.updateContext({
      currentInsts: this.currentInsts,
      instructionBlocks: this.currentInstructionBlocks,
      basicBlocks: irf.basicBlocks,
      argSnapshots,
      currentFunctionParams: (this as any).currentFunctionParams ||
        (irf.args as Array<{ name: string }>),
      javascriptVm: irf.javascriptVm,
      isAsyncFunction: irf.isAsync,
    });

    this.argSnapshots = argSnapshots;
    (this as any).loops = loops || [];

    if (this.localVarMap.size > 0) {
      this.log.debug(`Local var map built for ${irf.name}`);
      this.log.debug(
        `localVarMap keys: ${Array.from(this.localVarMap.keys()).join(",")}`,
      );
    }
  }

  private buildCallSiteFacts(
    consumedInstAddrs?: ReadonlySet<number>,
  ): Map<number, CallSiteFact> {
    this.callSiteFacts = new CallRecoveryPass().analyze({
      sourceLanguage: this.options.sourceLanguage,
      r2: this.r2,
      currentInsts: this.currentInsts,
      localVarMap: this.localVarMap,
      exprMapper: this.exprMapper,
      callArgRecovery: this.callArgRecovery,
      cfSynthesizer: this.cfSynthesizer,
      argSnapshots: this.argSnapshots,
      currentFunctionName: (this as any).currentFunctionName,
      currentFunctionParams: (this as any).currentFunctionParams,
      instructionBlocks: this.currentInstructionBlocks,
      basicBlocks: this.currentBasicBlocks,
      consumedInstAddrs,
    });
    return this.callSiteFacts;
  }

  private factConsumedAddrs(): Set<number> {
    const consumed = new Set<number>();
    for (const fact of this.callSiteFacts.values()) {
      for (const addr of fact.consumedAddrs || []) consumed.add(addr);
    }
    return consumed;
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

  private ternaryContext(facts: FunctionFacts) {
    const params = (this as any).currentFunctionParams as
      | Array<LocatedFunctionParameter<TypeInfo>>
      | undefined;
    const arch = this.callArgRecovery.archModel();
    return {
      arch,
      localType: this.callArgRecovery.recompile
        ? (name: string) => this.localType(name, facts)
        : undefined,
      mapExprFn: (expr: IRExpression) => this.exprMapper.mapExpr(expr),
      mapOperandFn: (op: IROperand) => this.mapConditionOperand(op),
      getArgumentIndex: (regName: string) => {
        const index = functionParameterIndexForRegister(
          params || [],
          regName,
          arch,
        );
        if (index >= 0) return index;
        const hasExplicitStorage = params?.some((parameter) =>
          parameter.storage || parameter.ref
        );
        return hasExplicitStorage
          ? -1
          : this.callArgRecovery.getArgumentIndex(regName);
      },
      getArgumentName: (index: number) => params?.[index]?.name,
      pointerSizeForRegister: (regName: string) =>
        this.callArgRecovery.pointerSizeForRegister(regName),
    };
  }

  private mapConditionOperand(op: IROperand): ExprNode {
    if (op instanceof IRMemoryRef) {
      return this.exprMapper.mapExpr(new MemoryExpression(op));
    }
    const mapped = this.exprMapper.mapOperand(op);
    if (mapped instanceof VarRefExpr) {
      const params = (this as any).currentFunctionParams as
        | Array<LocatedFunctionParameter<TypeInfo>>
        | undefined;
      const parameter = functionParameterForRegister(
        params,
        mapped.name,
        this.callArgRecovery.archModel(),
      );
      if (parameter) {
        return new VarRefExpr(
          mapped.addrRange,
          parameter.name,
          parameter.type ?? mapped.typeInfo,
        );
      }
    }
    return mapped;
  }
}

// Labels that cannot double as parameter names in Swift source.
const SWIFT_KEYWORDS = new Set([
  "for",
  "in",
  "is",
  "as",
  "if",
  "else",
  "while",
  "repeat",
  "return",
  "var",
  "let",
  "func",
  "class",
  "struct",
  "enum",
  "protocol",
  "extension",
  "import",
  "default",
  "case",
  "switch",
  "where",
  "break",
  "continue",
  "throw",
  "throws",
  "try",
  "catch",
  "do",
  "defer",
  "guard",
  "init",
  "deinit",
  "subscript",
  "operator",
  "static",
  "private",
  "public",
  "internal",
  "true",
  "false",
  "nil",
  "super",
  "self",
  "Self",
  "inout",
  "Any",
  "associatedtype",
  "typealias",
  "fallthrough",
  "rethrows",
]);

/** One-register Swift scalar types as analysis TypeInfo. */
function swiftScalarTypeInfo(type: string): TypeInfo | undefined {
  const sizes: Record<string, number> = {
    Int: 64,
    UInt: 64,
    Int64: 64,
    UInt64: 64,
    Int32: 32,
    UInt32: 32,
    Int16: 16,
    UInt16: 16,
    Int8: 8,
    UInt8: 8,
    Bool: 8,
    "Bool?": 8,
    Double: 64,
    Float: 32,
    CGFloat: 64,
  };
  const bits = sizes[type];
  return bits === undefined ? undefined : new TypeInfo(type, bits);
}
