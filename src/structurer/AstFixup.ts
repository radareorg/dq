import type { VariableReference } from "../r2/RadareInterface.ts";
// src/structurer/AstFixup.ts
// Extracted from Structurer.ts - handles AST post-processing and fixups

import { TypeInfo } from "../ir/IR.ts";
import { truncateInteger } from "../ast/Integer.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  SwitchNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  astChildren,
  childStatementLists,
  containsObservableEffect,
  containsStateBarrier,
  forEachStatementList,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  statementTerminates,
  storeAddressExpression,
  variableReadNames,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { functionParameterForRegister } from "../analysis/FunctionParameterStorage.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { type RegisterSlice, registerSlice } from "../ir/Storage.ts";
import {
  decodeSwiftSmallString,
  foldSwiftStringEquality,
  SwiftStringWord,
} from "../semantics/SwiftABI.ts";

/** Apply integer width rules to integer views. A scalar FP value can also
 * be named through its wider lane, even when its encoding is a constant. */
function canForwardWrite(arch: ArchModel, name: string, read: string): boolean {
  if (arch.registerWriteDefines(name, read)) return true;
  if (!arch.sameRegister(name, read)) return false;
  const bank = arch.registerBank(name);
  return (bank !== undefined && bank !== "gpr") ||
    arch.registerBitWidth(name) > arch.registerBitWidth(read);
}

/**
 * How a Swift callee hands back an indirect (memory) result: the caller
 * passes the result slot's address in `register` and reads the words back
 * from the slot and, for a two-word String, the slot one word above it.
 */
export interface SwiftIndirectResult {
  register: string;
  /** The named stack slot one word above `slot`, when r2 has one. */
  nextWord: (slot: string) => string | undefined;
}

/**
 * True for a stack slot r2 named automatically from its frame offset:
 * `var_10h`, `arg_20h`, the ESIL clobber pass's `var_clob_8h`, the kind
 * suffix it adds when an sp- and a bp-relative slot share an offset
 * (`var_bp_8h`, `var_sp_8h`), and the `_2`, `_3` duplicate suffixes.
 */
export function isAutoNamedSlot(name: string): boolean {
  return /^(?:var|arg)(?:_clob)?(?:_(?:sp|bp))?_[0-9a-f]+h(?:_\d+)?$/i.test(
    name,
  );
}

/**
 * Handles post-processing fixups on the AST.
 */
