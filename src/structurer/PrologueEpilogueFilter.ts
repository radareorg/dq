// src/analysis/structurer/PrologueEpilogueFilter.ts
// Extracted from Structurer.ts - handles removal of prologue/epilogue code

import {
  AddrRange,
  AssignmentNode,
  AstKind,
  AstNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  MemExpr,
  ReturnNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import {
  isPrologueOrSpecialReg,
  isReturnReg,
  STACK_BASES,
} from "../arch/ArchUtils.js";

/**
 * Filters out prologue and epilogue instructions from the AST.
 */
export class PrologueEpilogueFilter {
  /**
   * Filter statements to remove prologue/epilogue code (stack/frame manipulations)
   */
  filter(stmts: AstNode[]): AstNode[] {
    const filtered: AstNode[] = [];

    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];

      if (s.kind === AstKind.Assignment) {
        const a = s as AssignmentNode;

        // Remove stack/frame pointer manipulations
        if (a.target instanceof VarRefExpr) {
          const name = (a.target as VarRefExpr).name;
          if (isPrologueOrSpecialReg(name)) continue;
        }

        // Remove stores to stack locals or lr/wzr saves
        if (a.target instanceof MemExpr) {
          const inner = (a.target as MemExpr).expr.toString();
          const hasStackBase = Array.from(STACK_BASES).some((b) =>
            inner.includes(b)
          );
          if (hasStackBase || inner.includes("lr") || inner.includes("wzr")) {
            continue;
          }
        }
      }
      filtered.push(s);
    }

    return filtered;
  }

  /**
   * Remove redundant x0/w0 assignment immediately before call if arg is same
   */
  removeRedundantArgAssignments(stmts: AstNode[]): void {
    for (let i = 1; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as CallExpr;
        if (
          ce &&
          ce.args &&
          ce.args.length > 0 &&
          ce.args[0] instanceof ConstExpr
        ) {
          const prev = stmts[i - 1] as AssignmentNode | undefined;
          if (
            prev &&
            prev.kind === AstKind.Assignment &&
            prev.target instanceof VarRefExpr
          ) {
            const pname = (prev.target as VarRefExpr).name;
            if (isReturnReg(pname) && prev.value instanceof ConstExpr) {
              if (
                String((prev.value as ConstExpr).value) ===
                  String((ce.args[0] as ConstExpr).value)
              ) {
                stmts.splice(i - 1, 1);
                i--;
              }
            }
          }
        }
      }
    }
  }

  /**
   * Remove numeric x0/w0 assignments that precede calls
   */
  removeNumericArgAssignments(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length - 1; i++) {
      const cur = stmts[i];
      const nxt = stmts[i + 1];
      if (cur.kind === AstKind.Assignment && nxt.kind === AstKind.ExprStmt) {
        const a = cur as AssignmentNode;
        if (
          a.target instanceof VarRefExpr &&
          (a.target as VarRefExpr).name.match(/^x\d+|^w\d+/)
        ) {
          const tname = (a.target as VarRefExpr).name;
          if (isReturnReg(tname) && a.value instanceof ConstExpr) {
            stmts.splice(i, 1);
            i--;
          }
        }
      }
    }
  }

  /**
   * Fix return expression: if return has no expr, find last assignment to x0/w0
   */
  fixReturnExpression(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind === AstKind.Return) {
        const r = s as ReturnNode;
        if (!r.expr) {
          // scan backwards
          for (let j = i - 1; j >= 0; j--) {
            const prev = stmts[j];
            if (prev.kind === AstKind.Assignment) {
              const a = prev as AssignmentNode;
              if (a.target instanceof VarRefExpr) {
                const nm = (a.target as VarRefExpr).name;
                if (nm === "x0" || nm === "w0" || nm === "r0") {
                  r.expr = a.value as any;
                  break;
                }
              }
            }
          }
          // default return 0
          if (!r.expr) r.expr = new ConstExpr([0, 0], 0 as any);
        }
      }
    }
  }

  /**
   * Reduce statements to only meaningful ones (calls, loops, ifs, returns, declarations)
   */
  reduceToMeaningful(stmts: AstNode[]): AstNode[] {
    return stmts.filter((s) => {
      if (s.kind === AstKind.ExprStmt) {
        const es = s as ExprStmtNode;
        return es.expr && (es.expr as any).kind === AstKind.Call;
      }
      return (
        s.kind === AstKind.Return ||
        s.kind === AstKind.VariableDecl ||
        s.kind === AstKind.Loop ||
        s.kind === AstKind.If ||
        s.kind === AstKind.Switch
      );
    });
  }
}
