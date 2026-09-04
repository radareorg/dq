// src/structurer/AstFixup.ts
// Extracted from Structurer.ts - handles AST post-processing and fixups

import { TypeInfo } from "../ir/IR.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  SwitchNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { UnaryOperator } from "../ir/IRTypes.ts";

/**
 * Handles post-processing fixups on the AST.
 */
export class AstFixup {
  private log = new Logger("AstFixup");

  /**
   * Fold straight-line register temporaries into their uses. This turns
   * instruction-shaped sequences such as `eax = &local; *(eax) = ...` into
   * source-level local assignments. Calls and control-flow joins terminate a
   * propagation region so values are never guessed across clobbers or paths.
   */
  propagateRegisterTemporaries(
    stmts: AstNode[],
    arch: ArchModel,
    removeDeadAssignments = true,
    joinAddrs: ReadonlySet<number> = new Set(),
  ): void {
    const processList = (
      list: AstNode[],
      incoming = new Map<string, any>(),
    ) => {
      let values = new Map(incoming);

      for (const stmt of list) {
        // A statement starting a multi-predecessor basic block is a join
        // even before GotoLabeler has materialized its label: values from
        // the textually preceding path are not the only ones arriving.
        if (joinAddrs.has(stmt.addrRange?.[0])) values.clear();
        if (stmt.kind === AstKind.Assignment) {
          const assignment = stmt as AssignmentNode;
          assignment.value = this.substituteRegisters(
            assignment.value,
            values,
            arch,
          );
          if (assignment.target instanceof VarRefExpr) {
            const name = assignment.target.name;
            if (arch.isRegister(name)) {
              const aliases = [...arch.aliasesOf(name)];
              // A cached expression is only valid while every register it
              // reads keeps the same value. Invalidate dependents before
              // recording this new definition (r10 = r0.prop; r0 = x must
              // not later replace r10 with x.prop).
              for (const [cachedName, cachedValue] of values) {
                const cachedReads = this.collectReadVarRefs(cachedValue);
                if (aliases.some((alias) => cachedReads.has(alias))) {
                  values.delete(cachedName);
                }
              }
              const reads = this.collectReadVarRefs(assignment.value);
              const selfReferential = aliases.some((alias) => reads.has(alias));
              for (const alias of aliases) {
                if (selfReferential) values.delete(alias);
                else values.set(alias, assignment.value);
              }
            }
          } else {
            assignment.target = this.substituteRegisters(
              assignment.target,
              values,
              arch,
            );
          }
          if (this.containsCall(assignment.value)) values.clear();
          continue;
        }

        if (stmt.kind === AstKind.If) {
          const node = stmt as IfNode;
          node.condition = this.substituteRegisters(
            node.condition,
            values,
            arch,
          );
          processList(node.thenBlock.statements, values);
          if (node.elseBlock) processList(node.elseBlock.statements, values);
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Loop) {
          const node = stmt as LoopNode;
          if (node.condition) {
            // The condition is re-evaluated after every iteration (and for a
            // do/while only after the body), so a pre-loop value is valid in
            // it only when the loop body never redefines that register.
            const redefined = new Set<string>();
            this.collectAssignedRegisters(node.body, arch, redefined);
            if (node.iter) this.collectAssignedRegisters(node.iter, arch, redefined);
            for (const name of [...values.keys()]) {
              if (redefined.has(name)) values.delete(name);
            }
            node.condition = this.substituteRegisters(
              node.condition,
              values,
              arch,
            );
          }
          processList(node.body.statements);
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Switch) {
          const node = stmt as SwitchNode;
          node.expr = this.substituteRegisters(node.expr, values, arch);
          for (const caseNode of node.cases) {
            processList(caseNode.body.statements, values);
          }
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Try) {
          const node = stmt as TryNode;
          processList(node.tryBlock.statements, values);
          if (node.catchBlock) {
            processList(node.catchBlock.statements, values);
          }
          if (node.finallyBlock) processList(node.finallyBlock.statements);
          values.clear();
          continue;
        }

        // A label is a control-flow join: other paths reach here with their
        // own register values, so nothing recorded upstream may flow past it.
        if (stmt.kind === AstKind.Label) {
          values.clear();
          continue;
        }
        this.substituteRegisters(stmt, values, arch);
        if (this.containsCall(stmt) || stmt.kind === AstKind.Goto) {
          values.clear();
        }
      }
    };

    processList(stmts);
    if (removeDeadAssignments) {
      this.removeUnreadRegisterAssignments(stmts, arch);
    }
  }

