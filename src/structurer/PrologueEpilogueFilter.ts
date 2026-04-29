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
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { TypeInfo } from "../ir/IR.js";
import {
  altWidthReg,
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
          if (this.exprContainsCall(a.value)) {
            filtered.push(s);
            continue;
          }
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
                if (isReturnReg(nm)) {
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

  foldReturnRegisterUses(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind !== AstKind.Return) continue;

      const r = s as ReturnNode;
      const producer = this.findPriorCall(stmts, i);
      if (!producer) continue;

      r.expr = this.replaceReturnRegsWithCall(r.expr, producer) as any;
    }
  }

  foldCallResultsIntoAssignments(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind !== AstKind.ExprStmt) continue;

      const expr = (s as ExprStmtNode).expr;
      if (!expr || expr.kind !== AstKind.Call) continue;

      const call = expr as CallExpr;
      const aliases = new Set<string>();
      for (const reg of ["x0", "w0", "r0", "eax", "rax"]) {
        this.addAlias(aliases, reg);
      }
      const removeIdx = new Set<number>([i]);
      let folded = false;

      for (let j = i + 1; j < Math.min(stmts.length, i + 8); j++) {
        const next = stmts[j];
        if (
          next.kind === AstKind.ExprStmt ||
          next.kind === AstKind.Return ||
          next.kind === AstKind.If ||
          next.kind === AstKind.Loop ||
          next.kind === AstKind.Switch
        ) {
          break;
        }
        if (next.kind !== AstKind.Assignment) continue;

        const assignment = next as AssignmentNode;
        const targetName = assignment.target instanceof VarRefExpr
          ? assignment.target.name
          : undefined;
        const valueName = assignment.value instanceof VarRefExpr
          ? assignment.value.name
          : undefined;

        if (targetName && isReturnReg(targetName)) {
          break;
        }

        if (
          targetName && valueName && aliases.has(valueName) &&
          /^([wx]\d+|[er]?[abcd]x|[er]?[sd]i|[er]?[sb]p|r\d+d?)$/.test(
            targetName,
          )
        ) {
          this.addAlias(aliases, targetName);
          removeIdx.add(j);
          continue;
        }

        if (valueName && aliases.has(valueName)) {
          assignment.value = call;
          folded = true;
          break;
        }

        if (
          targetName && this.exprUsesAnyReturnAlias(assignment.value, aliases)
        ) {
          assignment.value = this.replaceReturnAliasesWithCall(
            assignment.value,
            aliases,
            call,
          ) as any;
          folded = true;
          break;
        }
      }

      if (!folded) continue;

      for (const idx of Array.from(removeIdx).sort((a, b) => b - a)) {
        stmts.splice(idx, 1);
        if (idx <= i) i--;
      }
    }
  }

  materializeStandaloneCallResults(stmts: AstNode[]): void {
    const usedNames = this.collectNames(stmts);

    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind !== AstKind.ExprStmt) continue;

      const expr = (s as ExprStmtNode).expr;
      if (!expr || expr.kind !== AstKind.Call) continue;

      const call = expr as CallExpr;
      const baseName = this.pointerReturnCallBaseName(call);
      if (!baseName) continue;

      const varName = this.makeUniqueName(baseName, usedNames);
      usedNames.add(varName);
      stmts[i] = new VariableDeclNode(
        [0, 0],
        varName,
        this.charPtrType() as any,
        call,
      );
    }

    for (let i = 0; i < stmts.length; i++) {
      const generated: VariableDeclNode[] = [];
      this.replaceNestedPointerCalls(stmts[i], usedNames, generated, true);
      if (generated.length > 0) {
        stmts.splice(i, 0, ...generated);
        i += generated.length;
      }
    }
  }

  private replaceNestedPointerCalls(
    node: any,
    usedNames: Set<string>,
    generated: VariableDeclNode[],
    isRoot = false,
  ): any {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        node[i] = this.replaceNestedPointerCalls(node[i], usedNames, generated);
      }
      return node;
    }

    if (!isRoot && node.kind === AstKind.Call) {
      const call = node as CallExpr;
      const baseName = this.pointerReturnCallBaseName(call);
      if (baseName) {
        const varName = this.makeUniqueName(baseName, usedNames);
        usedNames.add(varName);
        generated.push(
          new VariableDeclNode(
            [0, 0],
            varName,
            this.charPtrType() as any,
            call,
          ),
        );
        return new VarRefExpr(call.addrRange, varName, this.charPtrType());
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
        continue;
      }
      if (
        node.kind === AstKind.VariableDecl && key === "initializer" &&
        value && typeof value === "object" &&
        (value as any).kind === AstKind.Call &&
        this.pointerReturnCallBaseName(value as CallExpr)
      ) {
        continue;
      }
      (node as any)[key] = this.replaceNestedPointerCalls(
        value,
        usedNames,
        generated,
      );
    }

    return node;
  }

  private charPtrType(): TypeInfo {
    return new TypeInfo("char *", 64, true);
  }

  private pointerReturnCallBaseName(call: CallExpr): string | undefined {
    const name = this.baseFunctionName(call.func);
    if (name !== "getenv") return undefined;

    const firstArg = call.args[0];
    if (firstArg instanceof ConstExpr && typeof firstArg.value === "string") {
      return `env_${this.sanitizeIdentifier(firstArg.value)}`;
    }
    return `${name}_result`;
  }

  private collectNames(stmts: AstNode[]): Set<string> {
    const names = new Set<string>();
    const collect = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) collect(item);
        return;
      }
      if (node.kind === AstKind.VariableDecl && node.name) {
        names.add(node.name);
      } else if (node.kind === AstKind.VarRef && node.name) {
        names.add(node.name);
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
          continue;
        }
        collect(value);
      }
    };
    collect(stmts);
    return names;
  }

  private makeUniqueName(baseName: string, usedNames: Set<string>): string {
    let candidate = baseName;
    let suffix = 1;
    while (usedNames.has(candidate)) {
      suffix++;
      candidate = `${baseName}${suffix}`;
    }
    return candidate;
  }

  private sanitizeIdentifier(value: string): string {
    const ident = value.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(
      /^_+|_+$/g,
      "",
    );
    if (!ident) return "value";
    return /^[0-9]/.test(ident) ? `_${ident}` : ident;
  }

  private baseFunctionName(name: string): string {
    return name.replace(/^sym\.(?:imp\.)?/, "").replace(/^_+/, "");
  }

  private addAlias(aliases: Set<string>, name: string): void {
    aliases.add(name);
    const alt = altWidthReg(name);
    if (alt) aliases.add(alt);
  }

  private exprUsesAnyReturnAlias(
    expr: AstNode | undefined,
    aliases: Set<string>,
  ): boolean {
    if (!expr || typeof expr !== "object") return false;
    if (expr.kind === AstKind.VarRef) {
      return aliases.has((expr as VarRefExpr).name);
    }

    for (const value of Object.values(expr as any)) {
      if (Array.isArray(value)) {
        if (
          value.some((item) =>
            this.exprUsesAnyReturnAlias(item as AstNode, aliases)
          )
        ) {
          return true;
        }
      } else if (value && typeof value === "object") {
        if (this.exprUsesAnyReturnAlias(value as AstNode, aliases)) {
          return true;
        }
      }
    }
    return false;
  }

  private replaceReturnAliasesWithCall(
    expr: AstNode | undefined,
    aliases: Set<string>,
    call: CallExpr,
  ): AstNode | undefined {
    if (!expr || typeof expr !== "object" || expr === call) return expr;
    if (
      expr.kind === AstKind.VarRef && aliases.has((expr as VarRefExpr).name)
    ) {
      return call;
    }

    for (const [key, value] of Object.entries(expr as any)) {
      if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
        continue;
      }
      if (Array.isArray(value)) {
        (expr as any)[key] = value.map((item) =>
          item && typeof item === "object"
            ? this.replaceReturnAliasesWithCall(item as AstNode, aliases, call)
            : item
        );
      } else if (value && typeof value === "object") {
        (expr as any)[key] = this.replaceReturnAliasesWithCall(
          value as AstNode,
          aliases,
          call,
        );
      }
    }

    return expr;
  }

  private findPriorCall(stmts: AstNode[], idx: number): CallExpr | undefined {
    for (let j = idx - 1; j >= 0; j--) {
      const prev = stmts[j];
      if (prev.kind === AstKind.ExprStmt) {
        const expr = (prev as ExprStmtNode).expr;
        if (expr?.kind === AstKind.Call) return expr as CallExpr;
      }
      if (prev.kind === AstKind.Return) break;
    }
    return undefined;
  }

  private replaceReturnRegsWithCall(
    expr: AstNode | undefined,
    call: CallExpr,
  ): AstNode | undefined {
    if (!expr || typeof expr !== "object" || expr === call) return expr;

    if (
      expr.kind === AstKind.VarRef && isReturnReg((expr as VarRefExpr).name)
    ) {
      return call;
    }

    for (const [key, value] of Object.entries(expr as any)) {
      if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
        continue;
      }
      if (Array.isArray(value)) {
        (expr as any)[key] = value.map((item) =>
          item && typeof item === "object"
            ? this.replaceReturnRegsWithCall(item as AstNode, call)
            : item
        );
      } else if (value && typeof value === "object") {
        (expr as any)[key] = this.replaceReturnRegsWithCall(
          value as AstNode,
          call,
        );
      }
    }

    return expr;
  }

  removeCallsConsumedByReturn(stmts: AstNode[]): void {
    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.kind !== AstKind.ExprStmt) continue;

      const expr = (s as ExprStmtNode).expr;
      if (!expr || expr.kind !== AstKind.Call) continue;

      const call = expr as CallExpr;
      const consumed = stmts.some((candidate, idx) =>
        idx > i && candidate.kind === AstKind.Return &&
        this.exprContainsCallRange((candidate as ReturnNode).expr, call)
      );
      if (consumed) stmts.splice(i, 1);
    }
  }

  private exprContainsCallRange(expr: AstNode | undefined, call: CallExpr) {
    if (!expr || typeof expr !== "object") return false;
    if (
      expr.kind === AstKind.Call &&
      expr.addrRange[0] === call.addrRange[0] &&
      expr.addrRange[1] === call.addrRange[1]
    ) {
      return true;
    }

    for (const value of Object.values(expr as any)) {
      if (Array.isArray(value)) {
        if (value.some((item) => this.exprContainsCallRange(item, call))) {
          return true;
        }
      } else if (value && typeof value === "object") {
        if (this.exprContainsCallRange(value as AstNode, call)) return true;
      }
    }
    return false;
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
      if (s.kind === AstKind.Assignment) {
        return this.exprContainsCall((s as AssignmentNode).value);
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

  private exprContainsCall(expr: AstNode | undefined): boolean {
    if (!expr || typeof expr !== "object") return false;
    if (expr.kind === AstKind.Call) return true;
    for (const value of Object.values(expr as any)) {
      if (Array.isArray(value)) {
        if (value.some((item) => this.exprContainsCall(item as AstNode))) {
          return true;
        }
      } else if (value && typeof value === "object") {
        if (this.exprContainsCall(value as AstNode)) return true;
      }
    }
    return false;
  }
}
