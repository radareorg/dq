// src/analysis/Structurer.ts
// -----------------------------------------------------------------------------
// Converts unstructured IR (CFG, instructions) into a high-level AST with
// structured control flow. Maps IRExpressions to AST nodes and wraps
// IRInstructions into AST statements.
// -----------------------------------------------------------------------------

import {
  AssignExpression,
  IRBasicBlock,
  IRFunction,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import { Radare2Interface } from "../r2/RadareInterface.js";
import {
  BlockNode,
  CallExpr,
  ConditionalExpr,
  FunctionNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { TypeInfo } from "../ir/IR.js";
import { FunctionType, TypeKind } from "../ir/IRTypes.js";

import { Logger } from "../utils/Logger.js";

// Import extracted helper modules
import {
  AstFixup,
  CallArgRecovery,
  ControlFlowSynthesizer,
  ExprMapper,
  IfElseSynthesizer,
  InstructionMapper,
  LocalVarMapper,
  LoopSynthesizer,
  PrologueEpilogueFilter,
  SwitchSynthesizer,
  TernarySynthesizer,
} from "../structurer/index.js";

export class Structurer {
  // Helper modules for cleaner separation of concerns
  private cfSynthesizer = new ControlFlowSynthesizer();
  private prologueFilter = new PrologueEpilogueFilter();
  private localVarMapper = new LocalVarMapper();
  private loopSynthesizer = new LoopSynthesizer();
  private switchSynthesizer = new SwitchSynthesizer();
  private ternarySynthesizer = new TernarySynthesizer();
  private ifElseSynthesizer = new IfElseSynthesizer();
  private astFixup = new AstFixup();
  private callArgRecovery: CallArgRecovery;
  private exprMapper: ExprMapper;
  private instMapper: InstructionMapper;

  private r2?: Radare2Interface;
  private log = new Logger("Structurer");
  // flattened instruction list for the function being processed
  private currentInsts: IRInstruction[] = [];
  private localVarMap = new Map<string, string>();

  constructor(r2?: Radare2Interface) {
    this.r2 = r2;
    this.callArgRecovery = new CallArgRecovery(r2);
    this.exprMapper = new ExprMapper({
      r2,
      currentInsts: this.currentInsts,
      localVarMap: new Map(),
      getArgRegisters: () => this.callArgRecovery.getArgRegisters(),
    });
    this.instMapper = new InstructionMapper({
      r2,
      currentInsts: this.currentInsts,
      exprMapper: this.exprMapper,
      callArgRecovery: this.callArgRecovery,
      recoverCallArgs: (inst) => this.recoverCallArgs(inst),
    });
  }
  /**
   * Entry: build a high-level AST FunctionNode from IRFunction.
   */
  structure(
    irf: IRFunction,
    argSnapshots?: Map<number, any>,
    loops?: any[],
  ): FunctionNode {
    // Build function signature
    const sig = this.buildFunctionSignature(irf);
    (this as any).currentFunctionParams = sig.parameters;

    // Setup function node
    const blocks = Array.from(irf.basicBlocks.values());
    const start = irf.addr;
    const end = blocks.reduce((e, b) => Math.max(e, b.endAddr), start);
    const fnNode = new FunctionNode(
      [start, end],
      irf.name,
      sig,
      new BlockNode([start, end]),
    );

    // Flatten instructions
    const sorted = blocks.sort((a, b) => a.addr - b.addr);
    this.currentInsts = [];
    for (const bb of sorted) {
      for (const inst of bb.instructions) this.currentInsts.push(inst);
    }
    this.logInstructions();

    // Build local var map
    this.localVarMap = this.localVarMapper.buildLocalVarMap(irf);

    // Update context for helper modules
    this.updateHelperContexts(irf, argSnapshots, loops);

    // Synthesize ternary initializers for conditional variables
    const preDecls = this.ternarySynthesizer.synthesizeFromSlots(
      this.currentInsts,
      this.localVarMap,
    );
    for (const d of preDecls) fnNode.body.statements.push(d);

    // Map instructions to statements
    for (const bb of sorted) {
      for (let i = 0; i < bb.instructions.length; i++) {
        const stmt = this.instMapper.mapInstruction(bb.instructions[i], bb, i);
        if (stmt) fnNode.body.statements.push(stmt);
      }
    }

    // Post-processing passes
    this.switchSynthesizer.synthesizeSwitches(fnNode.body.statements, irf, {
      mapOperandFn: (op) => this.exprMapper.mapOperand(op),
    });

    this.astFixup.liftConditionalCallsToIfElse(fnNode.body.statements);

    const recoveredIfElse = this.ifElseSynthesizer.synthesizeFromCfgDiamonds(
      fnNode.body.statements,
      irf,
      this.currentInsts,
      (expr) => this.exprMapper.mapExpr(expr),
      (op) => this.mapConditionOperand(op),
      (inst) => this.instMapper.mapInstruction(inst),
    );
    if (!recoveredIfElse) {
      this.ifElseSynthesizer.synthesizeFromPrintfPair(
        fnNode.body.statements,
        this.currentInsts,
        (expr) => this.exprMapper.mapExpr(expr),
        (op) => this.mapConditionOperand(op),
        (inst) => this.instMapper.mapInstruction(inst),
      );
    }

    // Synthesize loops
    const loopsList = loops || [];
    this.loopSynthesizer.synthesizeLoops(
      fnNode.body.statements,
      loopsList,
      {
        currentInsts: this.currentInsts,
        localVarMap: this.localVarMap,
        mapExprFn: (expr) => this.exprMapper.mapExpr(expr),
        mapInstructionFn: (inst) => this.instMapper.mapInstruction(inst),
      },
    );

    this.loopSynthesizer.moveTrailingPrintfIntoLoop(fnNode.body.statements);

    // Ensure local declarations exist
    this.astFixup.ensureLocalDeclarations(
      fnNode.body.statements,
      this.localVarMap,
    );

    // Post-pass ternary updates
    this.ternarySynthesizer.updateDeclWithTernary(
      fnNode.body.statements,
      this.currentInsts,
      this.localVarMap,
    );

    this.prologueFilter.foldCallResultsIntoAssignments(fnNode.body.statements);
    this.prologueFilter.materializeStandaloneCallResults(
      fnNode.body.statements,
    );

    // Filter prologue/epilogue and cleanup
    let filtered = this.prologueFilter.filter(fnNode.body.statements);
    this.prologueFilter.removeRedundantArgAssignments(filtered);
    this.astFixup.fixReturnIterator(filtered);
    this.prologueFilter.removeNumericArgAssignments(filtered);
    this.prologueFilter.fixReturnExpression(filtered);
    this.prologueFilter.foldReturnRegisterUses(filtered);
    this.prologueFilter.removeCallsConsumedByReturn(filtered);

    // Reduce to meaningful statements
    const reduced = this.prologueFilter.reduceToMeaningful(filtered);
    this.cfSynthesizer.moveTrailingPrintfIntoLoop(reduced);

    // Ensure return statement
    this.astFixup.ensureReturn(reduced, end);

    fnNode.body.statements = reduced;

    // Fix printf iterator args
    this.astFixup.fixPrintfIteratorArgs(reduced);

    // Additional if/else synthesis pass
    this.ifElseSynthesizer.synthesizeAdditionalIfElse(
      reduced,
      this.currentInsts,
    );

    return fnNode;
  }

  private buildFunctionSignature(irf: IRFunction): FunctionType {
    const sig: FunctionType = {
      kind: TypeKind.Function,
      name: irf.name,
      returnType: (irf.returnType ?? TypeInfo.integer(32)) as any,
      parameters: irf.args.map((a) => ({ name: a.name, type: a.type as any })),
    };

    // Canonical signature for main
    if (this.isMainName(irf.name)) {
      const int32 = TypeInfo.integer(32);
      const charPtr = TypeInfo.pointer(TypeInfo.integer(8));
      const charPtrPtr = TypeInfo.pointer(charPtr);
      sig.parameters = [
        { name: "argc", type: int32 as any },
        { name: "argv", type: charPtrPtr as any },
      ];
    }

    return sig;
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
    } catch (e) {}
  }

  private updateHelperContexts(
    irf: IRFunction,
    argSnapshots?: Map<number, any>,
    loops?: any[],
  ): void {
    this.exprMapper.updateContext({
      currentInsts: this.currentInsts,
      localVarMap: this.localVarMap,
      currentFunctionParams: (this as any).currentFunctionParams ||
        (irf.args as Array<{ name: string }>),
    });
    this.instMapper.updateContext({
      currentInsts: this.currentInsts,
    });

    (this as any).argSnapshots = argSnapshots;
    (this as any).loops = loops || [];

    if (this.localVarMap.size > 0) {
      this.log.debug(`Local var map built for ${irf.name}`);
      this.log.debug(
        `localVarMap keys: ${Array.from(this.localVarMap.keys()).join(",")}`,
      );
    }
  }

  /** Recover call arguments by scanning backward through the flattened instruction list. */
  private recoverCallArgs(callInst: IRInstruction): any[] {
    const argRegNames = this.callArgRecovery.getArgRegisters();
    this.log.debug(
      `recoverCallArgs: call @0x${callInst.addr.toString(16)} argRegNames=${
        argRegNames.join(",")
      }`,
    );

    const idx = this.currentInsts.findIndex(
      (i) => i.addr === callInst.addr && i.endAddr === callInst.endAddr,
    );
    if (idx < 0) return [];

    // For stack-argument ABIs, recover arguments from reaching stack stores.
    if (this.callArgRecovery.usesStackArguments()) {
      const stackArgs = this.callArgRecovery.recoverStackStoreArgs(
        this.currentInsts,
        idx,
        (expr: any) => this.exprMapper.mapExpr(expr),
      );
      if (stackArgs.length > 0) return stackArgs;
    }

    // Use register-based recovery for other architectures
    const found = this.callArgRecovery.recoverRegisterArgs(
      this.currentInsts,
      idx,
      (expr: any) => this.exprMapper.mapExpr(expr),
      (op: any) => this.exprMapper.mapOperand(op),
    );

    this.recoverCallResultArgument(found, idx, argRegNames);

    const hasRecoveredArg = (reg: string): boolean => {
      for (const candidate of found.keys()) {
        if (this.callArgRecovery.sameRegister(candidate, reg)) return true;
      }
      return false;
    };

    // Also check for csel instructions when no nearer write was recovered
    for (let j = idx - 1; j >= Math.max(0, idx - 100); j--) {
      const inst = this.currentInsts[j];
      const csel = this.cfSynthesizer.extractConditionalFromCsel(
        inst,
        j,
        this.currentInsts,
        (expr: any) => this.exprMapper.mapExpr(expr),
        (op: any) => this.mapConditionOperand(op),
      );
      if (csel && argRegNames.includes(csel.dst)) {
        if (!hasRecoveredArg(csel.dst)) {
          found.set(csel.dst, csel.expr);
        }
        break;
      }
    }

    const args = this.callArgRecovery.buildArgList(found);

    // If we have only one arg, try to recover a second from local variables
    if (
      args.length > 0 && args.length < 2 && !(args[0] instanceof CallExpr) &&
      this.isPrintfLikeCall(callInst)
    ) {
      const secondArg = this.recoverSecondArgFromLocals(idx);
      if (secondArg) args.push(secondArg);
    }

    this.log.debug(
      `recoverCallArgs: returning args=${
        args.map((a: any) => a?.name || a?.value || String(a)).join(",")
      }`,
    );
    return args;
  }

  private isPrintfLikeCall(callInst: IRInstruction): boolean {
    const name = callInst.operands.length > 0
      ? callInst.operands[0].toString()
      : "";
    return /(?:^|[._])(?:printf|fprintf|sprintf|snprintf|scanf|sscanf)$/.test(
      name,
    );
  }

  private mapConditionOperand(op: any): any {
    const mapped = this.exprMapper.mapOperand(op);
    if (mapped instanceof VarRefExpr) {
      const argIndex = this.callArgRecovery.getArgumentIndex(mapped.name);
      const params = (this as any).currentFunctionParams as
        | Array<{ name: string }>
        | undefined;
      const paramName = argIndex >= 0 ? params?.[argIndex]?.name : undefined;
      if (paramName) {
        return new VarRefExpr(mapped.addrRange, paramName, mapped.typeInfo);
      }
    }
    return mapped;
  }

  private recoverCallResultArgument(
    found: Map<string, any>,
    callIdx: number,
    argRegNames: string[],
  ): void {
    const retReg = argRegNames.find((reg) =>
      this.callArgRecovery.isReturnRegister(reg)
    );
    if (!retReg || found.has(retReg)) return;

    for (const candidate of found.keys()) {
      if (this.callArgRecovery.sameRegister(candidate, retReg)) return;
    }

    const prevCall = this.findPreviousCallResult(callIdx, retReg);
    if (!prevCall) return;

    const fnName = prevCall.operands.length > 0
      ? prevCall.operands[0].toString()
      : "<unknown>";
    found.set(
      retReg,
      new CallExpr([prevCall.addr, prevCall.endAddr], fnName, []),
    );
  }

  private findPreviousCallResult(
    callIdx: number,
    retReg: string,
  ): IRInstruction | undefined {
    const names = new Set([retReg]);

    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 20); j--) {
      const inst = this.currentInsts[j];
      if (inst.opcode === IROpcode.Call || inst.isCall()) {
        return inst;
      }

      if (!(inst.expr instanceof AssignExpression)) continue;
      const dst = inst.expr.dst;
      if (
        dst instanceof RegisterExpression &&
        Array.from(names).some((name) =>
          this.callArgRecovery.sameRegister(name, dst.register.name)
        )
      ) {
        return undefined;
      }
    }

    return undefined;
  }

  /** Try to recover a second argument from local variable stores */
  private recoverSecondArgFromLocals(callIdx: number): any {
    if (!this.localVarMap) return undefined;

    // Quick heuristic: use sp:16 (var_10h) if available
    if (this.localVarMap.has("sp:16")) {
      const name = this.localVarMapper.generateUniqueName(
        this.localVarMap,
        "arg",
      );
      this.localVarMapper.renameVariable(
        this.localVarMap,
        this.localVarMap.get("sp:16")!,
        name,
      );
      return new VarRefExpr([0, 0], name);
    }

    // Scan backward for memory stores to known locals
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const prev = this.currentInsts[j];
      if (!(prev.expr instanceof AssignExpression)) continue;

      const dst = (prev.expr as AssignExpression).dst;
      if (!(dst instanceof MemoryExpression)) continue;

      const mr = dst.memref;
      if (!mr.base || typeof mr.offset !== "number") continue;

      const key = `${mr.base.name}:${mr.offset}`;
      if (this.localVarMap.has(key)) {
        return new VarRefExpr([0, 0], this.localVarMap.get(key)!);
      }

      // Try matching by absolute offset
      for (const [lk, lname] of this.localVarMap.entries()) {
        const lof = Number(lk.split(":")[1]);
        if (!isNaN(lof) && Math.abs(lof) === Math.abs(mr.offset)) {
          return new VarRefExpr([0, 0], lname);
        }
      }
    }

    return undefined;
  }
}
