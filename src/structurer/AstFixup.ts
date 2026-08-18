// src/structurer/AstFixup.ts
// Extracted from Structurer.ts - handles AST post-processing and fixups

import { TypeInfo } from "../ir/IR.ts";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  ConstExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";

/**
 * Handles post-processing fixups on the AST.
 */
export class AstFixup {
  private log = new Logger("AstFixup");

  /**
   * Give width aliases of the same storage (e.g. arm64 w19/x19, x86 eax/rax)
   * one consistent display name. Rule: prefer the width actually written in
   * this function; when several widths are written, use the widest written
   * one. Groups that are only read keep their spelled names.
   */
  canonicalizeRegisterWidths(stmts: AstNode[], arch: ArchModel): void {
    const written = new Set<string>();
    const collectWrites = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const x of n) collectWrites(x);
        return;
      }
      if (n.kind === AstKind.Assignment) {
        const target = n.target;
        if (
          target?.kind === AstKind.VarRef &&
          typeof target.name === "string" && arch.isRegister(target.name)
        ) {
          written.add(target.name);
        }
      }
      for (const k of Object.keys(n)) {
        if (k === "kind" || k === "addrRange" || k === "typeInfo") continue;
        const v = n[k];
        if (v && typeof v === "object") collectWrites(v);
      }
    };
    collectWrites(stmts);

    const rename = new Map<string, string>();
    for (const name of written) {
      const aliases = arch.aliasesOf(name);
      if (aliases.size < 2) continue;
      const writtenAliases = Array.from(aliases).filter((a) => written.has(a));
      const display = writtenAliases.sort(
        (a, b) => arch.registerBitWidth(b) - arch.registerBitWidth(a),
      )[0] ?? name;
      for (const alias of aliases) {
        if (alias !== display) rename.set(alias, display);
      }
    }
    if (rename.size === 0) return;

    const apply = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const x of n) apply(x);
        return;
      }
      if (n.kind === AstKind.VarRef && rename.has(n.name)) {
        n.name = rename.get(n.name);
      }
      for (const k of Object.keys(n)) {
        if (k === "kind" || k === "addrRange" || k === "typeInfo") continue;
        const v = n[k];
        if (v && typeof v === "object") apply(v);
      }
    };
    apply(stmts);
  }

  /**
   * Rename ABI argument-register reads that still denote untouched function
   * inputs. Writes keep their register spelling, and calls clobber return
   * registers before any later reads are considered.
   */
  renameInputRegisters(
    stmts: AstNode[],
    parameters: ReadonlyArray<{ name: string }>,
    arch: ArchModel,
  ): void {
    const overwritten = new Set<string>();
    const markOverwritten = (name: string) => {
      for (const alias of arch.aliasesOf(name)) overwritten.add(alias);
    };
    const wasOverwritten = (name: string) =>
      Array.from(arch.aliasesOf(name)).some((alias) => overwritten.has(alias));

    const visit = (node: any, assignmentTarget = false) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node.kind === AstKind.VarRef) {
        const ref = node as VarRefExpr;
        if (!assignmentTarget && !wasOverwritten(ref.name)) {
          const index = arch.argumentIndex(ref.name);
          const paramName = index >= 0 ? parameters[index]?.name : undefined;
          if (paramName) ref.name = paramName;
        }
        return;
      }
      if (node.kind === AstKind.Assignment) {
        const assignment = node as AssignmentNode;
        // The right side is evaluated before the destination is overwritten.
        visit(assignment.value);
        if (assignment.target instanceof VarRefExpr) {
          visit(assignment.target, true);
          if (arch.isRegister(assignment.target.name)) {
            markOverwritten(assignment.target.name);
          }
        } else {
          visit(assignment.target);
        }
        return;
      }
      if (node.kind === AstKind.Call) {
        for (const arg of node.args || []) visit(arg);
        for (const reg of arch.returnRegisterAliases()) markOverwritten(reg);
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "typeInfo" || key === "addrRange" || key === "annotation") {
          continue;
        }
        visit(value);
      }
    };
    visit(stmts);
  }

  /**
   * Ensure all referenced locals have a VariableDeclNode
   */
  ensureLocalDeclarations(
    stmts: AstNode[],
    localVarMap: Map<string, string>,
    typeOf?: (name: string) => TypeInfo | undefined,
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
        // afvj-declared type wins; the byte-pointer is only a display
        // default for slots r2 has no type for.
        const t = typeOf?.(name) ?? TypeInfo.pointer(TypeInfo.integer(8));
        const vd = new VariableDeclNode([0, 0], name, t as any, undefined);
        stmts.unshift(vd);
        existingDecls.add(name);
      }
    }
  }

  /**
   * Declare raw register temporaries that survive AST liveness reduction.
   * ABI parameters have source-level names by this point and are excluded.
   */
  ensureRegisterDeclarations(
    stmts: AstNode[],
    parameterNames: ReadonlySet<string>,
    arch: ArchModel,
  ): void {
    const existing = new Set<string>();
    const assigned = new Map<string, TypeInfo>();

    const visit = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node.kind === AstKind.VariableDecl) {
        existing.add((node as VariableDeclNode).name);
      } else if (node.kind === AstKind.Assignment) {
        const target = (node as AssignmentNode).target;
        if (
          target instanceof VarRefExpr && arch.isRegister(target.name) &&
          !assigned.has(target.name)
        ) {
          const bits = arch.registerBitWidth(target.name) || 64;
          assigned.set(
            target.name,
            (target.typeInfo as TypeInfo | undefined) ?? TypeInfo.integer(bits),
          );
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "typeInfo" || key === "addrRange" || key === "annotation") {
          continue;
        }
        visit(value);
      }
    };
    visit(stmts);

    const declarations: VariableDeclNode[] = [];
    for (const [name, type] of assigned) {
      if (existing.has(name) || parameterNames.has(name)) continue;
      declarations.push(
        new VariableDeclNode([0, 0], name, type as any, undefined),
      );
    }
    stmts.unshift(...declarations);
  }

  /**
   * Drop declarations whose variable is no longer referenced by any other
   * statement (their uses may have been filtered out after the declarations
   * were created).
   */
  pruneUnusedDeclarations(stmts: AstNode[]): void {
    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.kind !== AstKind.VariableDecl) continue;
      const decl = s as VariableDeclNode;
      if (decl.initializer !== undefined) continue;
      const others = stmts.filter((x) => x !== s);
      if (!this.collectVarRefs(others).has(decl.name)) {
        stmts.splice(i, 1);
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

    stmts.push(this.syntheticReturnZero(endAddr));
  }

  syntheticReturnZero(endAddr: number): ReturnNode {
    const node = new ReturnNode([endAddr, endAddr], new ConstExpr([0, 0], 0));
    node.annotation = "synthetic low-confidence default return";
    (node as any).synthetic = true;
    (node as any).confidence = "low";
    (node as any).provenance = ["synthetic-default-return"];
    return node;
  }
}
