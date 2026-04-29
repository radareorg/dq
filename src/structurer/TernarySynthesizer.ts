// src/structurer/TernarySynthesizer.ts
// Extracted from Structurer.ts - handles synthesis of ternary initializers

import { IRInstruction } from "../ir/IR.js";
import { TypeInfo } from "../ir/IR.js";
import {
  ArrayAccessExpr,
  AstKind,
  AstNode,
  BinaryExpr,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { STACK_BASES } from "../arch/ArchUtils.js";
import { Logger } from "../utils/Logger.js";
import { SlotAnalyzer, SlotInfo } from "./SlotAnalyzer.js";
import { LocalVarMapper } from "./LocalVarMapper.js";
import { ControlFlowSynthesizer } from "./ControlFlowSynthesizer.js";

/**
 * Synthesizes ternary initializers for variables that are conditionally
 * assigned from argv[1] or a default string literal.
 */
export class TernarySynthesizer {
  private log = new Logger("TernarySynthesizer");
  private slotAnalyzer = new SlotAnalyzer();
  private localVarMapper = new LocalVarMapper();
  private cfSynthesizer = new ControlFlowSynthesizer();

  /**
   * Create a standard ternary initializer: (argc > 1) ? argv[1] : defaultStr
   */
  createArgvTernary(defaultStr: string): ConditionalExpr {
    const cond = new BinaryExpr(
      [0, 0],
      BinaryOperator.Gt,
      new VarRefExpr([0, 0], "argc"),
      new ConstExpr([0, 0], 1 as any),
    );
    const trueExpr = new ArrayAccessExpr(
      [0, 0],
      new VarRefExpr([0, 0], "argv"),
      new ConstExpr([0, 0], 1 as any),
    );
    const falseExpr = new ConstExpr([0, 0], defaultStr as any);
    return new ConditionalExpr([0, 0], cond, trueExpr, falseExpr);
  }

  /**
   * Create a VariableDeclNode with a ternary initializer
   */
  createTernaryDecl(varName: string, defaultStr: string): VariableDeclNode {
    const t = TypeInfo.pointer(TypeInfo.integer(8));
    const init = this.createArgvTernary(defaultStr);
    return new VariableDeclNode([0, 0], varName, t as any, init);
  }

  /**
   * Find and synthesize ternary initializers for stack slots
   * that have both a constant string and a load (conditional assignment pattern).
   * Returns array of VariableDeclNode to insert.
   */
  synthesizeFromSlots(
    insts: IRInstruction[],
    localVarMap: Map<string, string>,
  ): VariableDeclNode[] {
    const decls: VariableDeclNode[] = [];

    if (!this.cfSynthesizer.hasConditionalFlow(insts)) {
      return decls;
    }

    const slots = this.slotAnalyzer.collectSlots(insts);
    const candidate = this.slotAnalyzer.findTernaryCandidate(slots);

    if (candidate) {
      const baseName = this.localVarMapper.generateUniqueName(
        localVarMap,
        "arg",
      );

      // Update all keys matching same absolute offset across common bases
      const parts = candidate.key.split(":");
      const off = Number(parts[1]);
      for (const b of Array.from(STACK_BASES)) {
        localVarMap.set(`${b}:${off}`, baseName);
        localVarMap.set(`${b}:${-off}`, baseName);
      }

      this.log.debug(
        `Synthesizing ternary initializer for local ${baseName} with default '${candidate.constVal}'`,
      );
      decls.push(this.createTernaryDecl(baseName, candidate.constVal!));
    }

    return decls;
  }

  /**
   * Post-pass: update existing variable declaration with ternary initializer
   * if we find a suitable candidate slot.
   */
  updateDeclWithTernary(
    stmts: AstNode[],
    insts: IRInstruction[],
    localVarMap: Map<string, string>,
  ): void {
    if (!this.cfSynthesizer.hasConditionalFlow(insts)) {
      return;
    }

    const slots = this.slotAnalyzer.collectSlots(insts);
    const cand = this.slotAnalyzer.findTernaryCandidate(slots);

    if (cand) {
      const vname = this.resolveVarName(cand, localVarMap);
      this.ensureTernaryDecl(stmts, vname, cand.constVal!);
      return;
    }

    // Fallback: infer from printf pattern
    this.synthesizeFromPrintfPattern(stmts, insts);
  }

  private resolveVarName(
    cand: SlotInfo,
    localVarMap: Map<string, string>,
  ): string {
    let vname = localVarMap.get(cand.key);
    if (!vname) {
      const off = Number(cand.key.split(":")[1]);
      for (const [k, nm] of localVarMap.entries()) {
        const kof = Number(k.split(":")[1]);
        if (!isNaN(kof) && Math.abs(kof) === Math.abs(off)) {
          vname = nm;
          break;
        }
      }
    }
    return vname || "arg";
  }

  private ensureTernaryDecl(
    stmts: AstNode[],
    vname: string,
    constVal: string,
  ): void {
    let vd = stmts.find(
      (s: any) => s?.kind === AstKind.VariableDecl && s.name === vname,
    ) as VariableDeclNode | undefined;

    if (!vd) {
      const t = TypeInfo.pointer(TypeInfo.integer(8));
      vd = new VariableDeclNode([0, 0], vname, t as any, undefined);
      stmts.unshift(vd);
    }

    vd.initializer = this.createArgvTernary(constVal);
  }

  /**
   * Fallback: infer ternary from printf("...%s...", var) pattern
   */
  private synthesizeFromPrintfPattern(
    stmts: AstNode[],
    insts: IRInstruction[],
  ): void {
    const { varName, fmtString, defaultString, argNode } = this
      .findPrintfVarArg(
        stmts,
      );
    if (!varName) return;

    const defStr = defaultString ||
      this.findNonFormatStringLiteral(insts, fmtString);
    if (!defStr) return;

    this.ensureTernaryDecl(stmts, varName, defStr);
    if (argNode) {
      const { call, argIndex } = argNode;
      call.args[argIndex] = new VarRefExpr([0, 0], varName);
    }
    this.log.debug(
      `Fallback initializer synthesized for ${varName} default '${defStr}' via printf pattern`,
    );
  }

  private findPrintfVarArg(
    stmts: AstNode[],
  ): {
    varName?: string;
    fmtString?: string;
    defaultString?: string;
    argNode?: { call: any; argIndex: number };
  } {
    for (const s of stmts) {
      if (s.kind !== AstKind.ExprStmt) continue;
      const ce = (s as any).expr;
      if (!ce || ce.kind !== AstKind.Call) continue;
      if (!/printf/.test((ce.func || "").toString())) continue;
      if (!Array.isArray(ce.args) || ce.args.length < 2) continue;

      const a0 = ce.args[0];
      const a1 = ce.args[1];

      let fmtString: string | undefined;
      if (a0?.kind === AstKind.Const && typeof a0.value === "string") {
        fmtString = a0.value;
      }

      if (a1?.kind === AstKind.VarRef) {
        return { varName: a1.name, fmtString };
      }
      if (a1?.kind === AstKind.Const && typeof a1.value === "string") {
        return {
          varName: "arg",
          fmtString,
          defaultString: a1.value,
          argNode: { call: ce, argIndex: 1 },
        };
      }
    }
    return {};
  }

  private findNonFormatStringLiteral(
    insts: IRInstruction[],
    fmtString?: string,
  ): string | undefined {
    for (const inst of insts) {
      const expr = (inst as any).expr;
      if (!expr || expr.constructor.name !== "AssignExpression") continue;
      const src = expr.src;
      if (!src || src.constructor.name !== "ConstantExpression") continue;
      const resolved = (src.constant as any)?.resolvedString;
      if (resolved && (!fmtString || resolved !== fmtString)) {
        return resolved;
      }
    }
    return undefined;
  }
}