  /**
   * Name stack-object addresses. An `add x0, sp, 32` materializing the
   * address of a frame object renders as raw pointer arithmetic; when the
   * function's variable table has a slot at that exact sp offset, the
   * arithmetic is that variable's address: `(sp + 32)` becomes `&var_20h`
   * and `*(sp + 32)` becomes `var_20h`.
   */
  resolveStackAddresses(
    stmts: AstNode[],
    isStackPointer: (name: string) => boolean,
    variableAtOffset: (offset: number) => string | undefined,
  ): void {
    const rewrite = (node: any): any => {
      if (!node || typeof node !== "object") return node;
      if (Array.isArray(node)) {
        for (let index = 0; index < node.length; index++) {
          node[index] = rewrite(node[index]);
        }
        return node;
      }
      for (const key of Object.keys(node)) {
        const value = (node as any)[key];
        if (value && typeof value === "object") {
          (node as any)[key] = rewrite(value);
        }
      }
      if (node.kind === AstKind.Deref) {
        const inner = (node as MemExpr).expr as any;
        const name = this.stackVariableFor(
          inner,
          isStackPointer,
          variableAtOffset,
        );
        if (name) return new VarRefExpr(node.addrRange, name, node.typeInfo);
        return node;
      }
      if (node.kind === AstKind.Binary) {
        const name = this.stackVariableFor(
          node,
          isStackPointer,
          variableAtOffset,
        );
        if (name) {
          return new UnaryExpr(
            node.addrRange,
            UnaryOperator.AddressOf,
            new VarRefExpr(node.addrRange, name),
          );
        }
      }
      return node;
    };
    rewrite(stmts);
  }

  /** The variable name for `sp + K` shapes, when a slot sits exactly at K. */
  private stackVariableFor(
    node: any,
    isStackPointer: (name: string) => boolean,
    variableAtOffset: (offset: number) => string | undefined,
  ): string | undefined {
    if (!node || node.kind !== AstKind.Binary) return undefined;
    const binary = node as BinaryExpr;
    if (String(binary.op) !== "+") return undefined;
    if (binary.right?.kind !== AstKind.Const) return undefined;
    const offset = (binary.right as any).value;
    if (typeof offset !== "number" || offset < 0) return undefined;

    // Direct form: `sp + K` against the post-prologue stack pointer.
    if (binary.left?.kind === AstKind.VarRef) {
      const base = (binary.left as VarRefExpr).name;
      if (!isStackPointer(base)) return undefined;
      return variableAtOffset(offset);
    }
    // Entry-relative form after constant folding of the prologue
    // adjustment: `(sp - F) + K` where F is the frame size. The variable
    // table is post-prologue-relative, so the slot offset is K when the
    // address stays inside the frame (K < F).
    if (binary.left?.kind === AstKind.Binary) {
      const inner = binary.left as BinaryExpr;
      if (
        String(inner.op) === "-" &&
        inner.left?.kind === AstKind.VarRef &&
        isStackPointer((inner.left as VarRefExpr).name) &&
        inner.right?.kind === AstKind.Const &&
        typeof (inner.right as any).value === "number" &&
        offset < (inner.right as any).value
      ) {
        return variableAtOffset(offset);
      }
    }
    return undefined;
  }

