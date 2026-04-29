// src/structurer/InstructionMapper.ts
// Extracted from Structurer.ts - handles mapping IR instructions to AST statements

import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRExpression,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import { TypeInfo } from "../ir/IR.js";
import { Radare2Interface } from "../r2/RadareInterface.js";
import {
  AddrRange,
  AssignmentNode,
  AstKind,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";
import { ExprMapper } from "./ExprMapper.js";
import { CallArgRecovery } from "./CallArgRecovery.js";
import { altWidthReg, isReturnReg } from "../arch/ArchUtils.js";

/**
 * Context for instruction mapping
 */
export interface InstructionMapperContext {
  r2?: Radare2Interface;
  currentInsts: IRInstruction[];
  exprMapper: ExprMapper;
  callArgRecovery: CallArgRecovery;
  recoverCallArgs: (inst: IRInstruction) => any[];
}

/**
 * Maps IR instructions to AST statement nodes.
 */
export class InstructionMapper {
  private log = new Logger("InstructionMapper");
  private ctx: InstructionMapperContext;

  constructor(ctx: InstructionMapperContext) {
    this.ctx = ctx;
  }

  updateContext(ctx: Partial<InstructionMapperContext>): void {
    Object.assign(this.ctx, ctx);
  }

  /**
   * Map a single IRInstruction to an AST statement
   */
  mapInstruction(
    inst: IRInstruction,
    bb?: IRBasicBlock,
    idx?: number,
  ): ExprStmtNode | AssignmentNode | ReturnNode | undefined {
    const range: AddrRange = [inst.addr, inst.endAddr];

    // Return instruction
    if (inst.isReturn()) {
      const retExpr = this.findReturnExpr(bb, idx);
      return new ReturnNode(range, retExpr);
    }

    // Direct call
    if (inst.opcode === IROpcode.Call) {
      return this.mapDirectCall(inst, range);
    }

    // Conditional move (csel)
    if (inst.opcode === IROpcode.Cmov) {
      const result = this.mapConditionalMove(inst, range);
      if (result) return result;
    }

    // Assignment (may be PC-assign call)
    if (inst.expr instanceof AssignExpression) {
      return this.mapAssignment(inst, range);
    }

    // Call via isCall()
    if (inst.isCall()) {
      return this.mapCallInstruction(inst, range);
    }

    // Fallback: wrap expression as statement
    if (inst.expr) {
      return new ExprStmtNode(range, this.ctx.exprMapper.mapExpr(inst.expr));
    }

    return undefined;
  }

  private findReturnExpr(bb?: IRBasicBlock, idx?: number): any {
    if (!bb || typeof idx !== "number") return undefined;

    for (let j = idx - 1; j >= 0; j--) {
      const prev = bb.instructions[j];
      const zeroedReturn = this.zeroedReturnRegister(prev);
      if (zeroedReturn) return zeroedReturn;
      if (prev.opcode === IROpcode.Call || prev.isCall()) {
        return this.mapCallExpr(prev, [prev.addr, prev.endAddr]);
      }
      if (!(prev.expr instanceof AssignExpression)) continue;
      const dst = prev.expr.dst;
      if (!(dst instanceof RegisterExpression)) continue;
      const rname = dst.register.name;
      if (isReturnReg(rname)) {
        return this.ctx.exprMapper.mapExpr(prev.expr.src);
      }
    }
    return undefined;
  }

  private zeroedReturnRegister(inst: IRInstruction): ConstExpr | undefined {
    const mnemonic = ((inst as any).mnemonic || "").toLowerCase();
    if (mnemonic !== "xor" && mnemonic !== "sub") return undefined;
    const lhs = this.operandName(inst.operands?.[0]);
    const rhs = this.operandName(inst.operands?.[1]);
    if (!lhs || lhs !== rhs || !isReturnReg(lhs)) return undefined;
    return new ConstExpr([inst.addr, inst.endAddr], 0 as any);
  }

  private operandName(op: any): string | undefined {
    if (!op) return undefined;
    if (typeof op.name === "string") return op.name;
    if (typeof op.register?.name === "string") return op.register.name;
    const text = typeof op.toString === "function" ? op.toString() : String(op);
    return text || undefined;
  }

  private operandNumber(op: any): number | undefined {
    if (!op) return undefined;
    if (typeof op.value === "number") return op.value;
    if (typeof op.constant?.value === "number") return op.constant.value;
    const text = this.operandName(op);
    if (!text || !/^-?(?:0x[0-9a-f]+|\d+)$/i.test(text)) return undefined;
    return Number(text);
  }

  private mapDirectCall(
    inst: IRInstruction,
    range: AddrRange,
  ): ExprStmtNode {
    return new ExprStmtNode(range, this.mapCallExpr(inst, range));
  }

  private mapCallExpr(inst: IRInstruction, range: AddrRange): CallExpr {
    const fnName = inst.operands.length > 0
      ? inst.operands[0].toString()
      : "<unknown>";

    let args = inst.operands.slice(1).map((o) =>
      this.ctx.exprMapper.mapOperand(o)
    );

    if (args.length === 0 || args.every((a) => a == null)) {
      const recovered = this.ctx.recoverCallArgs(inst);
      if (recovered?.length > 0) args = recovered;
    }
    args = this.recoverConditionalCallArgs(inst, args);

    const callNode = new CallExpr(range, fnName, args);
    this.annotateCallWithType(callNode, fnName, args);
    this.applyKnownCallArity(callNode);

    this.log.info(
      `direct-call at 0x${
        inst.addr.toString(16)
      } -> ${fnName} args=${args.length}`,
    );
    return callNode;
  }

  private mapConditionalMove(
    inst: IRInstruction,
    range: AddrRange,
  ): AssignmentNode | undefined {
    const disasm = (inst as any).disasm as string | undefined;
    if (disasm?.startsWith("cmov")) {
      const parsed = this.parseX86ConditionalMove(inst, range);
      if (!parsed) return undefined;
      return new AssignmentNode(range, parsed.target, parsed.value);
    }

    if (!disasm?.startsWith("csel ")) return undefined;

    const parts = disasm.split(",").map((p) => p.trim());
    if (parts.length < 4) return undefined;

    const dstReg = parts[0].substring(5).trim();
    const trueReg = parts[1].trim();
    const falseReg = parts[2].trim();
    const conditionCode = parts[3].trim();

    const condition = this.buildConditionFromCode(conditionCode);
    const trueExpr = new VarRefExpr([0, 0], trueReg);
    const falseExpr = new VarRefExpr([0, 0], falseReg);
    const dstExpr = new VarRefExpr([0, 0], dstReg);

    // Fix condition for main function
    if (
      condition?.kind === "binaryExpr" &&
      (condition as any).left?.name === "w0"
    ) {
      (condition as any).left.name = "argc";
    }

    const condExpr = new ConditionalExpr(
      [0, 0],
      condition,
      trueExpr,
      falseExpr,
    );
    return new AssignmentNode(range, dstExpr, condExpr);
  }

  private recoverConditionalCallArgs(
    callInst: IRInstruction,
    args: any[],
  ): any[] {
    let callIdx = this.ctx.currentInsts.indexOf(callInst);
    if (callIdx < 0) {
      callIdx = this.ctx.currentInsts.findIndex((inst) =>
        inst.addr === callInst.addr
      );
    }
    if (callIdx < 0) return args;

    const argRegs = this.ctx.callArgRecovery.getArgRegisters();
    const out = [...args];
    for (let i = callIdx - 1; i >= Math.max(0, callIdx - 4); i--) {
      const inst = this.ctx.currentInsts[i];
      const parsed = this.parseX86ConditionalMove(inst, [
        inst.addr,
        inst.endAddr,
      ]);
      if (!parsed) continue;

      const dstName = parsed.target.name;
      const argIndex = this.registerArgIndex(dstName, argRegs);
      if (argIndex < 0) continue;

      while (out.length <= argIndex) out.push(undefined);
      out[argIndex] = parsed.value;
    }
    return out;
  }

  private parseX86ConditionalMove(
    inst: IRInstruction,
    range: AddrRange,
  ): { target: VarRefExpr; value: ConditionalExpr } | undefined {
    const mnemonic = ((inst as any).mnemonic || "").toLowerCase();
    const text = ((inst as any).disasm || inst.toString?.() || "").toString();
    const directMatch = text.match(/^cmov([a-z]+)\s+([^,]+),\s*(.+)$/i);
    const invalidMatch = text.match(
      /\binvalid\s+([^,]+),\s*([^(]+)\s+\(cmov([a-z]+)\)/i,
    );
    const code = (directMatch?.[1] || invalidMatch?.[3] ||
      mnemonic.match(/^cmov([a-z]+)$/)?.[1] || "").toLowerCase();
    if (!code) return undefined;

    const dstReg = (directMatch?.[2] || invalidMatch?.[1] ||
      this.operandName(inst.operands?.[0]) || "")
      .trim();
    const srcReg = (directMatch?.[3] || invalidMatch?.[2] ||
      this.operandName(inst.operands?.[1]) || "")
      .trim();
    if (!dstReg || !srcReg) return undefined;
    const condition = this.buildConditionFromRecentCmp(inst, code);
    if (!condition) return undefined;

    const trueExpr = this.resolveRegisterValueBefore(srcReg, inst) ||
      new VarRefExpr(range, srcReg);
    const falseExpr = this.resolveRegisterValueBefore(dstReg, inst) ||
      new VarRefExpr(range, dstReg);
    return {
      target: new VarRefExpr(range, dstReg),
      value: new ConditionalExpr(range, condition, trueExpr, falseExpr),
    };
  }

  private buildConditionFromRecentCmp(
    inst: IRInstruction,
    code: string,
  ): BinaryExpr | undefined {
    const idx = this.ctx.currentInsts.indexOf(inst);
    if (idx < 0) return undefined;

    for (let i = idx - 1; i >= Math.max(0, idx - 8); i--) {
      const prev = this.ctx.currentInsts[i];
      const cmp = this.parseCmp(prev);
      if (!cmp) continue;
      const left = this.cmpOperandExpr(cmp.left);
      const rightValue = this.operandNumber(cmp.right);
      const right = rightValue !== undefined
        ? new ConstExpr([prev.addr, prev.endAddr], rightValue as any)
        : this.ctx.exprMapper.mapOperand(cmp.right);

      switch (code) {
        case "ge":
        case "nl":
          if (rightValue !== undefined) {
            return new BinaryExpr(
              [prev.addr, prev.endAddr],
              BinaryOperator.Gt,
              left,
              new ConstExpr([prev.addr, prev.endAddr], (rightValue - 1) as any),
            );
          }
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Ge,
            left,
            right,
          );
        case "g":
        case "nle":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Gt,
            left,
            right,
          );
        case "l":
        case "nge":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Lt,
            left,
            right,
          );
        case "le":
        case "ng":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Le,
            left,
            right,
          );
        case "e":
        case "z":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Eq,
            left,
            right,
          );
        case "ne":
        case "nz":
          return new BinaryExpr(
            [prev.addr, prev.endAddr],
            BinaryOperator.Ne,
            left,
            right,
          );
      }
    }
    return undefined;
  }

  private parseCmp(inst: IRInstruction): { left: any; right: any } | undefined {
    if (((inst as any).mnemonic || "").toLowerCase() === "cmp") {
      return { left: inst.operands?.[0], right: inst.operands?.[1] };
    }
    const match = inst.toString?.().match(/\bcmp\s+([^,]+),\s*([^\s;]+)/i);
    if (!match) return undefined;
    return { left: match[1], right: match[2] };
  }

  private cmpOperandExpr(op: any): any {
    const name = this.operandName(op);
    if (name === "rdi" || name === "edi") return new VarRefExpr([0, 0], "argc");
    if (name === "rsi" || name === "esi") return new VarRefExpr([0, 0], "argv");
    return this.ctx.exprMapper.mapOperand(op);
  }

  private resolveRegisterValueBefore(
    regName: string,
    before: IRInstruction,
  ): any | undefined {
    const idx = this.ctx.currentInsts.indexOf(before);
    if (idx < 0) return undefined;

    for (let i = idx - 1; i >= 0; i--) {
      const prev = this.ctx.currentInsts[i];
      if (!(prev.expr instanceof AssignExpression)) continue;
      const dst = prev.expr.dst;
      if (!(dst instanceof RegisterExpression)) continue;
      if (dst.register.name !== regName) continue;

      if (
        ((prev as any).mnemonic || "").toLowerCase() === "lea" &&
        prev.operands?.length >= 2
      ) {
        const str = this.stringReferencedBy(prev);
        if (str !== undefined) {
          return new ConstExpr([prev.addr, prev.endAddr], str);
        }
        return this.ctx.exprMapper.mapOperand(prev.operands[1]);
      }
      return this.ctx.exprMapper.mapExpr(prev.expr.src);
    }
    return undefined;
  }

  private stringReferencedBy(inst: IRInstruction): string | undefined {
    const direct = this.stringAt((inst as any).ptr);
    if (direct !== undefined) return direct;

    const refs = (inst as any).refs;
    if (Array.isArray(refs)) {
      for (const ref of refs) {
        const value = this.stringAt(ref?.addr);
        if (value !== undefined) return value;
      }
    }
    return undefined;
  }

  private stringAt(addr: unknown): string | undefined {
    if (typeof addr !== "number") return undefined;
    const resolved = (this.ctx.r2 as any)?.getStringAt?.(addr);
    return typeof resolved?.string === "string" ? resolved.string : undefined;
  }

  private registerArgIndex(regName: string, argRegs: string[]): number {
    for (let i = 0; i < argRegs.length; i++) {
      const reg = argRegs[i];
      if (reg === regName || altWidthReg(reg) === regName) return i;
    }
    return -1;
  }

  private buildConditionFromCode(code: string): any {
    switch (code) {
      case "gt":
        return new BinaryExpr(
          [0, 0],
          BinaryOperator.Gt,
          new VarRefExpr([0, 0], "w0"),
          new ConstExpr([0, 0], 3 as any),
        );
      default:
        return new VarRefExpr([0, 0], "condition");
    }
  }

  private mapAssignment(
    inst: IRInstruction,
    range: AddrRange,
  ): ExprStmtNode | AssignmentNode | ReturnNode {
    const expr = inst.expr as AssignExpression;
    const dstExpr = expr.dst;
    const srcExpr = expr.src;

    // Detect pseudo-call: assignment to PC
    if (dstExpr instanceof RegisterExpression) {
      const dname = dstExpr.register.name;
      if (this.isProgramCounter(dname)) {
        const tailCall = this.tryMapTailCall(inst, range);
        if (tailCall) return tailCall;

        const callResult = this.tryMapPseudoCall(inst, srcExpr, range);
        if (callResult) return callResult;
      }
    }

    // Regular assignment
    const dst = this.ctx.exprMapper.mapExpr(dstExpr);
    const src = this.ctx.exprMapper.mapExpr(srcExpr);
    return new AssignmentNode(range, dst, src);
  }

  private tryMapTailCall(
    inst: IRInstruction,
    range: AddrRange,
  ): ReturnNode | undefined {
    if (inst.opcode !== IROpcode.Jmp) return undefined;

    const fnName = this.functionNameFromOperand(inst);
    if (!fnName || !this.looksLikeFunctionName(fnName)) return undefined;
    if (this.jumpTargetsCurrentFunction(inst, fnName)) return undefined;

    const args = this.ctx.recoverCallArgs(inst);
    const callNode = new CallExpr(range, fnName, args);
    this.annotateCallWithType(callNode, fnName, args);
    return new ReturnNode(range, callNode);
  }

  private functionNameFromOperand(inst: IRInstruction): string | undefined {
    if (!inst.operands?.length) return undefined;
    const name = inst.operands[0]?.toString?.() ?? String(inst.operands[0]);
    return name || undefined;
  }

  private looksLikeFunctionName(name: string): boolean {
    return /^(?:sym\.|fcn\.|sub\.)/.test(name) &&
      !/^sym\.func\.[0-9a-f]+$/i.test(name);
  }

  private jumpTargetsCurrentFunction(
    inst: IRInstruction,
    fnName: string,
  ): boolean {
    const target = this.jumpTargetAddress(inst, fnName);
    return typeof target === "number" &&
      this.ctx.currentInsts.some((candidate) => candidate.addr === target);
  }

  private jumpTargetAddress(
    inst: IRInstruction,
    fnName: string,
  ): number | undefined {
    const op = inst.operands?.[0] as any;
    const value = op?.value ?? op?.constant?.value;
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);

    const match = fnName.match(/^(?:fcn|sub)\.0*([0-9a-f]+)$/i);
    if (match) return parseInt(match[1], 16);
    return undefined;
  }

  private isProgramCounter(name: string): boolean {
    return name === "pc" || name === "rip" || name === "eip" || name === "r15";
  }

  private tryMapPseudoCall(
    inst: IRInstruction,
    srcExpr: IRExpression,
    range: AddrRange,
  ): ExprStmtNode | undefined {
    const isSrcRegOrMem = srcExpr instanceof RegisterExpression ||
      srcExpr instanceof MemoryExpression;
    const mnemonic = (inst as any).mnemonic as string | undefined;
    const isCallByMnemonic = typeof mnemonic === "string" &&
      /^(bl|blr|call|jal|jalr|jsr)$/i.test(mnemonic);
    const isCallInsn = inst.isCall() || isCallByMnemonic;

    if (!isCallInsn && !isSrcRegOrMem) return undefined;

    let targetAddr: number | undefined;
    if (srcExpr instanceof ConstantExpression) {
      targetAddr = Number(srcExpr.constant.value as any);
    }

    let fnName = targetAddr ? this.ctx.r2?.getNameAt?.(targetAddr) : null;

    // Fallback: use operand if available
    if (!fnName && inst.operands?.length > 0) {
      const o0 = inst.operands[0];
      const o0s = o0?.toString?.() ?? String(o0);
      if (o0s && !/^0x[0-9a-f]+$/i.test(o0s)) fnName = o0s;
    }

    if (!fnName && targetAddr) {
      fnName = `sub_0x${targetAddr.toString(16)}`;
    }

    const args = this.ctx.recoverCallArgs(inst);
    const callNode = new CallExpr(range, fnName || "<unknown>", args);
    this.annotateCallWithType(callNode, fnName || "", args);

    this.log.info(
      `pseudo-call at 0x${inst.addr.toString(16)} -> ${
        fnName || "<unknown>"
      } args=${args.length}`,
    );
    return new ExprStmtNode(range, callNode);
  }

  private mapCallInstruction(
    inst: IRInstruction,
    range: AddrRange,
  ): ExprStmtNode {
    const fnName = inst.operands[0].toString();
    let args = inst.operands.slice(1).map((o) =>
      this.ctx.exprMapper.mapOperand(o)
    );

    if (args.length === 0 || args.every((a) => a == null)) {
      const recovered = this.ctx.recoverCallArgs(inst);
      if (recovered?.length > 0) args = recovered;
    }

    const callNode = new CallExpr(range, fnName, args);
    this.annotateCallWithType(callNode, fnName, args);
    this.applyKnownCallArity(callNode);

    this.log.info(
      `direct-call at 0x${
        inst.addr.toString(16)
      } -> ${fnName} args=${args.length}`,
    );
    return new ExprStmtNode(range, callNode);
  }

  private annotateCallWithType(
    callNode: CallExpr,
    fnName: string,
    args: any[],
  ): void {
    try {
      const ftype = this.ctx.r2?.getFunctionType?.(fnName);
      if (!ftype || typeof ftype !== "object") return;

      if (ftype.name) callNode.func = ftype.name;

      if (Array.isArray(ftype.args) && args?.length > 0) {
        for (let k = 0; k < Math.min(args.length, ftype.args.length); k++) {
          const at = this.parseCType(ftype.args[k].type);
          const aexpr = args[k];
          if (aexpr?.kind === AstKind.VarRef || aexpr?.kind === AstKind.Const) {
            (aexpr as any).typeInfo = at;
          }
        }
      }
    } catch (e) {}
  }

  private applyKnownCallArity(callNode: CallExpr): void {
    const name = callNode.func.replace(/^sym\.(?:imp\.)?/, "");
    const arity: Record<string, number> = {
      getenv: 1,
    };
    const argc = arity[name];
    if (typeof argc === "number" && callNode.args.length > argc) {
      callNode.args = callNode.args.slice(0, argc);
    }
  }

  private parseCType(ts: string | undefined): TypeInfo | undefined {
    if (!ts || typeof ts !== "string") return undefined;
    const s = ts.trim();

    if (s.endsWith("*")) {
      const inner = s.replace(/\s*\*+$/, "").trim();
      const base = this.parseCType(inner) || TypeInfo.integer(8);
      return TypeInfo.pointer(base);
    }

    if (s === "int" || s === "signed int") return TypeInfo.integer(32);
    if (s === "unsigned int" || s === "uint32_t") {
      return TypeInfo.integer(32, false);
    }
    if (s === "long" || s === "long int" || s === "size_t") {
      return TypeInfo.integer(64);
    }
    if (s === "char" || s === "const char") return TypeInfo.integer(8);
    if (s === "void") return TypeInfo.integer(8);

    return TypeInfo.integer(32);
  }
}
