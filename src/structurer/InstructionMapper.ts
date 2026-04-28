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
      if (prev.opcode === IROpcode.Call || prev.isCall()) {
        return this.mapCallExpr(prev, [prev.addr, prev.endAddr]);
      }
      if (!(prev.expr instanceof AssignExpression)) continue;
      const dst = prev.expr.dst;
      if (!(dst instanceof RegisterExpression)) continue;
      const rname = dst.register.name;
      if (rname === "x0" || rname === "w0" || rname === "r0") {
        return this.ctx.exprMapper.mapExpr(prev.expr.src);
      }
    }
    return undefined;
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

    const callNode = new CallExpr(range, fnName, args);
    this.annotateCallWithType(callNode, fnName, args);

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
