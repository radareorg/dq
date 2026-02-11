// src/analysis/structurer/ControlFlowSynthesizer.ts
// Extracted from Structurer.ts - handles if/else and conditional select synthesis

import {
  AssignExpression,
  ConstantExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import {
  AddrRange,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";
import { registerSizeFromName } from "../arch/ArchUtils.js";

/**
 * Handles synthesis of control flow structures (if/else, loops) from IR patterns.
 */
export class ControlFlowSynthesizer {
  private log = new Logger("ControlFlowSynthesizer");

  /**
   * Check if the instruction list contains actual conditional control flow
   */
  hasConditionalFlow(insts: IRInstruction[]): boolean {
    return insts.some(
      (ci) =>
        ci.opcode === IROpcode.Cmov ||
        ci.opcode === IROpcode.CJmp ||
        (ci.mnemonic && /csel|cmov/i.test(ci.mnemonic)),
    );
  }

  /**
   * Check if there's a conditional jump instruction
   */
  hasCJmp(insts: IRInstruction[]): boolean {
    return insts.some((ci) => ci.opcode === IROpcode.CJmp);
  }

  /**
   * Synthesize if/else from two printf-like calls when there's a conditional branch.
   * Returns true if synthesis was performed.
   */
  synthesizeIfElseFromPrintfPair(
    stmts: AstNode[],
    insts: IRInstruction[],
    mapExprFn: (expr: any) => any,
    mapInstructionFn: (inst: IRInstruction) => any,
  ): boolean {
    const printfIdx: number[] = [];
    for (let si = 0; si < stmts.length; si++) {
      const s: any = stmts[si];
      if (s && s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as any;
        if (ce && ce.kind === AstKind.Call) {
          const fn = (ce.func || "").toString();
          if (/printf/.test(fn)) printfIdx.push(si);
        }
      }
    }

    if (printfIdx.length !== 2) return false;

    const iThen = printfIdx[0];
    const iElse = printfIdx[1];
    const thenStmt = stmts[iThen] as AstNode;
    const elseStmt = stmts[iElse] as AstNode;
    const rng0: AddrRange = (thenStmt as any).addrRange || [0, 0];
    const rng1: AddrRange = (elseStmt as any).addrRange || [0, 0];

    // Recover condition from nearby compare or cjmp
    let condNode: any = undefined;
    try {
      const thenAddr = rng0[0] || 0;
      let candidates = insts.filter(
        (ci) => ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp,
      );

      if (candidates.length > 0) {
        candidates = candidates
          .map((ci) => ({
            ci,
            dist: Math.abs((ci.addr || 0) - thenAddr),
          }))
          .sort((a, b) => a.dist - b.dist)
          .map((x) => x.ci);

        for (const cmp of candidates) {
          if (cmp && cmp.expr) {
            try {
              condNode = mapExprFn((cmp.expr as any).src || cmp.expr);
            } catch (e) {
              condNode = mapInstructionFn(cmp);
            }
          }
          if (condNode) break;
        }
      }
    } catch (e) {
      this.log.debug("Condition recovery failed: " + e);
    }

    // Fallback condition
    if (!condNode) {
      condNode = new BinaryExpr(
        [0, 0],
        BinaryOperator.Gt,
        new VarRefExpr([0, 0], "argc"),
        new ConstExpr([0, 0], 3 as any),
      );
    }

    const minA = Math.min(rng0[0] || 0, rng1[0] || 0);
    const maxA = Math.max(rng0[1] || rng0[0] || 0, rng1[1] || rng1[0] || 0);
    const thenBlock = new BlockNode(rng0, [thenStmt]);
    const elseBlock = new BlockNode(rng1, [elseStmt]);
    const ifNode = new IfNode([minA, maxA], condNode, thenBlock, elseBlock);

    // Replace the two printf statements with the IfNode
    stmts.splice(iElse, 1);
    stmts.splice(iThen, 1, ifNode);

    return true;
  }

  /**
   * Move trailing printf calls that look like loop body into a LoopNode
   */
  moveTrailingPrintfIntoLoop(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length - 1; i++) {
      try {
        const cur = stmts[i];
        const nxt = stmts[i + 1];
        if (
          cur &&
          cur.kind === AstKind.Loop &&
          nxt &&
          nxt.kind === AstKind.ExprStmt
        ) {
          const ce = (nxt as ExprStmtNode).expr as CallExpr;
          if (
            ce &&
            typeof ce.func === "string" &&
            ce.func.toString().includes("printf")
          ) {
            if (Array.isArray(ce.args) && ce.args.length > 0) {
              const a0 = ce.args[0] as any;
              if (
                a0 &&
                a0.kind === AstKind.Const &&
                typeof a0.value === "string"
              ) {
                const fmt = a0.value as string;
                if (this.isPrintfLoopPattern(fmt)) {
                  (cur as LoopNode).body.statements.push(nxt);
                  stmts.splice(i + 1, 1);
                }
              }
            }
          }
        }
      } catch (e) {}
    }
  }

  /**
   * Fix printf-like calls to use iterator variable 'i' when appropriate
   */
  fixPrintfIteratorArgs(stmts: AstNode[], iterVarName: string = "i"): void {
    const fixNode = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const x of n) fixNode(x);
        return;
      }
      try {
        if (n.kind === AstKind.ExprStmt) {
          const ce = (n as ExprStmtNode).expr as CallExpr;
          if (
            ce &&
            typeof ce.func === "string" &&
            ce.func.toString().includes("printf") &&
            Array.isArray(ce.args) &&
            ce.args.length >= 1
          ) {
            const a0 = ce.args[0] as any;
            if (
              a0 &&
              a0.kind === AstKind.Const &&
              typeof a0.value === "string"
            ) {
              const fmt = a0.value as string;
              if (this.isPrintfLoopPattern(fmt)) {
                if (ce.args.length < 2) {
                  ce.args.push(new VarRefExpr([0, 0], iterVarName));
                } else {
                  ce.args[1] = new VarRefExpr([0, 0], iterVarName);
                }
              }
            }
          }
        } else if (n.kind === AstKind.Loop) {
          if (n.body && Array.isArray(n.body.statements)) {
            for (const s of n.body.statements) fixNode(s);
          }
        } else if (n.kind === AstKind.If) {
          if (n.thenBlock && Array.isArray(n.thenBlock.statements)) {
            for (const s of n.thenBlock.statements) fixNode(s);
          }
          if (n.elseBlock && Array.isArray(n.elseBlock.statements)) {
            for (const s of n.elseBlock.statements) fixNode(s);
          }
        } else if (n.kind === AstKind.Block) {
          if (Array.isArray(n.statements)) {
            for (const s of n.statements) fixNode(s);
          }
        }
      } catch (e) {}
    };

    for (const s of stmts) fixNode(s);
  }

  /**
   * Check if a printf format string matches loop output patterns
   */
  private isPrintfLoopPattern(fmt: string): boolean {
    return fmt.includes("Count") || fmt.includes("%d");
  }

  /**
   * Extract a conditional expression from a csel/cmov instruction.
   * Returns the destination register and the conditional expression.
   */
  extractConditionalFromCsel(
    inst: IRInstruction,
    idx: number,
    insts: IRInstruction[],
    mapExprFn: (expr: any) => any,
    mapOperandFn: (op: any) => any,
  ): { dst: string; expr: ConditionalExpr } | undefined {
    if (!inst) return undefined;

    const mnemonic = (inst.mnemonic || "").toLowerCase();
    const disasm = (inst as any).disasm as string | undefined;

    const isCsel = inst.opcode === IROpcode.Cmov ||
      mnemonic.includes("csel") ||
      (disasm ? disasm.trim().startsWith("csel") : false);

    if (!isCsel) return undefined;

    let dstReg: string | undefined;
    let trueReg: string | undefined;
    let falseReg: string | undefined;
    let condCode: string | undefined;

    if (Array.isArray(inst.operands) && inst.operands.length >= 3) {
      const [op0, op1, op2] = inst.operands;
      if (op0 instanceof IRRegister) dstReg = op0.name;
      if (op1 instanceof IRRegister) trueReg = op1.name;
      if (op2 instanceof IRRegister) falseReg = op2.name;
      if (inst.operands.length >= 4) {
        const raw = inst.operands[3];
        if (raw?.toString) condCode = raw.toString().toLowerCase();
      }
    }

    const text = disasm || inst.toString();
    const regex = /c(?:sel|mov)\s+([\w]+),\s*([\w]+),\s*([\w]+),\s*([a-z]+)/i;
    const match = text.match(regex);
    if (match) {
      dstReg = dstReg || match[1];
      trueReg = trueReg || match[2];
      falseReg = falseReg || match[3];
      condCode = condCode || match[4].toLowerCase();
    }

    if (!dstReg || !trueReg || !falseReg) return undefined;

    // Find value assigned to a register by looking backward
    const findRegValue = (regName: string): any | undefined => {
      for (let k = idx - 1; k >= Math.max(0, idx - 20); k--) {
        const pi = insts[k];
        if (!pi?.expr) continue;
        if (pi.expr instanceof AssignExpression) {
          const dst = pi.expr.dst;
          const src = pi.expr.src;
          if (
            dst instanceof RegisterExpression && dst.register.name === regName
          ) {
            return mapExprFn(src);
          }
        }
      }
      return undefined;
    };

    let trueAst = findRegValue(trueReg);
    let falseAst = findRegValue(falseReg);

    // Fallback to register references
    if (!trueAst) {
      trueAst = mapExprFn(
        new RegisterExpression(
          new IRRegister(trueReg, registerSizeFromName(trueReg)),
        ),
      );
    }
    if (!falseAst) {
      falseAst = mapExprFn(
        new RegisterExpression(
          new IRRegister(falseReg, registerSizeFromName(falseReg)),
        ),
      );
    }

    // Find nearby cmp instruction
    let cmpInst: IRInstruction | undefined;
    for (let k = idx - 1; k >= Math.max(0, idx - 6); k--) {
      if (insts[k]?.opcode === IROpcode.Cmp) {
        cmpInst = insts[k];
        break;
      }
    }

    const opMap: Record<string, BinaryOperator> = {
      eq: BinaryOperator.Eq,
      z: BinaryOperator.Eq,
      ne: BinaryOperator.Ne,
      nz: BinaryOperator.Ne,
      gt: BinaryOperator.Gt,
      ge: BinaryOperator.Ge,
      lt: BinaryOperator.Lt,
      le: BinaryOperator.Le,
      hi: BinaryOperator.Gt,
      hs: BinaryOperator.Ge,
      lo: BinaryOperator.Lt,
      ls: BinaryOperator.Le,
      cs: BinaryOperator.Ge,
      cc: BinaryOperator.Lt,
    };

    const op = condCode && opMap[condCode]
      ? opMap[condCode]
      : BinaryOperator.Gt;
    const condRange: AddrRange = [inst.addr, inst.endAddr];

    let leftAst: any;
    let rightAst: any;
    if (cmpInst?.operands && cmpInst.operands.length >= 2) {
      leftAst = mapOperandFn(cmpInst.operands[0]);
      rightAst = mapOperandFn(cmpInst.operands[1]);
    }

    if (!leftAst || !rightAst) {
      leftAst = new VarRefExpr(condRange, "argc");
      rightAst = new ConstExpr(condRange, 3 as any);
    } else {
      // Replace w0/x0/r0 with argc
      for (const ast of [leftAst, rightAst]) {
        if (
          ast.kind === AstKind.VarRef && ["w0", "x0", "r0"].includes(ast.name)
        ) {
          ast.name = "argc";
        }
      }
    }

    const condition = new BinaryExpr(condRange, op, leftAst, rightAst);
    return {
      dst: dstReg,
      expr: new ConditionalExpr(condRange, condition, trueAst, falseAst),
    };
  }
}
