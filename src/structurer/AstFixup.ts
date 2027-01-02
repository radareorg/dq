import { isRegisterCallTarget } from "../utils/SymbolName.ts";
import { integerPredicate, negateExpression } from "../ast/Condition.ts";
import {
  constantByteAddress,
  interiorAddress,
} from "../semantics/MemoryAddress.ts";
import type { entryFrame } from "./StackSlot.ts";
import type { VariableReference } from "../r2/RadareInterface.ts";
// src/structurer/AstFixup.ts
// Extracted from Structurer.ts - handles AST post-processing and fixups

import {
  callBoundary,
  countMachineReads,
  forEachWrittenView,
  statementPaths,
} from "./RegisterLiveness.ts";
import { type IRInstruction, type IRVariableFact, TypeInfo } from "../ir/IR.ts";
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
  type FunctionNode,
  GotoNode,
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
  collectBranchTargets,
  containsCall,
  containsObservableEffect,
  forEachStatementList,
  isFunctionExit,
  isPureMachineIntrinsic,
  isStateBarrier,
  localFacts,
  machineReads,
  MAX_DUPLICATED_NODES,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  statementTerminates,
  storeAddressExpression,
  variableNames,
  variableReadNames,
  variableReads,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { recoverStackArrays } from "./StackArrays.ts";
