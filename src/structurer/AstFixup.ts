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
  IfNode,
  ReturnNode,
  VariableDeclNode,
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

    stmts.push(new ReturnNode([endAddr, endAddr], new ConstExpr([0, 0], 0)));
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
