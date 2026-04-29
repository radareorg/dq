// src/analysis/CallSiteAnalyzer.ts
// Recovers typed callsite facts before high-level AST instruction mapping.

import {
  AssignExpression,
  IRInstruction,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.js";
import { CallExpr, VarRefExpr } from "../ast/HighLevelAST.js";
import {
  CallArgRecovery,
  CallSiteFact,
  ControlFlowSynthesizer,
  ExprMapper,
  StackSlotNameMap,
} from "../structurer/index.js";
import { stackStoreSlotFromInstruction } from "../structurer/StackSlot.js";
import { Logger } from "../utils/Logger.js";

export interface CallSiteAnalyzerContext {
  currentInsts: IRInstruction[];
  localVarMap: StackSlotNameMap;
  exprMapper: ExprMapper;
  callArgRecovery: CallArgRecovery;
  cfSynthesizer: ControlFlowSynthesizer;
  currentFunctionParams?: Array<{ name: string }>;
}

interface RecoveredArgs {
  args: any[];
  provenance: string[];
}

export class CallSiteAnalyzer {
  private log = new Logger("CallSiteAnalyzer");

  constructor(private ctx: CallSiteAnalyzerContext) {}

  analyze(): Map<number, CallSiteFact> {
    const facts = new Map<number, CallSiteFact>();

    for (const inst of this.ctx.currentInsts) {
      if (!this.isCallSiteCandidate(inst)) continue;

      const recovered = this.recoverCallArgs(inst);
      const fact: CallSiteFact = {
        addr: inst.addr,
        target: this.callTargetName(inst) || "<unknown>",
        args: recovered.args,
        confidence: recovered.args.length > 0 ? "medium" : "low",
        provenance: recovered.provenance,
      };
      facts.set(inst.addr, fact);
      (inst as any).callSiteFact = fact;
    }

    return facts;
  }

  recoverCallArgs(callInst: IRInstruction): RecoveredArgs {
    const argRegNames = this.ctx.callArgRecovery.getArgRegisters();
    const provenance: string[] = [];
    this.log.debug(
      `recoverCallArgs: call @0x${callInst.addr.toString(16)} argRegNames=${
        argRegNames.join(",")
      }`,
    );

    const idx = this.ctx.currentInsts.findIndex(
      (i) => i.addr === callInst.addr && i.endAddr === callInst.endAddr,
    );
    if (idx < 0) return { args: [], provenance };

    if (this.ctx.callArgRecovery.usesStackArguments()) {
      const stackArgs = this.ctx.callArgRecovery.recoverStackStoreArgs(
        this.ctx.currentInsts,
        idx,
        (expr: any) => this.ctx.exprMapper.mapExpr(expr),
      );
      if (stackArgs.length > 0) {
        return { args: stackArgs, provenance: ["stack-stores"] };
      }
    }

    const found = this.ctx.callArgRecovery.recoverRegisterArgs(
      this.ctx.currentInsts,
      idx,
      (expr: any) => this.ctx.exprMapper.mapExpr(expr),
      (op: any) => this.ctx.exprMapper.mapOperand(op),
    );
    if (found.size > 0) provenance.push("register-defs");

    this.recoverCallResultArgument(found, idx, argRegNames);
    this.recoverConditionalArg(found, idx, argRegNames, provenance);

    const args = this.ctx.callArgRecovery.buildArgList(found);
    if (
      args.length > 0 && args.length < 2 && !(args[0] instanceof CallExpr) &&
      this.isPrintfLikeCall(callInst)
    ) {
      const secondArg = this.recoverSecondArgFromLocals(idx);
      if (secondArg) {
        args.push(secondArg);
        provenance.push("local-store");
      }
    }

    this.log.debug(
      `recoverCallArgs: returning args=${
        args.map((a: any) => a?.name || a?.value || String(a)).join(",")
      }`,
    );
    return { args, provenance };
  }

  private isCallSiteCandidate(inst: IRInstruction): boolean {
    if (inst.opcode === IROpcode.Call || inst.isCall()) return true;
    return inst.opcode === IROpcode.Jmp &&
      this.looksLikeFunctionName(this.callTargetName(inst));
  }

  private callTargetName(inst: IRInstruction): string | undefined {
    const displayOperands = (inst as any).displayOperands;
    const operand = Array.isArray(displayOperands) && displayOperands.length > 0
      ? displayOperands[0]
      : inst.operands?.[0];
    if (!operand) return undefined;
    const name = operand.toString?.() ?? String(operand);
    return name || undefined;
  }

  private looksLikeFunctionName(name: string | undefined): boolean {
    return !!name &&
      /^(?:sym\.|fcn\.|sub\.)/.test(name) &&
      !/^sym\.func\.[0-9a-f]+$/i.test(name);
  }

  private isPrintfLikeCall(callInst: IRInstruction): boolean {
    const name = this.callTargetName(callInst) || "";
    return /(?:^|[._])(?:printf|fprintf|sprintf|snprintf|scanf|sscanf)$/.test(
      name,
    );
  }

  private recoverConditionalArg(
    found: Map<string, any>,
    callIdx: number,
    argRegNames: string[],
    provenance: string[],
  ): void {
    const hasRecoveredArg = (reg: string): boolean => {
      for (const candidate of found.keys()) {
        if (this.ctx.callArgRecovery.sameRegister(candidate, reg)) return true;
      }
      return false;
    };

    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const inst = this.ctx.currentInsts[j];
      const csel = this.ctx.cfSynthesizer.extractConditionalFromCsel(
        inst,
        j,
        this.ctx.currentInsts,
        (expr: any) => this.ctx.exprMapper.mapExpr(expr),
        (op: any) => this.mapConditionOperand(op),
      );
      if (csel && argRegNames.includes(csel.dst)) {
        if (!hasRecoveredArg(csel.dst)) {
          found.set(csel.dst, csel.expr);
          provenance.push("conditional-move");
        }
        break;
      }
    }
  }

  private mapConditionOperand(op: any): any {
    const mapped = this.ctx.exprMapper.mapOperand(op);
    if (mapped instanceof VarRefExpr) {
      const argIndex = this.ctx.callArgRecovery.getArgumentIndex(mapped.name);
      const paramName = argIndex >= 0
        ? this.ctx.currentFunctionParams?.[argIndex]?.name
        : undefined;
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
      this.ctx.callArgRecovery.isReturnRegister(reg)
    );
    if (!retReg || found.has(retReg)) return;

    for (const candidate of found.keys()) {
      if (this.ctx.callArgRecovery.sameRegister(candidate, retReg)) return;
    }

    const prevCall = this.findPreviousCallResult(callIdx, retReg);
    if (!prevCall) return;

    const fnName = this.callTargetName(prevCall) || "<unknown>";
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
      const inst = this.ctx.currentInsts[j];
      if (inst.opcode === IROpcode.Call || inst.isCall()) {
        return inst;
      }

      if (!(inst.expr instanceof AssignExpression)) continue;
      const dst = inst.expr.dst;
      if (
        dst instanceof RegisterExpression &&
        Array.from(names).some((name) =>
          this.ctx.callArgRecovery.sameRegister(name, dst.register.name)
        )
      ) {
        return undefined;
      }
    }

    return undefined;
  }

  private recoverSecondArgFromLocals(callIdx: number): any {
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const prev = this.ctx.currentInsts[j];
      if (!(prev.expr instanceof AssignExpression)) continue;

      const slot = stackStoreSlotFromInstruction(prev);
      if (!slot) continue;

      const name = this.ctx.localVarMap.getSlot(slot);
      if (name) return new VarRefExpr([0, 0], name);
    }

    return undefined;
  }
}