export class AstFixup {
  // A computed call feeding another call was evaluated before its
  // arguments were set up. Expose that order when the other operands
  // are literals, so moving it out cannot reorder reads or side effects.
  materializeIndirectResults(stmts: AstNode[], parameters: string[]): void {
    let names: Set<string> | undefined;
    forEachStatementList(stmts, (list) => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        if (
          !(stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr) ||
          stmt.expr.callee || stmt.expr.receiver
        ) continue;
        const args = stmt.expr.args;
        const value = args.find((a) => !(a instanceof ConstExpr));
        if (
          !(value instanceof CallExpr) || !value.untypedCallee ||
          value.typeInfo?.name === "void" || args.filter((a) =>
              !(a instanceof ConstExpr)
            ).length !== 1
        ) continue;
        if (!names) {
          names = new Set(parameters);
          walkAst(stmts, (n) => {
            if (
              n instanceof VariableDeclNode || n instanceof VarRefExpr
            ) names!.add(n.name);
          });
        }
        let name = "call_result";
        for (let suffix = 2; names.has(name); suffix++) {
          name = "call_result_" + suffix;
        }
        names.add(name);
        const type = value.typeInfo ?? TypeInfo.integer(32);
        args[args.indexOf(value)] = new VarRefExpr(value.addrRange, name, type);
        list.splice(
          i++,
          0,
          new VariableDeclNode(value.addrRange, name, type, value),
        );
      }
    });
  }

  private log = new Logger("AstFixup");

  /**
   * `if (c) { r = a; } else { r = b; }` selecting a register value is the
   * branch form of a conditional move: fold it to `r = c ? a : b` so the
   * temporary can then travel into its use like any other.
   */
  foldBranchAssignments(stmts: AstNode[], arch: ArchModel): void {
    forEachStatementList(stmts, (list) => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        if (stmt.kind !== AstKind.If) continue;
        const node = stmt as IfNode;
        const arms = [node.thenBlock?.statements, node.elseBlock?.statements];
        if (arms.some((arm) => arm?.length !== 1)) continue;
        const [whenTrue, whenFalse] = arms.map((arm) => arm![0]);
        if (
          whenTrue.kind !== AstKind.Assignment ||
          whenFalse.kind !== AstKind.Assignment
        ) {
          continue;
        }
        const first = whenTrue as AssignmentNode;
        const second = whenFalse as AssignmentNode;
        // Only an ABI argument register: that is the value a call consumes
        // right after the diamond. Other registers (Dalvik locals, Swift
        // scratch) keep their if/else, which later language passes expect.
        if (
          !(first.target instanceof VarRefExpr) ||
          !(second.target instanceof VarRefExpr) ||
          arch.argumentIndex(first.target.name) < 0 ||
          !arch.sameRegister(first.target.name, second.target.name) ||
          containsObservableEffect(first.value) ||
          containsObservableEffect(second.value)
        ) {
          continue;
        }
        list[i] = new AssignmentNode(
          node.addrRange,
          first.target,
          new ConditionalExpr(
            node.addrRange,
            node.condition as ExprNode,
            first.value as ExprNode,
            second.value as ExprNode,
          ),
        );
      }
    });
  }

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
    const readsAddressMemory = (node: ExprNode): boolean => {
      const address = storeAddressExpression(node);
      if (address) return readsMemory(address);
      if (node instanceof VarRefExpr) return false;
      if (node instanceof MemberAccessExpr) {
        return node.arrow
          ? readsMemory(node.object)
          : readsAddressMemory(node.object);
      }
      return astChildren(node).some(readsMemory);
    };
    const readsMemory = (node: AstNode): boolean => {
      if (
        node instanceof UnaryExpr && node.op === UnaryOperator.AddressOf
      ) return readsAddressMemory(node.operand);
      if (node instanceof VarRefExpr) return !arch.isRegister(node.name);
      if (
        node instanceof MemExpr || node instanceof ArrayAccessExpr ||
        node instanceof MemberAccessExpr ||
        (node instanceof UnaryExpr && String(node.op) === "*")
      ) return true;
      return astChildren(node).some(readsMemory);
    };
    const writesMemory = (node: AstNode): boolean =>
      someAst(node, (child) => {
        const write = variableWrite(child);
        return write
          ? !arch.isRegister(write.name)
          : child instanceof AssignmentNode;
      });
    const invalidateMemory = (values: Map<string, ExprNode>): void => {
      for (const [name, value] of values) {
        if (readsMemory(value)) values.delete(name);
      }
    };
    let readNames: Set<string> | undefined;
    // A join discards known values, but every path still reads the same
    // bits of the register that holds a materialized partial write.
    const storedViews = new Map<string, RegisterSlice>();
    const recordWrite = (
      assignment: AssignmentNode,
      name: string,
      values: Map<string, ExprNode>,
    ) => {
      const aliases = [...arch.overlappingRegisters(name)];
      // A cached expression is only valid while every register it
      // reads keeps the same value. Invalidate dependents before
      // recording this new definition (r10 = r0.prop; r0 = x must
      // not later replace r10 with x.prop).
      for (const [cachedName, cachedValue] of values) {
        const cachedReads = variableReadNames(cachedValue);
        if (aliases.some((alias) => cachedReads.has(alias))) {
          values.delete(cachedName);
        }
      }
      const reads = variableReadNames(assignment.value);
      const unsafe = aliases.some((alias) => reads.has(alias)) ||
        someAst(
          assignment.value,
          (node) => node instanceof MemExpr && !!node.hardwareRegister,
        );
      const width = arch.registerBitWidth(name);
      const source = assignment.value as ExprNode;
      const value = truncateInteger(source, width);
      const part =
        source instanceof ConstExpr && typeof source.value !== "string"
          ? exactInteger(source.value)
          : undefined;
      const replay = !unsafe &&
        (part !== undefined || source instanceof VarRefExpr);
      const inPlace = source instanceof MemExpr || source instanceof CallExpr;
      let widest = width;
      for (const alias of aliases) {
        const old = replay ? values.get(alias) : undefined;
        values.delete(alias);
        if (canForwardWrite(arch, name, alias)) {
          if (!unsafe) values.set(alias, value);
          continue;
        }
        if (!replay && !inPlace) continue;
        const update = registerSlice(arch, name, alias);
        if (!update) continue;
        const scopeReads = readNames ??= variableReadNames(stmts);
        const live = scopeReads.has(alias);
        if (!old && !live) continue;
        const { keep, mask, shift } = update;
        const range = assignment.addrRange;
        const bits = arch.registerBitWidth(alias);
        const kept = new BinaryExpr(
          range,
          BinaryOperator.And,
          old ?? new VarRefExpr(range, alias),
          new ConstExpr(range, keep),
        );
        let insert: ExprNode | undefined;
        if (part !== undefined) {
          const n = (part & mask) << shift;
          if (n) insert = new ConstExpr(range, n);
        } else {
          insert = new BinaryExpr(
            range,
            BinaryOperator.And,
            source,
            new ConstExpr(range, mask),
          );
          // A mask equal to the source view still matters in the wider result.
          if (bits <= 128) insert.integer = integerSemantics(bits);
          if (shift) {
            insert = new BinaryExpr(
              range,
              BinaryOperator.Shl,
              insert,
              new ConstExpr(range, Number(shift)),
            );
          }
        }
        const merged = insert
          ? new BinaryExpr(range, BinaryOperator.Or, kept, insert)
          : kept;
        if (old) values.set(alias, merged);
        // The source may change or a join may clear the cache before
        // the wider read. Keep one update at the original write.
        if (live && bits > widest) {
          widest = bits;
          assignment.target = new VarRefExpr(range, alias);
          assignment.value = merged;
        }
      }
      if (widest > width && assignment.target instanceof VarRefExpr) {
        const container = assignment.target.name;
        for (const view of arch.overlappingRegisters(container)) {
          if (!readNames?.has(view)) continue;
          const slice = registerSlice(arch, view, container);
          if (slice) storedViews.set(view, slice);
        }
      } else {
        storedViews.delete(name);
      }
    };

    const processList = (
      list: AstNode[],
      incoming = new Map<string, ExprNode>(),
    ) => {
      const values = new Map(incoming);
      const substitute = (node: AstNode) =>
        this.substituteRegisters(node, values, arch, storedViews);

      for (const stmt of list) {
        // A statement starting a multi-predecessor basic block is a join
        // even before GotoLabeler has materialized its label: values from
        // the textually preceding path are not the only ones arriving.
        if (joinAddrs.has(stmt.addrRange?.[0])) values.clear();
        if (stmt.kind === AstKind.Assignment) {
          const assignment = stmt as AssignmentNode;
          assignment.value = substitute(assignment.value);
          if (assignment.target instanceof VarRefExpr) {
            const name = assignment.target.name;
            if (arch.isRegister(name)) {
              recordWrite(assignment, name, values);
            }
          } else {
            assignment.target = substitute(assignment.target);
          }
          // Both the value and the destination address observe memory before
          // this write. Later uses must keep the value of any saved load.
          if (writesMemory(assignment)) invalidateMemory(values);
          if (containsObservableEffect(assignment.value)) values.clear();
          continue;
        }

        if (stmt.kind === AstKind.If) {
          const node = stmt as IfNode;
          node.condition = substitute(node.condition);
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
            if (node.iter) {
              this.collectAssignedRegisters(node.iter, arch, redefined);
            }
            for (const name of [...values.keys()]) {
              if (redefined.has(name)) values.delete(name);
            }
            // Inlining a saved load into a repeated condition would read it
            // again after stores in the body or iteration expression.
            if (
              (node.init && writesMemory(node.init)) ||
              writesMemory(node.body) ||
              (node.iter && writesMemory(node.iter)) ||
              containsObservableEffect(node)
            ) invalidateMemory(values);
            node.condition = substitute(node.condition);
          }
          processList(node.body.statements);
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Block) {
          processList((stmt as BlockNode).statements, values);
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Switch) {
          const node = stmt as SwitchNode;
          node.expr = substitute(node.expr);
          // A case can fall through after storing into memory another case
          // reads. Its saved register values must not become fresh loads.
          if (writesMemory(node) || containsObservableEffect(node)) {
            invalidateMemory(values);
          }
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
            const catchValues = new Map(values);
            if (
              writesMemory(node.tryBlock) ||
              containsObservableEffect(node.tryBlock)
            ) invalidateMemory(catchValues);
            processList(node.catchBlock.statements, catchValues);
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
        substitute(stmt);
        if (writesMemory(stmt)) invalidateMemory(values);
        if (containsObservableEffect(stmt) || stmt.kind === AstKind.Goto) {
          values.clear();
        }
      }
    };

    processList(stmts);
    if (removeDeadAssignments) {
      this.removeUnreadRegisterAssignments(stmts, arch);
      this.removeOverwrittenRegisterAssignments(stmts, arch);
    }
  }

  private removeOverwrittenRegisterAssignments(
    stmts: AstNode[],
    arch: ArchModel,
  ): void {
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const assignment = list[i];
        if (
          !(assignment instanceof AssignmentNode) ||
          !(assignment.target instanceof VarRefExpr) ||
          !arch.isRegister(assignment.target.name) ||
          containsObservableEffect(assignment.value)
        ) continue;
        const name = assignment.target.name;
        const aliases = arch.overlappingRegisters(name);
        for (let j = i + 1; j < list.length; j++) {
          const next = list[j];
          if ([...variableReadNames(next)].some((read) => aliases.has(read))) {
            break;
          }
          if (
            !(next instanceof AssignmentNode) ||
            !(next.target instanceof VarRefExpr) ||
            containsObservableEffect(next.value)
          ) break;
          if (arch.registerWriteDefines(next.target.name, name)) {
            list.splice(i, 1);
            break;
          }
        }
      }
    });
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
        if (key === "integer" || key === "address") continue;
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
    parameters: ReadonlyArray<{ name: string; storage?: VariableReference }>,
  ): void {
    // Only track copies of immutable parameters, keyed by register view.
    const values = new Map<string, string>();

    // Argument registers hold their incoming parameter only until a call
    // clobbers them (they are caller-saved). `paramLive` tracks which still do,
    // so `x21 = x0` AFTER a call is NOT recorded as a parameter copy.
    const argAliases = new Set<string>();
    for (const reg of arch.getArgumentRegisters()) {
      for (const alias of arch.aliasesOf(reg)) argAliases.add(alias);
    }
    for (const parameter of parameters) {
      if (typeof parameter.storage !== "string" || !parameter.storage) continue;
      for (const alias of arch.aliasesOf(parameter.storage)) {
        argAliases.add(alias);
      }
    }
    const paramLive = new Set(argAliases);

    const paramNameFor = (regName: string): string | undefined => {
      return paramLive.has(regName)
        ? functionParameterForRegister(parameters, regName, arch)?.name
        : undefined;
    };

    const kill = (regName: string) => {
      for (const alias of arch.overlappingRegisters(regName)) {
        values.delete(alias);
        paramLive.delete(alias);
      }
    };

    const substitute = (node: AstNode) =>
      rewriteExpressions(node, (ref) => {
        if (!(ref instanceof VarRefExpr)) return ref;
        const replacement = values.get(ref.name);
        return replacement
          ? new VarRefExpr(ref.addrRange, replacement, ref.typeInfo)
          : ref;
      });

    const killSubtree = (node: AstNode) => {
      const assigned = new Set<string>();
      this.collectAssignedRegisters(node, arch, assigned);
      for (const alias of assigned) {
        values.delete(alias);
        paramLive.delete(alias);
      }
    };

    const walk = (list: AstNode[]) => {
      for (const stmt of list) {
        if (stmt.kind === AstKind.Goto || stmt.kind === AstKind.Label) {
          values.clear();
          paramLive.clear();
          continue;
        }
        const clobbersArguments = containsObservableEffect(stmt);
        const finishStatement = () => {
          if (
            someAst(stmt, (n) =>
              n instanceof CallExpr &&
              (n.callKind === "opaque-effect" || n.machineClobbers === "all"))
          ) {
            values.clear();
            paramLive.clear();
            return;
          }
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
              for (const alias of arch.aliasesOf(target.name)) {
                if (canForwardWrite(arch, target.name, alias)) {
                  values.set(alias, paramName);
                }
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
          // A copy learned on just one arm cannot reach its sibling or
          // become the definition at the join.
          killSubtree(node.thenBlock);
          if (node.elseBlock) {
            walk(node.elseBlock.statements);
            killSubtree(node.elseBlock);
          }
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
          for (const c of node.cases) {
            walk(c.body.statements);
            killSubtree(c.body);
          }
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
    node: AstNode,
    arch: ArchModel,
    out: Set<string>,
  ): void {
    walkAst(node, (child) => {
      const target = child.kind === AstKind.Assignment
        ? (child as AssignmentNode).target
        : undefined;
      const name = target instanceof VarRefExpr
        ? target.name
        : child.kind === AstKind.VariableDecl
        ? (child as VariableDeclNode).name
        : undefined;
      if (name && arch.isRegister(name)) {
        for (const alias of arch.overlappingRegisters(name)) out.add(alias);
      }
    });
  }

  private substituteRegisters(
    node: AstNode,
    values: Map<string, ExprNode>,
    arch: ArchModel,
    storedViews: ReadonlyMap<string, RegisterSlice>,
  ): AstNode {
    return rewriteExpressions(node, (expression) => {
      if (expression instanceof VarRefExpr) {
        const slice = storedViews.get(expression.name);
        if (!slice) return values.get(expression.name) ?? expression;
        const { container, shift, mask } = slice;
        const range = expression.addrRange;
        let word: ExprNode = new VarRefExpr(range, container);
        if (shift) {
          word = new BinaryExpr(
            range,
            BinaryOperator.Shr,
            word,
            new ConstExpr(range, Number(shift)),
          );
          const bits = arch.registerBitWidth(container);
          if (bits <= 128) word.integer = integerSemantics(bits);
        }
        return new BinaryExpr(
          range,
          BinaryOperator.And,
          word,
          new ConstExpr(range, mask),
        );
      }
      // Arguments were rewritten first. An unresolved selector can still have
      // known low bits. Keep the actual argument and the lookup number intact.
      if (
        expression instanceof CallExpr && expression.syscall &&
        expression.syscall.number === undefined &&
        expression.args[0] instanceof VarRefExpr
      ) {
        const selector = expression.args[0];
        const syscall = expression.syscall;
        for (const alias of arch.aliasesOf(selector.name)) {
          const value = values.get(alias);
          if (
            !(value instanceof ConstExpr) || typeof value.value === "string" ||
            arch.registerBitOffset(alias, selector.name) !== 0
          ) continue;
          const bits = arch.registerBitWidth(alias);
          const n = exactInteger(value.value);
          if (
            n === undefined || bits <= (syscall.numberHint?.bits ?? 0) ||
            bits >= (selector.integer?.bits ?? 0)
          ) continue;
          const low = Number(BigInt.asUintN(bits, n));
          if (Number.isSafeInteger(low)) {
            syscall.numberHint = { bits, value: low };
          }
        }
      }
      if (expression instanceof MemExpr) {
        if (
          expression.expr instanceof UnaryExpr &&
          expression.expr.op === UnaryOperator.AddressOf
        ) return expression.expr.operand;
        if (expression.expr instanceof BinaryExpr) {
          const binary = expression.expr;
          const leftPointer = (binary.left.typeInfo as TypeInfo | undefined)
            ?.isPointer;
          const rightPointer = (binary.right.typeInfo as TypeInfo | undefined)
            ?.isPointer;
          const operands = leftPointer && !rightPointer
            ? [binary.left, binary.right]
            : rightPointer && !leftPointer
            ? [binary.right, binary.left]
            : undefined;
          if (operands) {
            const pointee = (operands[0].typeInfo as TypeInfo | undefined)
              ?.underlyingType;
            const width = (expression.typeInfo as TypeInfo | undefined)?.size;
            if (width && pointee?.size && width !== pointee.size) {
              return expression;
            }
            const index = this.elementIndex(
              operands[0].typeInfo as TypeInfo | undefined,
              operands[1],
            );
            if (index === undefined) return expression;
            const element = new ArrayAccessExpr(
              expression.addrRange,
              operands[0],
              index,
              expression.typeInfo,
            );
            element.integer = expression.integer;
            return element;
          }
        }
      }
      return expression;
    });
  }

  /**
   * The element index a byte offset selects through a typed pointer:
   * `*(argv + 8)` is `argv[1]`, not `argv[8]`. A constant that is not a
   * whole number of elements is not an index (undefined keeps the deref);
   * with an unknown element size only a constant offset is passed through.
   */
  private elementIndex(
    pointer: TypeInfo | undefined,
    offset: ExprNode,
  ): ExprNode | undefined {
    const pointee = pointer?.underlyingType;
    const bytes = pointee && pointee.size > 0
      ? Math.max(1, Math.ceil(pointee.size / 8))
      : undefined;
    if (bytes === undefined) return undefined;
    if (!(offset instanceof ConstExpr) || typeof offset.value !== "number") {
      return bytes === 1 ? offset : undefined;
    }
    if (bytes === 1) return offset;
    if (offset.value % bytes !== 0) return undefined;
    return new ConstExpr(offset.addrRange, offset.value / bytes);
  }

  removeUnreadRegisterAssignments(
    stmts: AstNode[],
    arch: ArchModel,
    scope?: AstNode[],
  ): void {
    // Liveness must consider the whole function: a branch may set a register
    // that a shared labeled tail in the parent (or a sibling arm) reads.
    const root = scope ?? stmts;
    if (containsStateBarrier(root)) return;
    for (const stmt of stmts) {
      for (const child of childStatementLists(stmt)) {
        this.removeUnreadRegisterAssignments(child, arch, root);
      }
    }

    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];
      if (stmt.kind !== AstKind.Assignment) continue;
      const assignment = stmt as AssignmentNode;
      if (!(assignment.target instanceof VarRefExpr)) continue;
      const name = assignment.target.name;
      if (
        !arch.isRegister(name) || containsObservableEffect(assignment.value)
      ) {
        continue;
      }
      const reads = variableReadNames(root.filter((node) => node !== stmt));
      if (
        !Array.from(arch.aliasesOf(name)).some((alias) => reads.has(alias))
      ) {
        stmts.splice(i, 1);
      }
    }
  }

  /**
   * Fold a Swift small-string argument pair `(payload, discriminator)` in call
   * sites into a single string literal: `Text.Storage(19279, -2161…)` becomes
   * `Text.Storage("OK")`. The discriminator's top byte is `0xE0|len`; the
   * preceding payload constant decodes to that many printable bytes.
   */
  foldSwiftSmallStringArgs(stmts: AstNode[]): void {
    walkAst(stmts, (node) => {
      if (node.kind !== AstKind.Call) return;
      const args = (node as CallExpr).args;
      for (let i = 0; i + 1 < args.length; i++) {
        const data = args[i];
        const discriminator = args[i + 1];
        if (
          data.kind !== AstKind.Const || discriminator.kind !== AstKind.Const
        ) {
          continue;
        }
        const payload = (data as ConstExpr).value;
        const tag = (discriminator as ConstExpr).value;
        if (typeof payload === "string" || typeof tag === "string") continue;
        const text = decodeSwiftSmallString(payload, tag);
        if (text === undefined) continue;
        (data as any).asciiComment = text; // the raw value stays for provenance
        args.splice(i + 1, 1); // drop the discriminator half
      }
    });
  }

  /**
   * Fold a constant into an immediately-following self-update: `int w8 = 100;
   * w8 = argc * w8` becomes `int w8 = argc * 100`. The compiler materializes a
   * constant in a register and then overwrites it in place (multiply-by-const,
   * mask-by-const); the intermediate constant is noise. Only the adjacent case
   * (nothing reads the register in between) is folded.
   */
  foldConstantSelfUpdates(stmts: AstNode[]): void {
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
          if (variableReadNames(update).has(name)) {
            (decl as VariableDeclNode).initializer = replaceVariableReads(
              update,
              name,
              () => value as ExprNode,
            );
            list.splice(i + 1, 1);
            i--;
          }
        }
      }
      for (const stmt of list) {
        for (const child of childStatementLists(stmt)) walk(child);
      }
    };
    walk(stmts);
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
  resolveSwiftPropertyAccessors(
    stmts: AstNode[],
    indirect?: SwiftIndirectResult,
  ): void {
    const isGetter = (n: any): boolean =>
      n?.kind === AstKind.Call &&
      /wrappedValue(?:.*g_?|\.getter)$/.test(String(n.func));
    // A getter whose value is not consumed in place returned it through
    // memory (a generic wrappedValue getter): see connectIndirectGetter.
    const isBareGetter = (stmt: AstNode): boolean =>
      stmt.kind === AstKind.ExprStmt && isGetter((stmt as ExprStmtNode).expr);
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
        if (key === "integer" || key === "address") continue;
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
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        // Substitute using the field source seen earlier in THIS list, before
        // recording this statement's own source.
        if (pending && !ambiguous) {
          if (indirect && isBareGetter(stmt)) {
            const source = pending;
            const removed = this.connectIndirectGetter(
              list,
              i,
              () => projected(source),
              indirect,
            );
            if (removed > 0) {
              pending = undefined;
              i -= removed; // the next statement moved up to i - removed + 1
              continue;
            }
          }
          if (substitute(stmt, pending) > 0) pending = undefined;
        }
        for (const child of childStatementLists(stmt)) walk(child);
        const src = fieldSourceOf(stmt);
        if (src) {
          ambiguous = pending !== undefined; // a second unconsumed source
          pending = src;
        }
      }
    };
    walk(stmts);
  }

  /**
   * Indirect-result form of the getter connection. A generic `wrappedValue`
   * getter returns through memory: the caller parks the result slot's address
   * in the indirect-result register, calls, then reads the words back:
   *
   *   x8 = &var_20h; getter(); x20 = var_28h; x2 = var_20h;
   *   if ((x2 == K1) && (x20 == K2)) ...
   *
   * Bind the slot pair to the field the getter reads and rewrite its readers:
   * the two-word compare against a small-string literal folds to
   * `self.field == "literal"`, an adjacent `(lo, hi)` call-argument pair
   * becomes the field, and any other read of the low word reads the field.
   * The binding ends at the first write to either slot, including its address
   * escaping (a setter reuses the same temporary). Returns the number of
   * statements removed (the address setup and the call), 0 when the shape
   * does not match.
   */
  private connectIndirectGetter(
    list: AstNode[],
    callIdx: number,
    field: () => MemberAccessExpr,
    indirect: SwiftIndirectResult,
  ): number {
    // The result slot: the nearest preceding `x8 = &slot`, separated from
    // the call only by plain register writes (argument setup).
    let setupIdx = -1;
    let lo: string | undefined;
    for (let j = callIdx - 1; j >= 0 && callIdx - j <= 4; j--) {
      const write = variableWrite(list[j]);
      if (!write || containsObservableEffect(list[j])) break;
      const value = write.value as ExprNode | undefined;
      if (
        write.name === indirect.register &&
        value?.kind === AstKind.Unary &&
        (value as UnaryExpr).op === UnaryOperator.AddressOf &&
        (value as UnaryExpr).operand.kind === AstKind.VarRef
      ) {
        setupIdx = j;
        lo = ((value as UnaryExpr).operand as VarRefExpr).name;
        break;
      }
    }
    if (setupIdx < 0 || lo === undefined) return 0;
    const words = new Map<string, SwiftStringWord>([[lo, "lo"]]);
    const hi = indirect.nextWord(lo);
    if (hi !== undefined) words.set(hi, "hi");
    list.splice(callIdx, 1);
    list.splice(setupIdx, 1);
    this.rewriteIndirectResultReads(list, setupIdx, words, field);
    return 2;
  }

  private rewriteIndirectResultReads(
    list: AstNode[],
    start: number,
    words: Map<string, SwiftStringWord>,
    field: () => MemberAccessExpr,
  ): void {
    const slots = Array.from(words.keys());
    const wordOf = (expr: ExprNode): SwiftStringWord | undefined =>
      expr.kind === AstKind.VarRef
        ? words.get((expr as VarRefExpr).name)
        : undefined;
    const slotDies = (stmt: AstNode): boolean =>
      someAst(stmt, (node) =>
        (node.kind === AstKind.Assignment &&
          (node as AssignmentNode).target.kind === AstKind.VarRef &&
          slots.includes(
            ((node as AssignmentNode).target as VarRefExpr).name,
          )) ||
        (node.kind === AstKind.VariableDecl &&
          slots.includes((node as VariableDeclNode).name)) ||
        (node.kind === AstKind.Unary &&
          (node as UnaryExpr).op === UnaryOperator.AddressOf &&
          (node as UnaryExpr).operand.kind === AstKind.VarRef &&
          slots.includes(((node as UnaryExpr).operand as VarRefExpr).name)));
    for (let k = start; k < list.length; k++) {
      const stmt = list[k];
      // A register copy of a word carries the word along and stays as it is
      // (dead once its readers are rewritten); any other write to a tracked
      // register drops it.
      const write = variableWrite(stmt);
      if (write && !slots.includes(write.name)) {
        const word = write.value ? wordOf(write.value as ExprNode) : undefined;
        if (word) {
          words.set(write.name, word);
          continue;
        }
        words.delete(write.name);
      }
      if (stmt.kind === AstKind.If) {
        const node = stmt as IfNode;
        const folded = foldSwiftStringEquality(
          node.condition as ExprNode,
          wordOf,
          (expr) => this.reachingConstant(list, k, expr),
          field,
        );
        if (folded) node.condition = folded;
      }
      if (slotDies(stmt)) break;
      walkAst(stmt, (node) => {
        if (node.kind !== AstKind.Call) return;
        const args = (node as CallExpr).args;
        for (let a = 0; a + 1 < args.length; a++) {
          if (wordOf(args[a]) === "lo" && wordOf(args[a + 1]) === "hi") {
            args.splice(a, 2, field());
          }
        }
      });
      for (const [name, word] of words) {
        if (word === "lo") replaceVariableReads(stmt, name, () => field());
      }
    }
  }

  /** The constant a same-list read carries, through plain register copies. */
  private reachingConstant(
    list: AstNode[],
    at: number,
    expr: ExprNode,
  ): ConstExpr | undefined {
    if (expr.kind === AstKind.Const) return expr as ConstExpr;
    if (expr.kind !== AstKind.VarRef) return undefined;
    const name = (expr as VarRefExpr).name;
    for (let j = at - 1; j >= 0; j--) {
      const stmt = list[j];
      const write = variableWrite(stmt);
      if (write?.name === name) {
        return write.value?.kind === AstKind.Const
          ? (write.value as ConstExpr)
          : undefined;
      }
      if (!write && childStatementLists(stmt).length > 0) return undefined;
    }
    return undefined;
  }

  /**
   * Give width aliases of the same storage (e.g. arm64 w19/x19, x86 eax/rax)
   * one consistent display name. Rule: prefer the width actually written in
   * this function; when several widths are written, use the widest written
   * one. Groups that are only read keep their spelled names.
   */
  canonicalizeRegisterWidths(stmts: AstNode[], arch: ArchModel): void {
    const written = new Set<string>();
    walkAst(stmts, (node) => {
      if (node.kind === AstKind.Assignment) {
        const target = (node as AssignmentNode).target;
        if (target instanceof VarRefExpr && arch.isRegister(target.name)) {
          written.add(target.name);
        }
      }
    });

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
    walkAst(stmts, (node) => {
      if (node instanceof VarRefExpr && rename.has(node.name)) {
        node.name = rename.get(node.name)!;
      }
    });
  }

  /**
   * Rename ABI argument-register reads that still denote untouched function
   * inputs. Writes keep their register spelling, and calls clobber return
   * registers before any later reads are considered.
   */
  renameInputRegisters(
    stmts: AstNode[],
    parameters: ReadonlyArray<
      { name: string; storage?: VariableReference; type?: unknown }
    >,
    arch: ArchModel,
  ): void {
    // A register read before its first write in a loop is a loop-carried
    // value, not an immutable parameter on every iteration. Capture the
    // incoming value once so subsequent reads keep their storage identity.
    const argumentRegisters = arch.getArgumentRegisters();
    const storedParameters = parameters.flatMap((parameter, index) => {
      const storage = parameter.storage ?? argumentRegisters[index];
      return typeof storage === "string" && storage
        ? [{ parameter, storage, aliases: arch.aliasesOf(storage) }]
        : [];
    });
    const captures = new Map<string, typeof storedParameters[number]>();
    const scanConditionalWrites = (
      list: AstNode[],
      incoming: ReadonlySet<string>,
    ): Set<string> => {
      const defined = new Set(incoming);
      for (const node of list) {
        if (node instanceof IfNode) {
          const thenDefined = scanConditionalWrites(
            node.thenBlock.statements,
            defined,
          );
          const elseDefined = scanConditionalWrites(
            node.elseBlock?.statements ?? [],
            defined,
          );
          // A one-sided write needs incoming storage only when no earlier
          // definition already supplies it on every path to this branch.
          for (const entry of storedParameters) {
            if (
              [...entry.aliases].some((name) =>
                !defined.has(name) &&
                thenDefined.has(name) !== elseDefined.has(name)
              )
            ) captures.set(entry.storage, entry);
          }
          for (const name of thenDefined) {
            if (elseDefined.has(name)) defined.add(name);
          }
        } else {
          const write = variableWrite(node);
          if (write && arch.isRegister(write.name)) {
            for (const name of arch.aliasesOf(write.name)) defined.add(name);
          }
          for (const child of childStatementLists(node)) {
            scanConditionalWrites(child, defined);
          }
          if (node.kind === AstKind.Label || node.kind === AstKind.Goto) {
            defined.clear();
          }
        }
      }
      return defined;
    };
    scanConditionalWrites(stmts, new Set());
    walkAst(stmts, (node) => {
      if (!(node instanceof LoopNode)) return;
      const written = new Set<string>();
      this.collectAssignedRegisters(node.body, arch, written);
      if (node.iter) this.collectAssignedRegisters(node.iter, arch, written);
      const defined = new Set<string>();
      const parts = node.loopType === LoopType.DoWhile
        ? [...node.body.statements, node.iter, node.condition]
        : [node.condition, ...node.body.statements, node.iter];
      for (const part of parts) {
        if (!part) continue;
        const reads = variableReadNames(part);
        for (const entry of storedParameters) {
          if (
            [...entry.aliases].some((name) =>
              written.has(name) && reads.has(name) && !defined.has(name)
            )
          ) captures.set(entry.storage, entry);
        }
        if (
          part instanceof AssignmentNode && part.target instanceof VarRefExpr
        ) {
          for (const alias of arch.aliasesOf(part.target.name)) {
            defined.add(alias);
          }
        }
      }
    });
    for (const { storage, parameter } of [...captures.values()].reverse()) {
      if (parameter.name === storage) {
        continue;
      }
      stmts.unshift(
        new AssignmentNode(
          [0, 0],
          new VarRefExpr([0, 0], storage, parameter.type as TypeInfo),
          new VarRefExpr([0, 0], parameter.name, parameter.type as TypeInfo),
        ),
      );
    }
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
          const stored = parameters.find((parameter) =>
            typeof parameter.storage === "string" &&
            arch.sameRegister(parameter.storage, ref.name)
          );
          const selfReg = arch.selfRegisterName?.();
          if (!stored && selfReg && arch.sameRegister(ref.name, selfReg)) {
            ref.name = "self";
            return;
          }
          const parameter = stored ??
            functionParameterForRegister(parameters, ref.name, arch);
          if (parameter?.name) {
            ref.name = parameter.name;
            // The parameter's declared type outranks the register width.
            if (parameter.type) ref.typeInfo = parameter.type as TypeInfo;
          }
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
      if (node.kind === AstKind.If) {
        // The arms are alternatives: a write in one arm does not precede
        // the other arm's reads, only what follows the whole statement.
        visit(node.condition);
        const before = new Set(overwritten);
        visit(node.thenBlock);
        const afterThen = new Set(overwritten);
        overwritten.clear();
        for (const name of before) overwritten.add(name);
        visit(node.elseBlock);
        for (const name of afterThen) overwritten.add(name);
        return;
      }
      if (node.kind === AstKind.Loop && node.loopType === LoopType.DoWhile) {
        // A rotated loop tests the result produced by its body, not ABI inputs.
        visit(node.body);
        visit(node.condition);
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
        const target = new VarRefExpr(node.addrRange, node.func);
        if (arch.isRegister(target.name)) {
          visit(target);
          if (target.name !== node.func) node.func = target.name;
        }
        for (const arg of node.args || []) visit(arg);
        // Pure machine predicates and missing inputs have no ABI result
        // register. In particular, testing overflow must not kill x0.
        if (
          node.callKind === "pure-intrinsic" ||
          node.callKind === "unknown-value"
        ) return;
        if ((node as CallExpr).callKind === "opaque-effect") {
          for (const register of arch.getRegisterSizes().keys()) {
            markOverwritten(register);
          }
          return;
        }
        if ((node as CallExpr).callKind === "system-effect") {
          const clobbers = (node as CallExpr).machineClobbers;
          for (
            const register of clobbers === "all"
              ? arch.getRegisterSizes().keys()
              : clobbers ?? []
          ) {
            markOverwritten(register);
          }
          return;
        }
        const call = node as CallExpr;
        for (
          const reg of call.returnStorage
            ? arch.aliasesOf(call.returnStorage)
            : arch.returnRegisterAliases()
        ) markOverwritten(reg);
        const resultStorage = call.returnStorage ??
          arch.returnStorageForType(call.typeInfo);
        if (resultStorage) markOverwritten(resultStorage);
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        if (key === "integer" || key === "address") continue;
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
        const autoWidthFact = !!fact && isAutoNamedSlot(name) &&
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
    walkAst(stmts, (node) => {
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
    });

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
    // Bare declarations have no references of their own, so removing one
    // cannot affect which other declarations are used.
    let refs: Set<string> | undefined;
    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.kind !== AstKind.VariableDecl) continue;
      const decl = s as VariableDeclNode;
      if (decl.initializer !== undefined) continue;
      refs ??= this.collectVarRefs(stmts);
      if (!refs.has(decl.name)) {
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
    walkAst(stmts, (node) => {
      if (node.kind === AstKind.Block) {
        this.mergeDeclsInBlock((node as BlockNode).statements);
      }
    });
  }

  private mergeDeclsInBlock(stmts: AstNode[]): void {
    // Keep a declaration eligible only until its first reference. Inspect
    // the RHS before the write to preserve reads of incoming registers.
    const pending = new Map<string, number>();
    const merged = new Set<number>();
    const markUse = (node: AstNode) => {
      if (node instanceof VarRefExpr) pending.delete(node.name);
    };
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s instanceof VariableDeclNode && s.initializer === undefined) {
        pending.set(s.name, i);
        continue;
      }
      if (!pending.size) continue;
      if (!(s instanceof AssignmentNode && s.target instanceof VarRefExpr)) {
        walkAst(s, markUse);
        continue;
      }
      walkAst(s.value, markUse);
      const index = pending.get(s.target.name);
      if (index === undefined) continue;
      const decl = stmts[index] as VariableDeclNode;
      decl.initializer = s.value;
      decl.addrRange = s.addrRange;
      stmts[i] = decl;
      merged.add(index);
      pending.delete(decl.name);
    }
    if (!merged.size) return;
    let write = 0;
    for (let i = 0; i < stmts.length; i++) {
      if (!merged.has(i)) stmts[write++] = stmts[i];
    }
    stmts.length = write;
  }

  private collectVarRefs(node: AstNode | readonly AstNode[]): Set<string> {
    const refs = new Set<string>();
    walkAst(node, (child) => {
      if (child instanceof VarRefExpr) refs.add(child.name);
    });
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
          !statementTerminates(prev)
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
    const terminalTail = statementTerminates(stmts.at(-1));
    if (
      hasReturn || terminalTail ||
      someAst(
        stmts,
        (n) => n instanceof CallExpr && n.callKind === "opaque-effect",
      )
    ) return;

    stmts.push(
      returnType?.name.trim().toLowerCase() === "void"
        ? this.syntheticVoidReturn(endAddr)
        : this.syntheticReturnZero(endAddr),
    );
  }

  // A computed scalar can be returned after a pure exit guard when
  // the only path reaching the return has not changed any of its inputs.
  // This is a local proof, independent of flattened IR snapshot order.
  foldGuardedResult(stmts: AstNode[], arch: ArchModel): void {
    const ret = stmts.at(-1), guard = stmts.at(-2), def = stmts.at(-3);
    if (
      !(ret instanceof ReturnNode) || !(ret.expr instanceof VarRefExpr) ||
      !(guard instanceof IfNode) || guard.elseBlock ||
      !statementTerminates(guard.thenBlock) ||
      !(def instanceof VariableDeclNode) || def.name !== ret.expr.name ||
      !arch.isReturnRegister(def.name) ||
      !(def.initializer instanceof BinaryExpr) ||
      !["&", "|", "^"].includes(def.initializer.op) ||
      variableReadNames(def.initializer).has(def.name) ||
      someAst(
        stmts,
        (n) => n.kind === AstKind.Goto || n.kind === AstKind.Label,
      ) ||
      someAst(guard, (n) => n instanceof VarRefExpr && n.name === def.name) ||
      someAst(
        [def.initializer, guard.condition],
        (n) =>
          !(n instanceof VarRefExpr ||
            n instanceof ConstExpr || n instanceof BinaryExpr ||
            n instanceof CastExpr),
      )
    ) return;
    ret.expr = def.initializer;
    stmts.splice(stmts.length - 3, 1);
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