  /**
   * Propagate a parameter stashed in a callee-saved register into its uses.
   * At -O1 the compiler keeps an argument alive across calls by copying it
   * into a callee-saved register (`mov x19, x0`) and later reading a possibly
   * narrower alias (`cmp w19, 4`). The copy is pure — its value is a function
   * parameter, which never changes — so it may be forwarded across calls and
   * branches, unlike the general straight-line folding above. Substituting the
   * parameter name here lets the now-dead copy fall to later dead-code removal
   * and turns `if (w19 <= 4)` into `if (argc <= 4)`.
   */
  propagateParameterCopies(
    stmts: AstNode[],
    arch: ArchModel,
    parameters: ReadonlyArray<{ name: string; storage?: string }>,
  ): void {
    // Replacement value for each register alias: a VarRef spelling the source
    // parameter. Only pure parameter references are tracked, so entries stay
    // valid across calls and control flow (parameters are immutable).
    const values = new Map<string, VarRefExpr>();

    // Argument registers hold their incoming parameter only until a call
    // clobbers them (they are caller-saved). `paramLive` tracks which still do,
    // so `x21 = x0` AFTER a call is NOT recorded as a parameter copy.
    const argAliases = new Set<string>();
    for (const reg of arch.getArgumentRegisters()) {
      for (const alias of arch.aliasesOf(reg)) argAliases.add(alias);
    }
    for (const parameter of parameters) {
      if (!parameter.storage) continue;
      for (const alias of arch.aliasesOf(parameter.storage)) {
        argAliases.add(alias);
      }
    }
    const paramLive = new Set(argAliases);

    const paramNameFor = (regName: string): string | undefined => {
      const stored = parameters.find((parameter) =>
        parameter.storage && arch.sameRegister(parameter.storage, regName)
      );
      if (stored && paramLive.has(regName)) return stored.name;
      const index = arch.argumentIndex(regName);
      return index >= 0 && paramLive.has(regName)
        ? parameters[index]?.name
        : undefined;
    };

    const kill = (regName: string) => {
      for (const alias of arch.aliasesOf(regName)) values.delete(alias);
    };

    const substitute = (node: any): any => {
      if (!node || typeof node !== "object") return node;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) node[i] = substitute(node[i]);
        return node;
      }
      if (node.kind === AstKind.VarRef) {
        const ref = node as VarRefExpr;
        if (arch.isRegister(ref.name)) {
          for (const alias of arch.aliasesOf(ref.name)) {
            const replacement = values.get(alias);
            if (replacement) {
              return new VarRefExpr(
                ref.addrRange,
                replacement.name,
                ref.typeInfo,
              );
            }
          }
        }
        return node;
      }
      for (const [key, value] of Object.entries(node)) {
        if (
          key === "kind" || key === "addrRange" || key === "typeInfo" ||
          key === "annotation"
        ) {
          continue;
        }
        if (value && typeof value === "object") node[key] = substitute(value);
      }
      return node;
    };

    // Registers assigned anywhere within a subtree; used to invalidate copies
    // a branch may overwrite before merging control back.
    const assignedRegisters = (node: any, out: Set<string>): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) assignedRegisters(item, out);
        return;
      }
      if (node.kind === AstKind.Assignment) {
        const target = (node as AssignmentNode).target;
        if (target instanceof VarRefExpr && arch.isRegister(target.name)) {
          for (const alias of arch.aliasesOf(target.name)) out.add(alias);
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo") continue;
        if (value && typeof value === "object") assignedRegisters(value, out);
      }
    };

    const killSubtree = (node: any) => {
      const assigned = new Set<string>();
      assignedRegisters(node, assigned);
      for (const alias of assigned) values.delete(alias);
    };

    const walk = (list: AstNode[]) => {
      for (const stmt of list) {
        const clobbersArguments = this.containsCall(stmt);
        const finishStatement = () => {
          if (!clobbersArguments) return;
          // Call arguments still read their setup values. Once the statement
          // has been rewritten, the call clobbers those caller-saved
          // registers, so none of their parameter aliases may escape it.
          for (const alias of argAliases) {
            paramLive.delete(alias);
            values.delete(alias);
          }
        };
        if (stmt.kind === AstKind.Assignment) {
          const assignment = stmt as AssignmentNode;
          assignment.value = substitute(assignment.value);
          const target = assignment.target;
          if (target instanceof VarRefExpr && arch.isRegister(target.name)) {
            // A pure parameter reference (directly, or an argument register
            // that resolves to one) is stable; anything else clobbers.
            let paramName: string | undefined;
            if (assignment.value instanceof VarRefExpr) {
              const v = assignment.value.name;
              paramName = parameters.some((p) => p.name === v)
                ? v
                : paramNameFor(v);
            }
            kill(target.name);
            if (paramName) {
              const rep = new VarRefExpr(assignment.value.addrRange, paramName);
              for (const alias of arch.aliasesOf(target.name)) {
                values.set(alias, rep);
              }
            }
          } else {
            assignment.target = substitute(assignment.target);
          }
          finishStatement();
          continue;
        }

        if (stmt.kind === AstKind.If) {
          const node = stmt as IfNode;
          node.condition = substitute(node.condition);
          killSubtree(node.thenBlock);
          if (node.elseBlock) killSubtree(node.elseBlock);
          walk(node.thenBlock.statements);
          if (node.elseBlock) walk(node.elseBlock.statements);
          finishStatement();
          continue;
        }
        if (stmt.kind === AstKind.Loop) {
          const node = stmt as LoopNode;
          if (node.init) {
            if (node.init instanceof BlockNode) walk(node.init.statements);
            else walk([node.init]);
          }
          // The condition is re-evaluated after each iteration, so a copy
          // the body (or iterator) overwrites is not a parameter there.
          killSubtree(node.body);
          if (node.iter) killSubtree(node.iter);
          if (node.condition) node.condition = substitute(node.condition);
          walk(node.body.statements);
          if (node.iter) {
            if (node.iter instanceof BlockNode) walk(node.iter.statements);
            else walk([node.iter]);
          }
          finishStatement();
          continue;
        }
        if (stmt.kind === AstKind.Switch) {
          const node = stmt as SwitchNode;
          node.expr = substitute(node.expr);
          for (const c of node.cases) killSubtree(c.body);
          for (const c of node.cases) walk(c.body.statements);
          finishStatement();
          continue;
        }
        if (stmt.kind === AstKind.Try) {
          const node = stmt as TryNode;
          killSubtree(node.tryBlock);
          if (node.catchBlock) killSubtree(node.catchBlock);
          if (node.finallyBlock) killSubtree(node.finallyBlock);
          walk(node.tryBlock.statements);
          if (node.catchBlock) walk(node.catchBlock.statements);
          if (node.finallyBlock) walk(node.finallyBlock.statements);
          values.clear();
          finishStatement();
          continue;
        }
        substitute(stmt);
        finishStatement();
      }
    };

    walk(stmts);
  }

  /** Every register name assigned anywhere inside a statement tree. */
  private collectAssignedRegisters(
    node: any,
    arch: ArchModel,
    out: Set<string>,
  ): void {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) this.collectAssignedRegisters(item, arch, out);
      return;
    }
    const target = node.kind === AstKind.Assignment
      ? (node as AssignmentNode).target
      : node.kind === AstKind.VariableDecl
      ? new VarRefExpr(node.addrRange, (node as VariableDeclNode).name)
      : undefined;
    if (target instanceof VarRefExpr && arch.isRegister(target.name)) {
      for (const alias of arch.aliasesOf(target.name)) out.add(alias);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "addrRange" || key === "typeInfo" || key === "annotation") {
        continue;
      }
      if (value && typeof value === "object") {
        this.collectAssignedRegisters(value, arch, out);
      }
    }
  }

  private substituteRegisters(
    node: any,
    values: Map<string, any>,
    arch: ArchModel,
  ): any {
    if (!node || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        node[i] = this.substituteRegisters(node[i], values, arch);
      }
      return node;
    }
    if (node.kind === AstKind.VarRef) {
      const ref = node as VarRefExpr;
      if (arch.isRegister(ref.name)) {
        for (const alias of arch.aliasesOf(ref.name)) {
          const replacement = values.get(alias);
          if (replacement !== undefined) return replacement;
        }
      }
      return node;
    }

    for (const [key, value] of Object.entries(node)) {
      if (
        key === "kind" || key === "addrRange" || key === "typeInfo" ||
        key === "annotation"
      ) {
        continue;
      }
      if (value && typeof value === "object") {
        (node as any)[key] = this.substituteRegisters(value, values, arch);
      }
    }

    if (
      node.kind === AstKind.Deref && node instanceof MemExpr &&
      node.expr instanceof UnaryExpr &&
      node.expr.op === UnaryOperator.AddressOf
    ) {
      return node.expr.operand;
    }
    if (
      node.kind === AstKind.Deref && node instanceof MemExpr &&
      node.expr instanceof BinaryExpr
    ) {
      const binary = node.expr;
      const leftPointer = (binary.left.typeInfo as TypeInfo | undefined)
        ?.isPointer;
      const rightPointer = (binary.right.typeInfo as TypeInfo | undefined)
        ?.isPointer;
      if (leftPointer && !rightPointer) {
        return new ArrayAccessExpr(
          node.addrRange,
          binary.left,
          binary.right,
          node.typeInfo,
        );
      }
      if (rightPointer && !leftPointer) {
        return new ArrayAccessExpr(
          node.addrRange,
          binary.right,
          binary.left,
          node.typeInfo,
        );
      }
    }
    return node;
  }

  private removeUnreadRegisterAssignments(
    stmts: AstNode[],
    arch: ArchModel,
    scope?: AstNode[],
  ): void {
    // Liveness must consider the whole function: a branch may set a register
    // that a shared labeled tail in the parent (or a sibling arm) reads.
    const root = scope ?? stmts;
    for (const stmt of stmts) {
      for (const child of this.childStatementLists(stmt)) {
        this.removeUnreadRegisterAssignments(child, arch, root);
      }
    }

    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];
      if (stmt.kind !== AstKind.Assignment) continue;
      const assignment = stmt as AssignmentNode;
      if (!(assignment.target instanceof VarRefExpr)) continue;
      const name = assignment.target.name;
      if (!arch.isRegister(name) || this.containsCall(assignment.value)) {
        continue;
      }
      const reads = this.collectReadVarRefsExcluding(root, stmt);
      if (
        !Array.from(arch.aliasesOf(name)).some((alias) => reads.has(alias))
      ) {
        stmts.splice(i, 1);
      }
    }
  }

  /** All register reads in the tree, skipping one statement's own node. */
  private collectReadVarRefsExcluding(
    root: AstNode[],
    excluded: AstNode,
  ): Set<string> {
    const reads = new Set<string>();
    const visit = (nodes: AstNode[]): void => {
      for (const node of nodes) {
        if (node === excluded) continue;
        for (const name of this.collectReadVarRefs(node)) reads.add(name);
      }
    };
    visit(root);
    return reads;
  }

  /**
   * Fold a Swift small-string argument pair `(payload, discriminator)` in call
   * sites into a single string literal: `Text.Storage(19279, -2161…)` becomes
   * `Text.Storage("OK")`. The discriminator's top byte is `0xE0|len`; the
   * preceding payload constant decodes to that many printable bytes.
   */
  foldSwiftSmallStringArgs(stmts: AstNode[]): void {
    const mask64 = (1n << 64n) - 1n;
    const toU64 = (v: any): bigint | undefined =>
      typeof v === "number" && Number.isFinite(v)
        ? BigInt(Math.trunc(v)) & mask64
        : typeof v === "bigint"
        ? v & mask64
        : undefined;
    const decode = (u: bigint): string | undefined => {
      let big = u;
      let out = "";
      while (big > 0n) {
        const b = Number(big & 0xffn);
        big >>= 8n;
        if (b === 0) break;
        if (b < 0x20 || b > 0x7e) return undefined;
        out += String.fromCharCode(b);
      }
      return big === 0n && out.length >= 1 ? out : undefined;
    };
    const visit = (node: any): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node.kind === AstKind.Call && Array.isArray(node.args)) {
        const args: any[] = node.args;
        for (let i = 0; i + 1 < args.length; i++) {
          const disc = toU64((args[i + 1] as any)?.value);
          const payload = toU64((args[i] as any)?.value);
          if (
            disc === undefined || payload === undefined ||
            args[i].kind !== AstKind.Const || args[i + 1].kind !== AstKind.Const
          ) {
            continue;
          }
          const top = (disc >> 56n) & 0xffn;
          if (top < 0xe0n || top > 0xefn) continue; // not a discriminator
          const len = Number(top & 0x0fn);
          const text = decode(payload);
          if (!text || text.length !== len || len > 8) continue;
          (args[i] as ConstExpr).value = payload as any; // keep for provenance
          (args[i] as any).asciiComment = text;
          args.splice(i + 1, 1); // drop the discriminator half
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo") continue;
        visit(value);
      }
    };
    visit(stmts);
  }

  /**
   * Fold a constant into an immediately-following self-update: `int w8 = 100;
   * w8 = argc * w8` becomes `int w8 = argc * 100`. The compiler materializes a
   * constant in a register and then overwrites it in place (multiply-by-const,
   * mask-by-const); the intermediate constant is noise. Only the adjacent case
   * (nothing reads the register in between) is folded.
   */
  foldConstantSelfUpdates(stmts: AstNode[]): void {
    const substitute = (node: any, name: string, value: AstNode): any => {
      if (!node || typeof node !== "object") return node;
      if (node.kind === AstKind.VarRef && (node as VarRefExpr).name === name) {
        return value;
      }
      for (const [key, v] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo") continue;
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            v[i] = substitute(v[i], name, value);
          }
        } else if (v && typeof v === "object") {
          (node as any)[key] = substitute(v, name, value);
        }
      }
      return node;
    };
    const walk = (list: AstNode[]) => {
      for (let i = 0; i < list.length - 1; i++) {
        const decl = list[i];
        const next = list[i + 1];
        // `<type> x = <const>` (decl) or `x = <const>` (assign) ...
        const name = decl.kind === AstKind.VariableDecl
          ? (decl as VariableDeclNode).name
          : undefined;
        const value = name ? (decl as VariableDeclNode).initializer : undefined;
        if (
          name && value?.kind === AstKind.Const &&
          next.kind === AstKind.Assignment &&
          (next as AssignmentNode).target.kind === AstKind.VarRef &&
          ((next as AssignmentNode).target as VarRefExpr).name === name
        ) {
          const update = (next as AssignmentNode).value;
          // ... where the update reads x itself (a genuine self-update).
          const reads = this.collectVarRefs(update);
          if (reads.has(name)) {
            (decl as VariableDeclNode).initializer = substitute(
              update,
              name,
              value,
            );
            list.splice(i + 1, 1);
            i--;
          }
        }
      }
      for (const stmt of list) {
        for (const child of this.childStatementLists(stmt)) walk(child);
      }
    };
    walk(stmts);
  }

  private childStatementLists(node: AstNode): AstNode[][] {
    if (node.kind === AstKind.Block) return [(node as BlockNode).statements];
    if (node.kind === AstKind.If) {
      const n = node as IfNode;
      return n.elseBlock
        ? [n.thenBlock.statements, n.elseBlock.statements]
        : [n.thenBlock.statements];
    }
    if (node.kind === AstKind.Loop) {
      return [(node as LoopNode).body.statements];
    }
    if (node.kind === AstKind.Switch) {
      return (node as SwitchNode).cases.map((item) => item.body.statements);
    }
    if (node.kind === AstKind.Try) {
      const n = node as TryNode;
      return [
        n.tryBlock.statements,
        ...(n.catchBlock ? [n.catchBlock.statements] : []),
        ...(n.finallyBlock ? [n.finallyBlock.statements] : []),
      ];
    }
    return [];
  }

  /**
   * Connect Swift property-wrapper accessors to the field they act on. At
   * -O the SwiftUI `@State` getter/setter is inlined as: copy `self._field`
   * into a temp, then call `State.wrappedValue.getter/setter` on it. reflow
   * recovers the field copy as `self._field` but leaves the call opaque
   * (`SwiftUI.State.wrappedValue.getter()`). Rewrite a getter call to the
   * field access it reads (`self._password`) — the projected value, so the
   * backing `_` is dropped. The nearest preceding, unconsumed `self._field`
   * source in the same statement list feeds the call; ambiguity (two sources,
   * or a wrapper-selecting csel) leaves the call untouched.
   */
  resolveSwiftPropertyAccessors(stmts: AstNode[]): void {
    const isGetter = (n: any): boolean =>
      n?.kind === AstKind.Call && /wrappedValue.*g_?$/.test(String(n.func));
    // A `<target> = self._field` source: its value is a bare self member.
    const fieldSourceOf = (stmt: AstNode): MemberAccessExpr | undefined => {
      const value = stmt.kind === AstKind.Assignment
        ? (stmt as AssignmentNode).value
        : stmt.kind === AstKind.VariableDecl
        ? (stmt as VariableDeclNode).initializer
        : undefined;
      if (
        value instanceof MemberAccessExpr &&
        value.object instanceof VarRefExpr && value.object.name === "self"
      ) {
        return value;
      }
      return undefined;
    };
    const projected = (field: MemberAccessExpr): MemberAccessExpr =>
      new MemberAccessExpr(
        field.addrRange,
        new VarRefExpr(field.addrRange, "self"),
        field.member.replace(/^_/, ""),
        field.typeInfo,
      );
    // Replace getter calls inside an expression tree (not descending into
    // nested statement lists) with `replacement`; returns how many fired.
    const substitute = (node: any, replacement: MemberAccessExpr): number => {
      if (!node || typeof node !== "object") return 0;
      let count = 0;
      for (const [key, value] of Object.entries(node)) {
        if (key === "typeInfo" || key === "addrRange" || key === "annotation") {
          continue;
        }
        if (Array.isArray(value)) {
          for (let i = 0; i < value.length; i++) {
            if (isGetter(value[i])) {
              value[i] = projected(replacement);
              count++;
            } else {
              count += substitute(value[i], replacement);
            }
          }
        } else if (value && typeof value === "object") {
          if (isGetter(value)) {
            (node as any)[key] = projected(replacement);
            count++;
          } else {
            count += substitute(value, replacement);
          }
        }
      }
      return count;
    };

    const walk = (list: AstNode[]) => {
      let pending: MemberAccessExpr | undefined;
      let ambiguous = false;
      for (const stmt of list) {
        // Substitute using the field source seen earlier in THIS list, before
        // recording this statement's own source.
        if (pending && !ambiguous && substitute(stmt, pending) > 0) {
          pending = undefined;
        }
        for (const child of this.childStatementLists(stmt)) walk(child);
        const src = fieldSourceOf(stmt);
        if (src) {
          ambiguous = pending !== undefined; // a second unconsumed source
          pending = src;
        }
      }
    };
    walk(stmts);
  }

  private containsCall(node: any): boolean {
    if (!node || typeof node !== "object") return false;
    if (node.kind === AstKind.Call) return true;
    for (const [key, value] of Object.entries(node)) {
      if (key === "typeInfo" || key === "annotation") continue;
      if (Array.isArray(value)) {
        if (value.some((item) => this.containsCall(item))) return true;
      } else if (
        value && typeof value === "object" && this.containsCall(value)
      ) {
        return true;
      }
    }
    return false;
  }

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
    parameters: ReadonlyArray<{ name: string; storage?: string }>,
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
          const selfReg = arch.selfRegisterName?.();
          if (selfReg && arch.sameRegister(ref.name, selfReg)) {
            ref.name = "self";
            return;
          }
          const stored = parameters.find((parameter) =>
            parameter.storage && arch.sameRegister(parameter.storage, ref.name)
          );
          const index = arch.argumentIndex(ref.name);
          const paramName = stored?.name ??
            (index >= 0 ? parameters[index]?.name : undefined);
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
      if (node.kind === AstKind.VariableDecl) {
        // A declaration with a register-named variable overwrites that
        // register: later reads are NOT the ABI input anymore.
        visit(node.initializer);
        if (typeof node.name === "string" && arch.isRegister(node.name)) {
          markOverwritten(node.name);
        }
        return;
      }
      if (node.kind === AstKind.Call) {
        for (const arg of node.args || []) visit(arg);
        for (const reg of arch.returnRegisterAliases()) markOverwritten(reg);
        const call = node as CallExpr;
        const resultStorage = call.returnStorage ??
          arch.returnStorageForType(call.typeInfo);
        if (resultStorage) markOverwritten(resultStorage);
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
    excludedNames: ReadonlySet<string> = new Set(),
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
      if (
        localNames.has(name) && !existingDecls.has(name) &&
        !excludedNames.has(name)
      ) {
        // afvj-declared type wins; the byte-pointer is only a display
        // default for slots r2 has no type for.
        const fact = typeOf?.(name);
        const t = fact ?? TypeInfo.pointer(TypeInfo.integer(8));
        const vd = new VariableDeclNode([0, 0], name, t as any, undefined);
        // r2 also reports auto-named stack/clobber slots as register-width
        // integers. Those are ABI display guesses, even though they came from
        // afvj; named/debug locals remain authoritative.
        const autoWidthFact = !!fact &&
          /^(?:var|var_clob)_[0-9a-f]+h$/i.test(name) &&
          /^u?int(?:8|16|32|64|128)_t$/.test(fact.name);
        if (!fact || autoWidthFact) (vd as any).weakType = true;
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
      const vd = new VariableDeclNode([0, 0], name, type as any, undefined);
      // Register-width types are a display default, not a recovered fact:
      // mark them so later type inference may refine them (e.g. a comparison
      // result to Bool) instead of treating the width as authoritative.
      (vd as any).weakType = true;
      declarations.push(vd);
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

  /**
   * Merge `type v;` declarations with the first assignment to `v` in the
   * same block, yielding `type v = expr;`. The declaration moves down to
   * the assignment site, which is only safe when no statement in between
   * references the variable — references are lexical, so an empty gap
   * guarantees identical semantics. Applied recursively to nested blocks.
   */
  mergeDeclarationsWithFirstAssignment(stmts: AstNode[]): void {
    this.mergeDeclsInBlock(stmts);
    const visit = (node: any) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if (node.kind === AstKind.Block) {
        this.mergeDeclsInBlock((node as BlockNode).statements);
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

  private mergeDeclsInBlock(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind !== AstKind.VariableDecl) continue;
      const decl = s as VariableDeclNode;
      if (decl.initializer !== undefined) continue;
      for (let j = i + 1; j < stmts.length; j++) {
        const t = stmts[j];
        if (
          t.kind === AstKind.Assignment &&
          (t as AssignmentNode).target instanceof VarRefExpr &&
          ((t as AssignmentNode).target as VarRefExpr).name === decl.name
        ) {
          const assign = t as AssignmentNode;
          if (this.collectVarRefs(assign.value).has(decl.name)) break;
          decl.initializer = assign.value;
          decl.addrRange = assign.addrRange;
          stmts[j] = decl;
          stmts.splice(i, 1);
          i--;
          break;
        }
        if (this.collectVarRefs(t).has(decl.name)) break;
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

  private collectReadVarRefs(node: any): Set<string> {
    const refs = new Set<string>();
    const collect = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const item of n) collect(item);
        return;
      }
      if (n.kind === AstKind.VarRef) {
        refs.add((n as VarRefExpr).name);
        return;
      }
      if (n.kind === AstKind.Assignment) {
        const assignment = n as AssignmentNode;
        if (assignment.target.kind === AstKind.Deref) {
          collect(assignment.target);
        }
        collect(assignment.value);
        return;
      }
      if (n.kind === AstKind.VariableDecl) {
        collect((n as VariableDeclNode).initializer);
        return;
      }
      for (const [key, value] of Object.entries(n)) {
        if (
          key === "kind" || key === "addrRange" || key === "typeInfo" ||
          key === "annotation"
        ) {
          continue;
        }
        collect(value);
      }
    };
    collect(node);
    return refs;
  }

  /**
   * Ensure there's a return statement at the end
   */
  /**
   * Drop a trailing `return` rendered unreachable because the statement before
   * it already returns on every path (e.g. an if/else where both arms return).
   * Ghidra omits these; reflow's structuring can leave one behind. Guarded by
   * statementTerminates and by never following a label, so a jump target is
   * never removed.
   */
  removeUnreachableTrailingReturns(stmts: AstNode[]): void {
    const visit = (list: AstNode[]): void => {
      while (list.length >= 2) {
        const last = list[list.length - 1];
        const prev = list[list.length - 2];
        if (
          last.kind !== AstKind.Return ||
          prev.kind === AstKind.Label ||
          !this.statementTerminates(prev)
        ) {
          break;
        }
        list.pop();
      }
      for (const stmt of list) {
        if (stmt.kind === AstKind.If) {
          const node = stmt as IfNode;
          visit(node.thenBlock.statements);
          if (node.elseBlock) visit(node.elseBlock.statements);
        } else if (stmt.kind === AstKind.Loop) {
          visit((stmt as LoopNode).body.statements);
        } else if (stmt.kind === AstKind.Switch) {
          for (const caseNode of (stmt as SwitchNode).cases) {
            visit(caseNode.body.statements);
          }
        } else if (stmt.kind === AstKind.Try) {
          const node = stmt as TryNode;
          visit(node.tryBlock.statements);
          if (node.catchBlock) visit(node.catchBlock.statements);
          for (const clause of node.catchClauses) {
            if (clause.body) visit(clause.body.statements);
          }
          if (node.finallyBlock) visit(node.finallyBlock.statements);
        } else if (stmt.kind === AstKind.Block) {
          visit((stmt as BlockNode).statements);
        }
      }
    };
    visit(stmts);
  }

  ensureReturn(
    stmts: AstNode[],
    endAddr: number,
    returnType?: { name: string },
  ): void {
    const hasReturn = stmts.some((s) => s.kind === AstKind.Return);
    const terminalTail = this.statementTerminates(stmts.at(-1));
    if (hasReturn || terminalTail) return;

    stmts.push(
      returnType?.name.trim().toLowerCase() === "void"
        ? this.syntheticVoidReturn(endAddr)
        : this.syntheticReturnZero(endAddr),
    );
  }

  private statementTerminates(node: AstNode | undefined): boolean {
    if (!node) return false;
    if (node.kind === AstKind.Return || node.kind === AstKind.Throw) {
      return true;
    }
    if (node.kind === AstKind.Block) {
      return this.statementTerminates((node as BlockNode).statements.at(-1));
    }
    if (node.kind === AstKind.If) {
      const conditional = node as IfNode;
      return !!conditional.elseBlock &&
        this.statementTerminates(conditional.thenBlock) &&
        this.statementTerminates(conditional.elseBlock);
    }
    if (node.kind === AstKind.Switch) {
      const cases = (node as SwitchNode).cases;
      if (!cases.some((item) => item.label === "default")) return false;
      let nextTerminates = false;
      for (let i = cases.length - 1; i >= 0; i--) {
        const body = cases[i].body.statements;
        const terminates: boolean = body.length > 0
          ? this.statementTerminates(body.at(-1))
          : nextTerminates;
        if (!terminates) return false;
        nextTerminates = terminates;
      }
      return cases.length > 0;
    }
    if (node.kind === AstKind.Try) {
      const protectedRegion = node as TryNode;
      if (
        protectedRegion.finallyBlock &&
        this.statementTerminates(protectedRegion.finallyBlock)
      ) {
        return true;
      }
      return this.statementTerminates(protectedRegion.tryBlock) &&
        (!protectedRegion.catchBlock ||
          this.statementTerminates(protectedRegion.catchBlock));
    }
    return false;
  }

  private syntheticVoidReturn(endAddr: number): ReturnNode {
    const node = new ReturnNode([endAddr, endAddr]);
    node.annotation = "synthetic low-confidence void return";
    (node as any).synthetic = true;
    (node as any).confidence = "low";
    (node as any).provenance = ["synthetic-void-return"];
    return node;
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
