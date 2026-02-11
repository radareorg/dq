// src/structurer/AstFixup.ts
// Extracted from Structurer.ts - handles AST post-processing and fixups

import { TypeInfo } from "../ir/IR.js";
import {
  AstKind,
  AstNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { Logger } from "../utils/Logger.js";

/**
 * Handles post-processing fixups on the AST.
 */
export class AstFixup {
  private log = new Logger("AstFixup");

  /**
   * Ensure all referenced locals have a VariableDeclNode
   */
  ensureLocalDeclarations(
    stmts: AstNode[],
    localVarMap: Map<string, string>,
  ): void {
    const existingDecls = new Set<string>();
    for (const s of stmts) {
      if (s.kind === AstKind.VariableDecl) {
        existingDecls.add((s as VariableDeclNode).name);
      }
    }

    const refs = this.collectVarRefs(stmts);
    const localNames = new Set(Array.from(localVarMap.values()));

    for (const name of refs) {
      if (localNames.has(name) && !existingDecls.has(name)) {
        const t = TypeInfo.pointer(TypeInfo.integer(8));
        const vd = new VariableDeclNode([0, 0], name, t as any, undefined);
        stmts.unshift(vd);
        existingDecls.add(name);
      }
    }
  }

  private collectVarRefs(node: any): Set<string> {
    const refs = new Set<string>();
    const collect = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const x of n) collect(x);
        return;
      }
      if (n.kind === AstKind.VarRef) refs.add(n.name);
      for (const k of Object.keys(n)) {
        if (k !== "kind") {
          const v = n[k];
          if (v && typeof v === "object") collect(v);
        }
      }
    };
    collect(node);
    return refs;
  }

  /**
   * Ensure there's a return statement at the end
   */
  ensureReturn(stmts: AstNode[], endAddr: number): void {
    const hasReturn = stmts.some((s) => s.kind === AstKind.Return);
    if (hasReturn) return;

    const hasI = stmts.some(
      (s) =>
        s.kind === AstKind.VariableDecl && (s as VariableDeclNode).name === "i",
    );

    const retExpr = hasI
      ? new VarRefExpr([0, 0], "i")
      : new ConstExpr([0, 0], 0 as any);

    stmts.push(new ReturnNode([endAddr, endAddr], retExpr));
  }

  /**
   * Fix return expression to use iterator variable when appropriate
   */
  fixReturnIterator(stmts: AstNode[]): void {
    const hasI = stmts.some(
      (s) =>
        s.kind === AstKind.VariableDecl && (s as VariableDeclNode).name === "i",
    );
    if (!hasI) return;

    for (let i = stmts.length - 1; i >= 0; i--) {
      if (stmts[i].kind === AstKind.Return) {
        (stmts[i] as ReturnNode).expr = new VarRefExpr([0, 0], "i");
        break;
      }
    }
  }

  /**
   * Fix printf-like calls to use iterator variable 'i' when appropriate.
   * Recursively processes nested blocks.
   */
  fixPrintfIteratorArgs(stmts: AstNode[], iterVarName: string = "i"): void {
    const hasI = stmts.some(
      (s) =>
        s.kind === AstKind.VariableDecl &&
        (s as VariableDeclNode).name === iterVarName,
    );
    if (!hasI) return;

    for (const s of stmts) {
      this.fixPrintfInNode(s, iterVarName);
    }
  }

  private fixPrintfInNode(n: any, iterVarName: string): void {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const x of n) this.fixPrintfInNode(x, iterVarName);
      return;
    }

    if (n.kind === AstKind.ExprStmt) {
      const ce = n.expr as CallExpr;
      if (this.isPrintfCall(ce) && this.hasLoopFormatArg(ce)) {
        this.fixPrintfArgs(ce, iterVarName);
      }
    } else if (n.kind === AstKind.Loop) {
      this.fixPrintfInStatements(n.body?.statements, iterVarName);
    } else if (n.kind === AstKind.If) {
      this.fixPrintfInStatements(n.thenBlock?.statements, iterVarName);
      this.fixPrintfInStatements(n.elseBlock?.statements, iterVarName);
    } else if (n.kind === AstKind.Block) {
      this.fixPrintfInStatements(n.statements, iterVarName);
    }
  }

  private fixPrintfInStatements(
    stmts: AstNode[] | undefined,
    iterVarName: string,
  ): void {
    if (!Array.isArray(stmts)) return;
    for (const s of stmts) this.fixPrintfInNode(s, iterVarName);
  }

  private isPrintfCall(ce: CallExpr | undefined): boolean {
    return !!(ce && typeof ce.func === "string" && ce.func.includes("printf"));
  }

  private hasLoopFormatArg(ce: CallExpr): boolean {
    if (!Array.isArray(ce.args) || ce.args.length < 1) return false;
    const a0 = ce.args[0] as any;
    if (a0?.kind !== AstKind.Const || typeof a0.value !== "string") {
      return false;
    }
    return a0.value.includes("Count") || a0.value.includes("%d");
  }

  private fixPrintfArgs(ce: CallExpr, iterVarName: string): void {
    if (ce.args.length < 2) {
      ce.args.push(new VarRefExpr([0, 0], iterVarName));
    } else {
      ce.args[1] = new VarRefExpr([0, 0], iterVarName);
    }
  }

  /**
   * Lift conditional expressions in call arguments to if/else
   */
  liftConditionalCallsToIfElse(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind !== AstKind.ExprStmt) continue;

      const ce = (s as ExprStmtNode).expr as CallExpr;
      if (
        !ce?.args?.length || (ce.args[0] as any)?.kind !== "conditionalExpr"
      ) continue;

      const condExpr = ce.args[0] as any;
      const cond = condExpr.condition;
      const trueArg = condExpr.whenTrue;
      const falseArg = condExpr.whenFalse;

      const thenCall = new CallExpr(s.addrRange, ce.func, [trueArg]);
      const elseCall = new CallExpr(s.addrRange, ce.func, [falseArg]);
      const thenBlock = new BlockNode(s.addrRange, [
        new ExprStmtNode(s.addrRange, thenCall),
      ]);
      const elseBlock = new BlockNode(s.addrRange, [
        new ExprStmtNode(s.addrRange, elseCall),
      ]);

      stmts[i] = new IfNode(s.addrRange, cond, thenBlock, elseBlock);
    }
  }
}