import { Logger } from "../utils/Logger.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { functionParameterForRegister } from "../analysis/FunctionParameterStorage.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { type RegisterSlice, registerSlice } from "../ir/Storage.ts";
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
          !(value instanceof CallExpr) ||
          // Native register calls may still use the bare dispatch register
          // as their name. Keep the saved target instead of reloading it.
          !(value.untypedCallee || !value.callee && !value.receiver &&
              value.targetAddr === undefined &&
              isRegisterCallTarget(value.func)) ||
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
  foldBranchAssignments(
    stmts: AstNode[],
    arch: ArchModel,
    selection: "argument" | "string" = "argument",
  ): void {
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
        // A C string selection can live in a saved register across
        // other calls. Preserve managed-language branch shapes and
        // wait for labels before folding these longer live ranges.
        if (
          !(first.target instanceof VarRefExpr) ||
          !(second.target instanceof VarRefExpr) ||
          (selection === "argument"
            ? arch.argumentIndex(first.target.name) < 0
            : !arch.isRegister(first.target.name) ||
              first.target.name !== second.target.name ||
              ![first.value, second.value].every((v) =>
                v instanceof ConstExpr && typeof v.value === "string" &&
                !v.literalKind
              )) ||
          first.indirectStore || second.indirectStore ||
          !arch.sameRegister(first.target.name, second.target.name) ||
          containsObservableEffect(first) ||
          containsObservableEffect(second)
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
    // A summary about memory effects says nothing about ABI clobbers.
    const breaksPropagation = (node: AstNode) =>
      containsObservableEffect(
        node,
        (call) => call.callKind === "pure-intrinsic",
      );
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
    const invalidateWrites = (
      values: Map<string, ExprNode>,
      writes: ReadonlySet<string>,
    ) => {
      if (!writes.size) return;
      for (const [name, value] of values) {
        if (
          writes.has(name) ||
          [...variableReadNames(value)].some((r) => writes.has(r))
        ) values.delete(name);
      }
    };
    const invalidateMemory = (values: Map<string, ExprNode>): void => {
      for (const [name, value] of values) {
        if (readsMemory(value)) values.delete(name);
      }
    };
    let readNames: Set<string> | undefined;
    // Count uses of each definition, not all reads of the register name.
    // A later write ends the old value only in the views it fully covers.
    const repeatedDefinitions = (list: AstNode[]) => {
      const repeated = new Set<AstNode>();
      const counts = new Map<string, number>();
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        const write = variableWrite(stmt);
        if (write && arch.isRegister(write.name)) {
          let uses = 0;
          forEachWrittenView(arch, write.name, (view) => {
            uses += counts.get(view) ?? 0;
            counts.delete(view);
          });
          if (uses > 1) repeated.add(stmt);
        }
        for (const name of machineReads(stmt, arch)) {
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
      return repeated;
    };
    // A join discards known values, but every path still reads the same
    // bits of the register that holds a materialized partial write.
    const storedViews = new Map<string, RegisterSlice>();
    const recordWrite = (
      assignment: AssignmentNode,
      name: string,
      values: Map<string, ExprNode>,
      repeated: (stmt: AstNode) => boolean,
      written: Set<string>,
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
      const source = assignment.value as ExprNode;
      const reads = variableReadNames(source);
      let size = 0;
      const unsafe = aliases.some((alias) => reads.has(alias)) ||
        someAst(
          assignment.value,
          (node) =>
            node instanceof MemExpr && !!node.hardwareRegister ||
            ++size === MAX_DUPLICATED_NODES + 1 && !!source.integer &&
              repeated(assignment),
        );
      const width = arch.registerBitWidth(name);
      const value = truncateInteger(source, width);
      const part =
        source instanceof ConstExpr && typeof source.value !== "string"
          ? exactInteger(source.value)
          : undefined;
      const replay = !unsafe &&
        (part !== undefined || source instanceof VarRefExpr);
      // SETcc can overwrite just the low byte of a wider live value.
      // Keep that value at the write and evaluate the condition once.
      const inPlace = source instanceof MemExpr || source instanceof CallExpr ||
        width === 8 && !!integerPredicate(source) &&
          aliases.some((alias) =>
            arch.registerBitWidth(alias) > width && written.has(alias)
          );
      written.add(name);
      let widest = width;
      for (const alias of aliases) {
        const old = replay ? values.get(alias) : undefined;
        values.delete(alias);
        if (canForwardWrite(arch, name, alias)) {
          if (!unsafe) {
            const view = arch.registerBitWidth(alias);
            values.set(
              alias,
              view < width ? truncateInteger(value, view) : value,
            );
          }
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
      const written = new Set<string>();
      let multiple: Set<AstNode> | undefined;
      const repeated = (stmt: AstNode) =>
        (multiple ??= repeatedDefinitions(list)).has(stmt);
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
          if (assignment.indirectStore) {
            values.clear();
            continue;
          }
          if (assignment.target instanceof VarRefExpr) {
            const name = assignment.target.name;
            if (arch.isRegister(name)) {
              recordWrite(assignment, name, values, repeated, written);
            }
          } else {
            assignment.target = substitute(assignment.target);
          }
          // Both the value and the destination address observe memory before
          // this write. Later uses must keep the value of any saved load.
          if (writesMemory(assignment)) invalidateMemory(values);
          if (breaksPropagation(assignment.value)) values.clear();
          continue;
        }

        if (stmt.kind === AstKind.If) {
          const node = stmt as IfNode;
          node.condition = substitute(node.condition);
          if (breaksPropagation(node.condition)) values.clear();
          processList(node.thenBlock.statements, values);
          if (node.elseBlock) processList(node.elseBlock.statements, values);
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Loop) {
          const node = stmt as LoopNode;
          if (node.condition) {
            // Initialization runs before the first test. Every later
            // test also observes body and iteration writes. A cached
            // expression depends on its inputs as well as its destination.
            invalidateWrites(values, this.assignedRegisters(arch, node));
            // Inlining a saved load into a repeated condition would read it
            // again after stores in the body or iteration expression.
            if (containsCall(node)) values.clear();
            else if (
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
          if (containsCall(node)) values.clear();
          else if (writesMemory(node) || containsObservableEffect(node)) {
            invalidateMemory(values);
          }
          // A case may also be entered from its predecessor. Keep only
          // incoming facts valid along both edges, including through
          // empty labels. A terminating case starts a fresh chain.
          let entry = values;
          for (const { body } of node.cases) {
            const last = body.statements.at(-1);
            const stops = statementTerminates(last) ||
              last?.kind === AstKind.Break || last?.kind === AstKind.Continue;
            const writes = stops
              ? undefined
              : this.assignedRegisters(arch, body);
            processList(body.statements, entry);
            if (!writes) entry = values;
            else if (writes.size) {
              if (entry === values) entry = new Map(values);
              invalidateWrites(entry, writes);
            }
          }
          values.clear();
          continue;
        }

        if (stmt.kind === AstKind.Try) {
          const node = stmt as TryNode;
          processList(node.tryBlock.statements, values);
          if (node.catchBlock) {
            const catchValues = new Map(values);
            if (containsCall(node.tryBlock)) catchValues.clear();
            else if (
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
        if (breaksPropagation(stmt) || stmt.kind === AstKind.Goto) {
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

  /** `slot = (uint8_t)slot` clears the upper bits of a wider slot. */
  private narrowsItself(stmt: AstNode, value: VarRefExpr): boolean {
    const target = stmt instanceof AssignmentNode ? stmt.target : undefined;
    const bits = value.integer?.bits;
    const width = target instanceof VarRefExpr
      ? target.integer?.bits ?? target.typeInfo?.size
      : undefined;
    return !!bits && !!width && bits < width;
  }

  /** A register is dead here only if every path overwrites its entire
   * view before any read. Unknown transfers terminate the proof. */
  removeOverwrittenRegisterAssignments(
    stmts: AstNode[],
    arch: ArchModel,
    calls?: ReadonlyMap<number, IRInstruction>,
  ): void {
    const visit = (list: AstNode[], dead = new Set<string>()) => {
      const retain = (reads: Iterable<string>) => {
        for (const name of reads) {
          for (const view of arch.registerViews(name)) dead.delete(view);
        }
      };
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt instanceof IfNode && !stmt.swiftPattern) {
          const yes = visit(stmt.thenBlock.statements, new Set(dead));
          if (stmt.elseBlock) visit(stmt.elseBlock.statements, dead);
          for (const name of dead) if (!yes.has(name)) dead.delete(name);
          if (
            containsObservableEffect(stmt.condition, isPureMachineIntrinsic)
          ) {
            dead.clear();
          } else retain(machineReads(stmt.condition, arch));
          continue;
        }
        if (
          !(stmt instanceof AssignmentNode ||
            stmt instanceof VariableDeclNode || stmt instanceof ExprStmtNode)
        ) {
          dead.clear();
          for (const child of childStatementLists(stmt)) visit(child);
          continue;
        }
        const write = variableWrite(stmt);
        const value = stmt instanceof ExprStmtNode ? stmt.expr : write?.value;
        if (containsObservableEffect(stmt, isPureMachineIntrinsic)) {
          const boundary = calls && dead.size && value instanceof CallExpr &&
              !value.args.some((arg) =>
                containsObservableEffect(arg, isPureMachineIntrinsic)
              )
            ? callBoundary(value, calls, arch)
            : undefined;
          if (!boundary) dead.clear();
          else retain(boundary.live);
          continue;
        }
        const reads = variableReadNames(stmt);
        if (
          write?.value &&
          (arch.isRegister(write.name) || arch.isFlagRegister(write.name))
        ) {
          const { name } = write;
          if (
            dead.has(name) &&
            !(arch.isFlagRegister(name) && arch.isRead(name, reads))
          ) {
            if (stmt instanceof AssignmentNode) list.splice(i, 1);
            else if (stmt instanceof VariableDeclNode) {
              stmt.initializer = undefined;
            }
            continue;
          }
          forEachWrittenView(arch, name, (view) => dead.add(view));
        }
        retain(reads);
      }
      return dead;
    };
    visit(stmts);
  }

  /** Replace stack addresses with &local. Keep the enclosing load or
   * store and its access width intact. Report new names during this walk. */
  resolveStackAddresses(
    stmts: AstNode[],
    arch: ArchModel,
    locals: readonly IRVariableFact[],
    frame: ReturnType<typeof entryFrame>,
  ): Set<string> {
    const names = new Set<string>();
    const slots = new Map<number, string | undefined>();
    const widths = new Map<number, number>();
    for (const { storage, name } of locals) {
      if (storage.kind !== "stack") continue;
      const base = storage.baseRole === "frame" ? frame?.fp : frame?.sp ?? 0;
      if (base === undefined) continue;
      const at = base + storage.offset;
      slots.set(at, slots.has(at) ? undefined : name);
      if (storage.width) widths.set(at, storage.width / 8);
    }
    for (const stmt of stmts) {
      rewriteExpressions(stmt, (node, parent) => {
        if (
          !(node instanceof BinaryExpr) ||
          parent instanceof AssignmentNode &&
            parent.target instanceof VarRefExpr &&
            arch.isStackBase(parent.target.name)
        ) return node;
        const address = constantByteAddress(node);
        if (!address || !Number.isSafeInteger(address.offset)) return node;
        const { base, offset } = address;
        let location: number;
        if (arch.isFramePointer(base.name) && frame?.fp !== undefined) {
          location = frame.fp + offset;
        } else if (arch.isStackPointer(base.name)) {
          if (node.left instanceof BinaryExpr) {
            if (
              !frame || offset < frame.sp || offset >= 0 ||
              !(node.right instanceof ConstExpr) ||
              typeof node.right.value !== "number"
            ) return node;
            const inner = constantByteAddress(node.left);
            if (
              !inner || inner.offset !== frame.sp && inner.offset !== frame.fp
            ) return node;
            location = offset;
          } else if (offset >= 0) location = (frame?.sp ?? 0) + offset;
          else return node;
        } else return node;
        let name = slots.get(location);
        let delta = 0;
        // A narrow read inside a declared slot must retain its byte offset.
        if (
          !name && !slots.has(location) && parent instanceof MemExpr &&
          parent.typeInfo?.size
        ) {
          for (const [start, width] of widths) {
            if (
              location > start &&
              location + parent.typeInfo.size / 8 <= start + width
            ) {
              if (delta) return node;
              delta = location - start;
              name = slots.get(start);
            }
          }
        }
        if (!name) return node;
        names.add(name);
        const range = node.addrRange;
        const ref = new UnaryExpr(
          range,
          UnaryOperator.AddressOf,
          new VarRefExpr(range, name),
        );
        if (!delta || !(parent instanceof MemExpr) || !parent.typeInfo) {
          return ref;
        }
        return interiorAddress(
          ref,
          delta,
          parent.typeInfo,
          arch.stackSlotSize() * 8,
        );
      });
    }
    return names;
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
    calls?: ReadonlyMap<number, IRInstruction>,
  ): void {
    // Before structuring, a jump can bypass a copy and re-enter the
    // statement list without a label. Resolve gaps left by removed setup.
    const targets = collectBranchTargets(stmts);
    const entries = new Set<AstNode>();
    if (targets.size) {
      const paths = statementPaths(stmts);
      for (const target of targets) {
        const entry = paths.resolveTarget(target);
        if (entry) entries.add(entry);
      }
    }
    // Only track copies of immutable parameters, keyed by register view.
    // Stack arguments are writable slots. A copy made before an update
    // must keep its old value, even across a loop edge or an indirect write.
    const { assigned, addressTaken } = localFacts(stmts);
    const values = new Map<string, { name: string; bits?: number }>();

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

    const kill = (aliases: ReadonlySet<string>) => {
      for (const alias of aliases) {
        values.delete(alias);
        paramLive.delete(alias);
      }
    };

    const substitute = (node: AstNode) =>
      rewriteExpressions(node, (ref) => {
        if (!(ref instanceof VarRefExpr)) return ref;
        const replacement = values.get(ref.name);
        if (!replacement) return ref;
        const value = new VarRefExpr(
          ref.addrRange,
          replacement.name,
          ref.typeInfo,
        );
        // The copy kept only the bits that both views share.
        const bits = Math.min(
          replacement.bits ?? Infinity,
          ref.integer?.bits ?? Infinity,
        );
        value.integer = Number.isFinite(bits)
          ? integerSemantics(bits)
          : ref.integer;
        return value;
      });

    // A parameter may be saved in any register, including a volatile
    // scratch register outside the argument bank. Even a memory-pure
    // call can change these registers.
    const invalidateCalls = (node: AstNode) => {
      if (!values.size && !paramLive.size) return;
      walkAst(node, (call) => {
        if (
          !(call instanceof CallExpr) || call.callKind === "pure-intrinsic" ||
          call.callKind === "unknown-value"
        ) return;
        if (
          call.callKind === "opaque-effect" || call.machineClobbers === "all"
        ) {
          values.clear();
          paramLive.clear();
          return;
        }
        if (call.machineClobbers || call.callKind === "system-effect") {
          for (const reg of call.machineClobbers ?? []) {
            kill(arch.overlappingRegisters(reg));
          }
          return;
        }
        const inst = calls?.get(call.addrRange[0]);
        const preserved = (reg: string) =>
          !arch.sameRegister(reg, call.returnStorage) &&
          (inst
            ? arch.isPreservedByCall(inst, reg)
            : arch.isPreservedAcrossCalls(reg));
        for (const reg of values.keys()) {
          if (!preserved(reg)) values.delete(reg);
        }
        for (const reg of paramLive) if (!preserved(reg)) paramLive.delete(reg);
      });
    };

    const walkBranches = (blocks: BlockNode[]) => {
      // A copy learned on one arm cannot reach its sibling or the join.
      const writes = blocks.map((block) => this.assignedRegisters(arch, block));
      for (const names of writes) kill(names);
      for (const [i, block] of blocks.entries()) {
        walk(block.statements);
        kill(writes[i]);
      }
    };

    const walkPart = (part?: AstNode) => {
      if (part) walk(part instanceof BlockNode ? part.statements : [part]);
    };

    const walk = (list: AstNode[]) => {
      for (const stmt of list) {
        if (entries.has(stmt) || targets.has(stmt.addrRange[0])) {
          values.clear();
          paramLive.clear();
        }
        if (stmt.kind === AstKind.Goto || stmt.kind === AstKind.Label) {
          values.clear();
          paramLive.clear();
          continue;
        }
        if (stmt.kind === AstKind.Assignment) {
          const assignment = stmt as AssignmentNode;
          assignment.value = substitute(assignment.value);
          const target = assignment.target;
          if (assignment.indirectStore) {
            invalidateCalls(stmt);
            continue;
          }
          if (target instanceof VarRefExpr && arch.isRegister(target.name)) {
            // A pure parameter reference (directly, or an argument register
            // that resolves to one) is stable; anything else clobbers.
            let paramName: string | undefined;
            const bits = (assignment.value as ExprNode).integer?.bits;
            if (assignment.value instanceof VarRefExpr) {
              const v = assignment.value.name;
              paramName = parameters.some((p) => p.name === v)
                ? v
                : paramNameFor(v);
            }
            kill(arch.overlappingRegisters(target.name));
            if (
              paramName && !assigned.has(paramName) &&
              !addressTaken.has(paramName)
            ) {
              for (const alias of arch.aliasesOf(target.name)) {
                if (canForwardWrite(arch, target.name, alias)) {
                  values.set(alias, { name: paramName, bits });
                }
              }
            }
          } else {
            assignment.target = substitute(assignment.target);
          }
          invalidateCalls(stmt);
          continue;
        }

        if (stmt instanceof IfNode) {
          stmt.condition = substitute(stmt.condition);
          invalidateCalls(stmt.condition);
          walkBranches(
            stmt.elseBlock
              ? [stmt.thenBlock, stmt.elseBlock]
              : [stmt.thenBlock],
          );
          invalidateCalls(stmt);
          continue;
        }
        if (stmt instanceof LoopNode) {
          walkPart(stmt.init);
          // Repeated tests can see writes from a previous iteration.
          const written = this.assignedRegisters(arch, stmt.body, stmt.iter);
          kill(written);
          invalidateCalls(stmt.body);
          if (stmt.iter) invalidateCalls(stmt.iter);
          if (stmt.condition) invalidateCalls(stmt.condition);
          if (stmt.condition) stmt.condition = substitute(stmt.condition);
          walk(stmt.body.statements);
          walkPart(stmt.iter);
          // Zero trips or an early exit can bypass those same writes.
          kill(written);
          invalidateCalls(stmt);
          continue;
        }
        if (stmt instanceof SwitchNode) {
          stmt.expr = substitute(stmt.expr);
          invalidateCalls(stmt.expr);
          walkBranches(stmt.cases.map((c) => c.body));
          invalidateCalls(stmt);
          continue;
        }
        if (stmt instanceof TryNode) {
          kill(this.assignedRegisters(arch, stmt));
          walkPart(stmt.tryBlock);
          walkPart(stmt.catchBlock);
          walkPart(stmt.finallyBlock);
          values.clear();
          invalidateCalls(stmt);
          continue;
        }
        substitute(stmt);
        invalidateCalls(stmt);
      }
    };

    walk(stmts);
  }

  private assignedRegisters(
    arch: ArchModel,
    node: AstNode,
    iter?: AstNode,
  ): Set<string> {
    const assigned = new Set<string>();
    walkAst(iter ? [node, iter] : node, (child) => {
      const name = variableWrite(child)?.name;
      if (name && arch.isRegister(name)) {
        for (const alias of arch.overlappingRegisters(name)) {
          assigned.add(alias);
        }
      }
    });
    return assigned;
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
        if (expression.hardwareRegister || expression.symbol) return expression;
        const width = expression.integer?.bits ?? expression.typeInfo?.size;
        if (
          expression.expr instanceof UnaryExpr &&
          expression.expr.op === UnaryOperator.AddressOf &&
          // An absolute access can read only part of the named object.
          expression.expr.address?.absolute === undefined
        ) {
          const object = expression.expr.operand;
          if (
            !width || !object.typeInfo?.size || width === object.typeInfo.size
          ) return object;
          return expression;
        }
        if (expression.expr instanceof BinaryExpr) {
          const binary = expression.expr;
          if (binary.op !== BinaryOperator.Add) return expression;
          const leftPointer = binary.left.typeInfo?.isPointer;
          const rightPointer = binary.right.typeInfo?.isPointer;
          const operands = leftPointer && !rightPointer
            ? [binary.left, binary.right]
            : rightPointer && !leftPointer
            ? [binary.right, binary.left]
            : undefined;
          if (operands) {
            const pointee = operands[0].typeInfo?.underlyingType;
            if (width && pointee?.size && width !== pointee.size) {
              return expression;
            }
            const index = this.elementIndex(
              operands[0].typeInfo,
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
   * an unknown element size also leaves the address in bytes.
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

  removeUnreadRegisterAssignments(stmts: AstNode[], arch: ArchModel): void {
    // A terminal control trap consumes only its explicit code. It stays
    // observable, but does not make every preceding register value live.
    if (
      someAst(
        stmts,
        (node) =>
          isStateBarrier(node) && !(node instanceof CallExpr &&
            node.callKind === "system-effect" &&
            node.func === "__reflow_control_trap" &&
            node.doesNotReturn && node.machineClobbers?.length === 0),
      )
    ) return;
    // A sibling branch or a shared tail can consume the write. Subtract
    // this statement's own inputs before testing all overlapping views.
    const { counts, adjust } = countMachineReads(stmts, arch);
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (
          !(stmt instanceof AssignmentNode) ||
          !(stmt.target instanceof VarRefExpr) ||
          !arch.isRegister(stmt.target.name) || containsObservableEffect(stmt)
        ) continue;
        const inputs = machineReads(stmt, arch);
        adjust(inputs, -1);
        if (arch.isRead(stmt.target.name, counts)) adjust(inputs, 1);
        else list.splice(i, 1);
      }
    }, "post");
  }

  /** Fold a register value only when the next write closes its live range.
   * Keep declarations at their original scope and never cross a label. */
  foldClosedRegisterUses(stmts: AstNode[], arch?: ArchModel): void {
    forEachStatementList(stmts, (list) => {
      const uses = new Map<string, AssignmentNode[]>();
      const invalidateAliases = (name: string) => {
        if (!arch || !uses.size || !arch.isRegister(name)) return;
        for (const other of arch.overlappingRegisters(name)) {
          if (other !== name) uses.delete(other);
        }
      };
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        const write = variableWrite(stmt);
        const readers = write && uses.get(write.name);
        if (
          arch && write?.value instanceof ExprNode && readers?.length === 1 &&
          readers[0] === list[i + 1] && arch.isRegister(write.name)
        ) {
          const { name, value } = write;
          const use = readers[0];
          const target = variableWrite(use)?.name;
          // Keep the address width and the conditional's integer result.
          const address = value instanceof UnaryExpr && value.op === "&" &&
            value.operand instanceof VarRefExpr &&
            value.address?.absolute !== undefined &&
            value.address.bits === arch.registerBitWidth(name) && target &&
            arch.isRegister(target) &&
            arch.registerBitWidth(target) === value.address.bits &&
            (use.value instanceof VarRefExpr ||
              use.value instanceof ConditionalExpr &&
                [use.value.whenTrue, use.value.whenFalse].some((v) =>
                  v instanceof VarRefExpr && v.name === name
                ));
          const reads = (v: AstNode) =>
            v instanceof VarRefExpr && v.name === name;
          const bitOp = (v: AstNode): v is BinaryExpr =>
            v instanceof BinaryExpr && ["|", "&", "^"].includes(v.op);
          const input = use.value;
          const bits = arch.registerBitWidth(name);
          // A low-bit test discards the same high bits as the intermediate
          // register write. Other consumers require matching widths.
          const masked = input instanceof ConditionalExpr &&
            someAst(
              input.condition,
              (v) =>
                v instanceof BinaryExpr && v.op === "&" && reads(v.left) &&
                v.right instanceof ConstExpr && v.right.value === 1,
            );
          const accumulator = target === name && bits >= 32 && bitOp(value) &&
            [value.left, value.right].every((v) =>
              v instanceof VarRefExpr && arch.isRegister(v.name) &&
              (masked || arch.registerBitWidth(v.name) === bits)
            );
          const direct = bitOp(input) &&
            (reads(input.left) || reads(input.right));
          const bitwise = (accumulator && (direct || masked) ||
            direct && integerPredicate(value)) &&
            !containsObservableEffect(value, () => false, true);
          if (
            (address || bitwise) && target &&
            variableReads(use.value, name).length === 1 &&
            !(stmt instanceof VariableDeclNode && stmt.immutable)
          ) {
            replaceVariableReads(use, name, () => value);
            if (stmt instanceof VariableDeclNode) {
              stmt.initializer = undefined;
            } else {
              list.splice(i, 1);
              // Reindex the rewritten assignment, including its new reads.
              i++;
            }
            uses.clear();
            continue;
          }
        }
        if (write && write.value instanceof ConstExpr) {
          const { name, value } = write;
          const decl = stmt instanceof VariableDeclNode;
          if (
            readers?.length &&
            (decl
              ? readers.length === 1 && readers[0] === list[i + 1] &&
                variableWrite(readers[0])?.name === name
              : arch?.isRegister(name) && typeof value.value !== "string")
          ) {
            for (const use of readers) {
              replaceVariableReads(use, name, () => value);
            }
            if (decl) {
              uses.clear();
              stmt.initializer = readers[0].value;
              list.splice(i + 1, 1);
            } else list.splice(i, 1);
            readers.length = 0;
            continue;
          }
        }
        if (
          !(stmt instanceof AssignmentNode) || stmt.indirectStore ||
          someAst(stmt, (node) =>
            node instanceof CallExpr ||
            node instanceof MemExpr && !!node.hardwareRegister)
        ) {
          uses.clear();
          continue;
        }
        if (write) {
          invalidateAliases(write.name);
          uses.set(write.name, []);
        }
        if (!uses.size) continue;
        for (const read of variableReadNames(stmt)) {
          invalidateAliases(read);
          uses.get(read)?.push(stmt);
        }
        walkAst(stmt, (node) => {
          if (
            node instanceof UnaryExpr && node.op === UnaryOperator.AddressOf &&
            node.operand instanceof VarRefExpr
          ) uses.delete(node.operand.name);
        });
      }
    });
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
      { name: string; storage?: VariableReference; type?: TypeInfo }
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
    // A returning arm cannot supply register state at the join. Keep
    // both analyses below on the same set of reaching paths, and retain
    // conservative merging for unstructured jumps.
    const structured = !someAst(
      stmts,
      (n) => n.kind === AstKind.Goto || n.kind === AstKind.Label,
    );
    const exits = (block?: BlockNode) =>
      structured &&
      isFunctionExit(block?.statements.at(-1)) &&
      !someAst(block, (n) =>
        n.kind === AstKind.Break || n.kind === AstKind.Continue);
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
          if (exits(node.thenBlock) || exits(node.elseBlock)) {
            const reaching = exits(node.thenBlock) ? elseDefined : thenDefined;
            for (const name of reaching) defined.add(name);
            continue;
          }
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
      const written = this.assignedRegisters(arch, node.body, node.iter);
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
          new VarRefExpr([0, 0], storage, parameter.type),
          new VarRefExpr([0, 0], parameter.name, parameter.type),
        ),
      );
    }
    const overwritten = new Set<string>();
    const markOverwritten = (name: string) => {
      for (const alias of arch.aliasesOf(name)) overwritten.add(alias);
    };
    const wasOverwritten = (name: string) =>
      Array.from(arch.aliasesOf(name)).some((alias) => overwritten.has(alias));

    const visit = (node: AstNode | undefined) => {
      if (!node) return;
      if (node instanceof VarRefExpr) {
        if (!wasOverwritten(node.name)) {
          const stored = parameters.find((parameter) =>
            typeof parameter.storage === "string" &&
            arch.sameRegister(parameter.storage, node.name)
          );
          const selfReg = arch.selfRegisterName?.();
          if (!stored && selfReg && arch.sameRegister(node.name, selfReg)) {
            node.name = "self";
            return;
          }
          const parameter = stored ??
            functionParameterForRegister(parameters, node.name, arch);
          if (parameter?.name) {
            node.name = parameter.name;
            // The parameter's declared type outranks the register width.
            if (parameter.type) node.typeInfo = parameter.type;
          }
        }
        return;
      }
      if (node instanceof AssignmentNode) {
        // The right side is evaluated before the destination is overwritten.
        visit(node.value);
        if (node.target instanceof VarRefExpr) {
          if (arch.isRegister(node.target.name)) {
            markOverwritten(node.target.name);
          }
        } else {
          visit(node.target);
        }
        return;
      }
      if (node instanceof IfNode) {
        // The arms are alternatives: a write in one arm does not precede
        // the other arm's reads, only what follows the whole statement.
        visit(node.condition);
        const before = new Set(overwritten);
        visit(node.thenBlock);
        const afterThen = new Set(overwritten);
        overwritten.clear();
        for (const name of before) overwritten.add(name);
        visit(node.elseBlock);
        if (exits(node.elseBlock)) overwritten.clear();
        if (!exits(node.thenBlock)) {
          for (const name of afterThen) overwritten.add(name);
        }
        return;
      }
      if (node instanceof LoopNode && node.loopType === LoopType.DoWhile) {
        // A rotated loop tests the result produced by its body, not ABI inputs.
        visit(node.body);
        visit(node.condition);
        return;
      }
      if (node instanceof VariableDeclNode) {
        // A declaration with a register-named variable overwrites that
        // register: later reads are NOT the ABI input anymore.
        visit(node.initializer);
        if (typeof node.name === "string" && arch.isRegister(node.name)) {
          markOverwritten(node.name);
        }
        return;
      }
      if (node instanceof CallExpr) {
        const target = new VarRefExpr(node.addrRange, node.func);
        if (arch.isRegister(target.name)) {
          visit(target);
          if (target.name !== node.func) node.func = target.name;
        }
        for (const child of astChildren(node)) visit(child);
        // Pure machine predicates and missing inputs have no ABI result
        // register. In particular, testing overflow must not kill x0.
        if (
          node.callKind === "pure-intrinsic" ||
          node.callKind === "unknown-value"
        ) return;
        if (node.callKind === "opaque-effect") {
          for (const register of arch.getRegisterSizes().keys()) {
            markOverwritten(register);
          }
          return;
        }
        if (node.callKind === "system-effect") {
          const clobbers = node.machineClobbers;
          for (
            const register of clobbers === "all"
              ? arch.getRegisterSizes().keys()
              : clobbers ?? []
          ) {
            markOverwritten(register);
          }
          return;
        }
        for (
          const reg of node.returnStorage
            ? arch.aliasesOf(node.returnStorage)
            : arch.returnRegisterAliases()
        ) markOverwritten(reg);
        const resultStorage = node.returnStorage ??
          arch.returnStorageForType(node.typeInfo);
        if (resultStorage) markOverwritten(resultStorage);
        return;
      }
      for (const child of astChildren(node)) visit(child);
    };
    for (const stmt of stmts) visit(stmt);
  }

  /**
   * Ensure all referenced locals have a VariableDeclNode
   */
  ensureLocalDeclarations(
    stmts: AstNode[],
    localVarMap: { values(): Iterable<string> },
    typeOf?: (name: string) => TypeInfo | undefined,
    excludedNames: ReadonlySet<string> = new Set(),
    refs: ReadonlySet<string> = variableNames(stmts),
  ): void {
    const existingDecls = new Set<string>();
    for (const s of stmts) {
      if (s.kind === AstKind.VariableDecl) {
        existingDecls.add((s as VariableDeclNode).name);
      }
    }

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
        const vd = new VariableDeclNode([0, 0], name, t, undefined);
        // r2 also reports auto-named stack/clobber slots as register-width
        // integers. Those are ABI display guesses, even though they came from
        // afvj; named/debug locals remain authoritative.
        const autoWidthFact = !!fact && isAutoNamedSlot(name) &&
          /^u?int(?:8|16|32|64|128)_t$/.test(fact.name);
        if (!fact || autoWidthFact) vd.weakType = true;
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
            target.typeInfo ?? TypeInfo.integer(bits),
          );
        }
      }
    });

    const declarations: VariableDeclNode[] = [];
    for (const [name, type] of assigned) {
      if (existing.has(name) || parameterNames.has(name)) continue;
      const vd = new VariableDeclNode([0, 0], name, type, undefined);
      // Register-width types are a display default, not a recovered fact:
      // mark them so later type inference may refine them (e.g. a comparison
      // result to Bool) instead of treating the width as authoritative.
      vd.weakType = true;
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
      refs ??= variableNames(stmts);
      if (!refs.has(decl.name)) {
        stmts.splice(i, 1);
      }
    }
  }

  /** Finish naming before introducing locals. A register may be an input,
   * a result or caller-owned state, depending on where it is read. */
  finishDeclarations(
    fn: FunctionNode,
    arch: ArchModel,
    options: {
      observableRegisters: boolean;
      prune: boolean;
      stackArrays: boolean;
    },
  ): void {
    const stmts = fn.body.statements;
    const params = fn.signature.parameters;
    this.renameInputRegisters(stmts, params, arch);
    this.canonicalizeRegisterWidths(stmts, arch);
    if (options.prune) {
      this.removeUnreadRegisterAssignments(stmts, arch);
      this.pruneUnusedDeclarations(stmts);
    }
    if (options.stackArrays) recoverStackArrays(stmts);
    const declared = new Set(params.map((param) => param.name));
    if (options.observableRegisters) {
      for (const name of arch.getRegisterSizes().keys()) declared.add(name);
    }
    this.ensureRegisterDeclarations(stmts, declared, arch);
    this.mergeDeclarationsWithFirstAssignment(stmts);
    this.foldClosedRegisterUses(
      stmts,
      options.observableRegisters || fn.hasCustomFrame ? undefined : arch,
    );
    if (!fn.hasCustomFrame) this.foldGuardedResult(stmts, arch);
  }

  /**
   * Merge `type v;` declarations with the first assignment to `v` in the
   * same block, yielding `type v = expr;`. The declaration moves down to
   * the assignment site, which is only safe when no statement in between
   * references the variable — references are lexical, so an empty gap
   * guarantees identical semantics. Applied recursively to nested blocks.
   */
  mergeDeclarationsWithFirstAssignment(stmts: AstNode[]): void {
    forEachStatementList(stmts, (list) => this.mergeDeclsInBlock(list), "post");
  }

  private mergeDeclsInBlock(stmts: AstNode[]): void {
    // Keep a declaration eligible only until its first reference. Inspect
    // the RHS before the write to preserve reads of incoming registers.
    const pending = new Map<string, number>();
    const removed = new Set<number>();
    const markUse = (node: AstNode) => {
      if (node instanceof VarRefExpr) pending.delete(node.name);
    };
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s instanceof VariableDeclNode && s.initializer === undefined) {
        pending.set(s.name, i);
        continue;
      }
      const write = s instanceof AssignmentNode ? variableWrite(s) : undefined;
      if (
        write?.value instanceof VarRefExpr && write.name === write.value.name &&
        !this.narrowsItself(s, write.value)
      ) {
        removed.add(i);
        continue;
      }
      if (!pending.size) continue;
      walkAst(write?.value ?? s, markUse);
      if (!write) continue;
      const index = pending.get(write.name);
      if (index === undefined) continue;
      const decl = stmts[index] as VariableDeclNode;
      decl.initializer = write.value;
      decl.addrRange = s.addrRange;
      stmts[i] = decl;
      removed.add(index);
      pending.delete(decl.name);
    }
    if (!removed.size) return;
    let write = 0;
    for (let i = 0; i < stmts.length; i++) {
      if (!removed.has(i)) stmts[write++] = stmts[i];
    }
    stmts.length = write;
  }

  /**
   * Drop a trailing `return` rendered unreachable because the statement before
   * it already returns on every path (e.g. an if/else where both arms return).
   * Ghidra omits these; reflow's structuring can leave one behind. Guarded by
   * statementTerminates and by never following a label, so a jump target is
   * never removed.
   */
  removeUnreachableTrailingReturns(stmts: AstNode[]): void {
    forEachStatementList(stmts, (list) => {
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
    });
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
        : this.unknownReturn(endAddr),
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

  // Keep the early exit of a tail call even when the caller ignores the
  // result. A C void function cannot return the call as a value.
  splitVoidTailCalls(stmts: AstNode[]): void {
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const ret = list[i];
        if (
          !(ret instanceof ReturnNode) || !(ret.expr instanceof CallExpr) ||
          ret.synthetic || ret.flowUnreachable || ret.flowNull ||
          ret.expr.callKind === "unknown-value"
        ) continue;
        list.splice(i, 0, new ExprStmtNode(ret.addrRange, ret.expr));
        ret.expr = undefined;
      }
    });
  }

  // Falling off the outer C block is equivalent to a bare void return.
  // A label still needs a statement, even if its jump was simplified away.
  omitFinalVoidReturn(stmts: AstNode[]): void {
    const bare = (node: AstNode) =>
      node instanceof ReturnNode && !node.expr && !node.flowUnreachable &&
      !node.flowNull;
    const last = stmts.at(-1);
    if (!last) return;
    if (
      bare(last) && stmts.at(-2)?.kind !== AstKind.Label &&
      !someAst(
        stmts,
        (n) => n instanceof GotoNode && n.target === last.addrRange[0],
      )
    ) {
      stmts.pop();
    }
    if (
      !(stmts.at(-1) instanceof IfNode) ||
      someAst(stmts, (n) => n instanceof GotoNode || n.kind === AstKind.Label)
    ) return;
    const exits = (b: BlockNode) =>
      b.statements.length === 1 && bare(b.statements[0]);
    // Follow only arms that fall off the end of the function. Inside
    // such an arm, a guard skipping the remaining straight-line work
    // can guard that work directly. A loop or switch has its own exit.
    const simplify = (list: AstNode[]) => {
      const guard = list.at(-1);
      if (
        !(guard instanceof IfNode) || !(guard.condition instanceof ExprNode)
      ) return;
      if (guard.elseBlock) {
        const yes = exits(guard.thenBlock), no = exits(guard.elseBlock);
        if (yes !== no) {
          if (yes) {
            guard.condition = negateExpression(guard.condition);
            guard.thenBlock = guard.elseBlock;
          }
          guard.elseBlock = undefined;
        }
      }
      for (const arm of [guard.thenBlock, guard.elseBlock]) {
        if (!arm) continue;
        const body = arm.statements;
        // Only the last statement of an arm that itself ends the function
        // can fall through. Never descend into a loop or switch here.
        if (body.length > 1 && bare(body[body.length - 1])) body.pop();
        let i = body.length - 1;
        while (
          i >= 0 &&
          (body[i] instanceof AssignmentNode || body[i] instanceof ExprStmtNode)
        ) i--;
        const skip = body[i];
        if (
          i < body.length - 1 && skip instanceof IfNode && !skip.elseBlock &&
          skip.condition instanceof ExprNode && exits(skip.thenBlock)
        ) {
          const work = body.splice(i + 1);
          skip.condition = negateExpression(skip.condition);
          skip.thenBlock = new BlockNode([
            work[0].addrRange[0],
            work.at(-1)!.addrRange[1],
          ], work);
        }
        simplify(body);
      }
    };
    simplify(stmts);
    // Return before a guarded terminal loop or critical section. A loop
    // keeps its scope and its own break/continue targets. For straight
    // line code avoid exposing any bindings from the conditional arm.
    const tail = stmts.at(-1);
    if (
      !(tail instanceof IfNode) || tail.elseBlock ||
      !(tail.condition instanceof ExprNode)
    ) return;
    const work = tail.thenBlock.statements;
    if (!(work.length === 1 && work[0] instanceof LoopNode)) {
      let system = false, called = false, enclosedCall = false;
      for (const stmt of work) {
        if (!(stmt instanceof AssignmentNode || stmt instanceof ExprStmtNode)) {
          return;
        }
        if (
          someAst(
            stmt,
            (n) => n instanceof CallExpr && n.callKind === "system-effect",
          )
        ) {
          if (called) enclosedCall = true;
          system = true;
        } else if (system && containsCall(stmt)) {
          called = true;
        }
      }
      if (!enclosedCall) return;
    }
    tail.condition = negateExpression(tail.condition);
    const range = tail.condition.addrRange;
    tail.thenBlock = new BlockNode(range, [new ReturnNode(range)]);
    for (const stmt of work) stmts.push(stmt);
  }

  private syntheticVoidReturn(endAddr: number): ReturnNode {
    const node = new ReturnNode([endAddr, endAddr]);
    node.annotation = "synthetic low-confidence void return";
    node.synthetic = true;
    node.confidence = "low";
    node.provenance = ["synthetic-void-return"];
    return node;
  }

  private unknownReturn(endAddr: number): ReturnNode {
    const node = new ReturnNode([endAddr, endAddr]);
    node.markUnknownValue();
    return node;
  }
}
