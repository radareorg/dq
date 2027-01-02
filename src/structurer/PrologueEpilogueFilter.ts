// src/analysis/structurer/PrologueEpilogueFilter.ts
// Extracted from Structurer.ts - handles removal of prologue/epilogue code

import {
  AddrRange,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  LoopType,
  MemExpr,
  ReturnNode,
  SwitchNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { truncateInteger } from "../ast/Integer.ts";
import {
  astChildren,
  childStatementLists,
  collectBranchTargets,
  containsCall,
  containsObservableEffect,
  containsStateBarrier,
  exceedsInlineBudget,
  forEachStatementList,
  localFacts,
  machineReads,
  replaceVariableReads,
  rewriteExpressions,
  someAst,
  storeAddressExpression,
  variableNames,
  variableReadNames,
  variableReads,
  variableWrite,
  walkAst,
} from "../ast/AstTraversal.ts";
import { type IRInstruction, TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";
import {
  type Boundary,
  callBoundary,
  countMachineReads,
  forEachWrittenView,
  statementPaths,
} from "./RegisterLiveness.ts";
import { ArchModel, MIN_MAPPED_ADDR } from "../arch/ArchUtils.ts";
import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";

/**
 * Filters out prologue and epilogue instructions from the AST.
 */
export class PrologueEpilogueFilter {
  /** Set by filter(): the current function returns void. */
  private returnsVoid = false;
  constructor(
    private arch: ArchModel = ArchModel.fromRegisterProfile(),
    private preserveMachineState = false,
    private profileCounter?: (addr: number) => boolean,
  ) {}

  /**
   * Filter statements to remove prologue/epilogue code (stack/frame manipulations)
   */
  filter(
    stmts: AstNode[],
    returnsVoid = false,
    retainedStackEffects?: ReadonlySet<number>,
  ): AstNode[] {
    const filtered: AstNode[] = [];
    this.returnsVoid = returnsVoid;
    if (this.preserveMachineState) return stmts.slice();
    // Prologue stores/register setup can be inputs to an unmodeled effect.
    if (containsStateBarrier(stmts)) return stmts.slice();

    // Inline kernel calls can read structures built in the caller's stack frame.
    const hasSyscall = someAst(
      stmts,
      (node) => node instanceof CallExpr && node.callKind === "syscall",
    );
    if (!hasSyscall) {
      forEachStatementList(stmts, (list) => {
        if (list !== stmts) this.removeBranchFrame(list);
      });
    }
    // The ABI's frame register can be an ordinary callee-saved pointer.
    // Only classify it as a stack base after seeing a setup from SP.
    let frame: string | undefined;
    let entry = true;
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (
        s instanceof GotoNode || s instanceof LabelNode ||
        s instanceof ReturnNode || childStatementLists(s).length
      ) entry = false;
      if (
        frame && childStatementLists(s).length &&
        someAst(
          s,
          (n) =>
            n instanceof AssignmentNode && n.target instanceof VarRefExpr &&
            this.arch.isFramePointer(n.target.name),
        )
      ) frame = undefined;

      if (s.kind === AstKind.Assignment) {
        const a = s as AssignmentNode;

        // A live stack store and its pointer updates must stay together.
        const retained = retainedStackEffects?.has(a.addrRange[0]);

        // Remove stack/frame pointer manipulations
        if (a.target instanceof VarRefExpr) {
          const name = (a.target as VarRefExpr).name;
          if (this.arch.isFramePointer(name)) {
            const base = constantByteAddress(a.value)?.base.name;
            frame = entry && this.arch.isStackPointer(base) ? name : undefined;
          }
          if (
            this.arch.isPrologueOrSpecialRegister(name) &&
            !(retained && this.arch.isStackPointer(name)) &&
            !(hasSyscall && this.arch.isStackBase(name)) &&
            !(this.arch.usesStackArguments() &&
              this.arch.isReturnRegister(name)) &&
            !containsObservableEffect(a.value) &&
            (this.unobservedFrameSetup(stmts, i, name, a.value) ||
              !this.isReadBeforeOverwrite(stmts, i + 1, name))
          ) {
            continue;
          }
        }

        // Saving LR on the stack is different from writing through LR.
        const storeAddress = storeAddressExpression(a.target as ExprNode);
        if (storeAddress) {
          if (retained || containsObservableEffect(a.value)) {
            filtered.push(s);
            continue;
          }
          if (!hasSyscall && this.isAlignedPush(stmts[i - 1], a)) continue;
          const base = constantByteAddress(storeAddress)?.base.name;
          if (
            !hasSyscall && base && (
              this.arch.isStackPointer(base) ||
              frame && this.arch.sameRegister(base, frame)
            )
          ) {
            continue;
          }
        }
      }
      filtered.push(s);
    }

    return filtered;
  }

  /** A push can align its destination after decrementing SP. Require both
   * effects in one instruction, with a mask matching the stored width. */
  private isAlignedPush(
    previous: AstNode | undefined,
    store: AssignmentNode,
  ): boolean {
    if (
      !(store.target instanceof MemExpr) || store.target.hardwareRegister ||
      !(store.value instanceof VarRefExpr) ||
      !this.arch.isRegister(store.value.name) ||
      !(previous instanceof AssignmentNode) ||
      previous.addrRange[0] !== store.addrRange[0] ||
      !(previous.target instanceof VarRefExpr) ||
      !(previous.value instanceof BinaryExpr)
    ) return false;
    const address = store.target.expr, sp = previous.target.name;
    if (
      !this.arch.isStackPointer(sp) || !(address instanceof BinaryExpr) ||
      address.op !== BinaryOperator.And ||
      !(address.left instanceof VarRefExpr) ||
      address.left.name !== sp || !(address.right instanceof ConstExpr) ||
      typeof address.right.value === "string"
    ) return false;
    const mask = exactInteger(address.right.value);
    const bytes = (store.target.typeInfo?.size ?? 0) / 8;
    const adjustment = constantByteAddress(previous.value);
    return mask !== undefined && Number.isInteger(Math.log2(bytes)) &&
      adjustment?.base.name === sp && adjustment.offset === -bytes &&
      BigInt.asIntN(this.arch.registerBitWidth(sp), mask) === -BigInt(bytes);
  }

  // A nested goto can make general liveness inconclusive. For a paired
  // frame save followed by FP = SP + offset, the incoming FP save is
  // the only allowed read. Keep the setup on any edge back to the save.
  private unobservedFrameSetup(
    stmts: AstNode[],
    index: number,
    name: string,
    value: AstNode,
  ): boolean {
    if (!this.arch.isFramePointer(name) || !(value instanceof BinaryExpr)) {
      return false;
    }
    const address = constantByteAddress(value);
    const fp = stmts[index - 2], lr = stmts[index - 1];
    if (
      !address || !this.arch.isStackPointer(address.base.name) ||
      !(fp instanceof AssignmentNode && fp.value instanceof VarRefExpr) ||
      !(lr instanceof AssignmentNode && lr.value instanceof VarRefExpr) ||
      !this.arch.sameRegister(fp.value.name, name) ||
      !this.arch.isLinkRegister(lr.value.name) ||
      fp.addrRange[0] !== lr.addrRange[0] ||
      fp.addrRange[1] !== stmts[index].addrRange[0]
    ) return false;
    const rest = stmts.slice(index + 1);
    const reads = new Set(machineReads(rest, this.arch));
    return ![...this.arch.overlappingRegisters(name)].some((reg) =>
      reads.has(reg)
    ) &&
      !someAst(
        rest,
        (node) => node instanceof GotoNode && node.target <= fp.addrRange[0],
      );
  }

  // Shrink wrapping moves the frame record into just the branch that
  // calls out. Require matching paired saves and restores around a body
  // that cannot observe the frame. Never filter arbitrary nested stores.
  private removeBranchFrame(list: AstNode[]): void {
    if (list.length < 8 || !(list.at(-1) instanceof ReturnNode)) return;
    const [push, saveFp, saveLr, setup] = list;
    const [loadFp, loadLr, pop, ret] = list.slice(-4);
    if (
      !(setup instanceof AssignmentNode) ||
      !(setup.target instanceof VarRefExpr) ||
      !this.arch.isFramePointer(setup.target.name) ||
      !(setup.value instanceof VarRefExpr) ||
      !this.arch.isStackPointer(setup.value.name) ||
      !(saveLr instanceof AssignmentNode) ||
      !(saveLr.value instanceof VarRefExpr) ||
      !this.arch.isLinkRegister(saveLr.value.name)
    ) return;
    const sp = setup.value.name, fp = setup.target.name, lr = saveLr.value.name;
    const adjust = (n: AstNode, offset: number) => {
      if (
        !(n instanceof AssignmentNode) || !(n.target instanceof VarRefExpr) ||
        n.target.name !== sp || !(n.value instanceof BinaryExpr)
      ) return false;
      const addr = constantByteAddress(n.value);
      return addr?.base.name === sp && addr.offset === offset;
    };
    const transfer = (
      n: AstNode,
      pair: AstNode,
      reg: string,
      offset: number,
      save: boolean,
    ) => {
      if (
        !(n instanceof AssignmentNode) || n.addrRange[0] !== pair.addrRange[0]
      ) return false;
      const value = save ? n.value : n.target;
      const slot = save ? n.target : n.value;
      if (
        !(value instanceof VarRefExpr) || value.name !== reg ||
        !(slot instanceof MemExpr) || slot.hardwareRegister ||
        slot.typeInfo?.size !== 64
      ) return false;
      const addr = constantByteAddress(slot.expr);
      return addr?.base.name === sp && addr.offset === offset;
    };
    if (
      !adjust(push, -16) || !adjust(pop, 16) ||
      !transfer(saveFp, push, fp, 0, true) ||
      !transfer(saveLr, push, lr, 8, true) ||
      !transfer(loadFp, pop, fp, 0, false) ||
      !transfer(loadLr, pop, lr, 8, false)
    ) return;
    const body = list.slice(4, -4);
    if (
      someAst([...body, ret], (n) =>
        n instanceof GotoNode ||
        n instanceof LabelNode || n instanceof ReturnNode && n !== ret ||
        n instanceof VarRefExpr &&
          (this.arch.isStackBase(n.name) || this.arch.isLinkRegister(n.name)))
    ) return;
    list.splice(-4, 3);
    list.splice(0, 4);
  }

  /** Late ESIL value substitution can expose frame saves after filter() ran. */
  removeLinkRegisterSaves(stmts: AstNode[]): void {
    if (this.preserveMachineState) return;
    if (
      containsStateBarrier(stmts) ||
      someAst(stmts, (n) => n instanceof CallExpr && n.callKind === "syscall")
    ) return;
    const seeds = new Set<string>();
    forEachStatementList(stmts, (list) => {
      const addresses = new Set<string>();
      const stackAddress = (expr: AstNode): boolean => {
        if (expr instanceof VarRefExpr) {
          return this.arch.isStackBase(expr.name) || addresses.has(expr.name);
        }
        return expr instanceof BinaryExpr && ["+", "-"].includes(expr.op) &&
          stackAddress(expr.left) && expr.right instanceof ConstExpr;
      };
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        const write = variableWrite(n);
        if (write) {
          const stack = write.value && stackAddress(write.value);
          addresses.delete(write.name);
          if (stack) {
            addresses.add(write.name);
            seeds.add(write.name);
          }
        }
        if (
          childStatementLists(n).length || n instanceof GotoNode ||
          n instanceof LabelNode
        ) addresses.clear();
        if (
          !(n instanceof AssignmentNode) || !(n.value instanceof VarRefExpr) ||
          !this.arch.isLinkRegister(n.value.name)
        ) continue;
        const address = storeAddressExpression(n.target as ExprNode);
        if (address && stackAddress(address)) list.splice(i--, 1);
      }
    });
    if (!seeds.size) return;
    const reads = variableReadNames(stmts);
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const write = variableWrite(list[i]);
        if (
          write && seeds.has(write.name) && !reads.has(write.name) &&
          !containsObservableEffect(write.value)
        ) list.splice(i, 1);
      }
    });
  }

  removeUnusedFrame(stmts: AstNode[]): void {
    if (
      this.preserveMachineState || containsStateBarrier(stmts) ||
      someAst(stmts, (n) => n instanceof CallExpr && n.callKind === "syscall")
    ) return;
    // A chain of fixed SP/FP adjustments can keep itself live even when
    // all actual accesses now refer to locals. Drop the whole chain only
    // if no other statement observes either register.
    let reads: string[] | undefined;
    const setup = stmts.filter((stmt) => {
      const write = variableWrite(stmt);
      if (!write?.value || containsObservableEffect(stmt)) return false;
      const addr = constantByteAddress(
        write.value as ExprNode,
        this.arch.stackSlotSize() * 8,
      );
      if (!addr || !this.arch.isStackBase(addr.base.name)) return false;
      if (this.arch.isStackBase(write.name)) return true;
      // Thumb may use a preserved register as a second name for SP.
      // Once all accesses have become locals, this copy can be dead.
      if (
        !(stmt instanceof AssignmentNode) || addr.offset !== 0 ||
        !this.arch.isStackPointer(addr.base.name) ||
        !this.arch.isCalleeSavedRegister(write.name)
      ) return false;
      reads ??= machineReads(stmts, this.arch);
      return !reads.some((name) => this.arch.sameRegister(name, write.name));
    });
    if (
      setup.length &&
      !machineReads(stmts.filter((s) => !setup.includes(s)), this.arch).some(
        (name) => this.arch.isStackBase(name),
      )
    ) {
      for (const stmt of setup) stmts.splice(stmts.indexOf(stmt), 1);
    }
  }

  /**
   * Fix a bare return from the enclosing function's ABI result storage.
   * `returnStorage` is deliberately independent from the architecture's R0
   * bank: a function returning in s0 may still make integer calls returning in
   * x0.
   */
  fixReturnExpression(
    stmts: AstNode[],
    returnType?: { name: string; size?: number; isPointer?: boolean },
    returnStorage?: string,
  ): void {
    const returnsVoid = returnType?.name.trim().toLowerCase() === "void";
    const storage = returnStorage ?? this.arch.returnStorageForType(returnType);
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind === AstKind.Return) {
        const r = s as ReturnNode;
        if (!r.expr) {
          if (returnsVoid) continue;
          // scan backwards
          for (let j = i - 1; j >= 0; j--) {
            const prev = stmts[j];
            if (
              prev instanceof ExprStmtNode && prev.expr instanceof CallExpr &&
              prev.expr.doesNotReturn
            ) break;
            // Before branch structuring, adjacent exits can belong to
            // different arms. Keep the live ABI slot across a transfer.
            if (
              prev instanceof ReturnNode || prev instanceof GotoNode ||
              containsStateBarrier(prev)
            ) {
              const register = storage ?? this.arch.primaryReturnRegisterName();
              if (register) r.expr = new VarRefExpr(r.addrRange, register);
              break;
            }
            if (prev.kind === AstKind.Assignment) {
              const a = prev as AssignmentNode;
              if (a.target instanceof VarRefExpr) {
                const nm = (a.target as VarRefExpr).name;
                const definesReturn = storage
                  ? this.arch.registerWriteDefines(nm, storage)
                  : this.arch.isPrimaryReturnRegister(nm);
                if (definesReturn) {
                  let value = a.value as ExprNode;
                  // A load or call has already run at its definition. Moving
                  // it past a store or evaluating it again can change both
                  // the returned value and observable program state.
                  if (
                    (containsCall(value) ||
                      containsObservableEffect(value, undefined, true)) &&
                    (j !== i - 1 ||
                      this.otherStatementReadsRegister(stmts, j, i, nm))
                  ) {
                    r.expr = new VarRefExpr(r.addrRange, nm, a.target.typeInfo);
                    break;
                  }
                  // `eax = var; eax = eax & 1; ...; return` updates the
                  // result in place. Taking only the update would leave
                  // `return (eax & 1)` reading the temporary, so fold the
                  // adjacent feeder into it first.
                  const folded = j > 0
                    ? this.foldAdjacentFeeder(value, stmts[j - 1], nm)
                    : undefined;
                  if (folded) {
                    value = folded;
                    if (
                      !this.otherStatementReadsRegister(stmts, j - 1, j, nm)
                    ) {
                      stmts.splice(j - 1, 1);
                      j--;
                      i--;
                    }
                  }
                  r.expr = value;
                  // The return now owns the value (the AST node is
                  // SHARED, and later passes mutate it in place); drop
                  // the feeding assignment unless someone else reads it.
                  if (!this.otherStatementReadsRegister(stmts, j, i, nm)) {
                    stmts.splice(j, 1);
                    i--;
                  }
                  break;
                }
              }
            }
          }
          if (!r.expr) r.markUnknownValue();
        }
      }
    }
  }

  /**
   * Substitute the register reads of an in-place update (`eax & 1`) with the
   * value the immediately preceding assignment to that register gave it.
   * Adjacency guarantees nothing rewrote the register in between.
   */
  private foldAdjacentFeeder(
    value: ExprNode,
    feeder: AstNode,
    register: string,
  ): ExprNode | undefined {
    if (feeder.kind !== AstKind.Assignment) return undefined;
    const assignment = feeder as AssignmentNode;
    if (
      !(assignment.target instanceof VarRefExpr) ||
      !this.arch.sameRegister(assignment.target.name, register) ||
      containsObservableEffect(assignment.value)
    ) {
      return undefined;
    }
    const reads = variableReads(value).map((read) => read.name).filter((name) =>
      this.arch.sameRegister(name, register)
    );
    if (!reads.length || exceedsInlineBudget(assignment.value, reads.length)) {
      return undefined;
    }
    let result: AstNode = value;
    for (const name of new Set(reads)) {
      result = replaceVariableReads(result, name, () => assignment.value);
    }
    return result as ExprNode;
  }

  /** Any statement other than the definition and the consumer reads nm? */
  private otherStatementReadsRegister(
    stmts: AstNode[],
    defIdx: number,
    consumerIdx: number,
    nm: string,
  ): boolean {
    const aliases = this.arch.aliasesOf(nm);
    for (let k = 0; k < stmts.length; k++) {
      if (k === defIdx || k === consumerIdx) continue;
      const reads = new Set(machineReads(stmts[k], this.arch));
      if (Array.from(aliases).some((alias) => reads.has(alias))) return true;
    }
    return false;
  }

  foldReturnRegisterUses(
    stmts: AstNode[],
    gotoTargets: number[] = [...collectBranchTargets(stmts)],
  ): void {
    for (const stmt of stmts) {
      // A finally clause may still read the register after a return.
      if (stmt instanceof TryNode) continue;
      for (const child of childStatementLists(stmt)) {
        this.foldReturnRegisterUses(child, gotoTargets);
      }
    }

    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind !== AstKind.Return) continue;

      const r = s as ReturnNode;
      const previous = stmts[i - 1];
      if (
        previous instanceof AssignmentNode &&
        previous.target instanceof VarRefExpr &&
        r.expr instanceof VarRefExpr && previous.target.name === r.expr.name &&
        this.arch.isReturnRegister(r.expr.name) &&
        containsObservableEffect(previous.value) &&
        !this.otherStatementReadsRegister(stmts, i - 1, i, r.expr.name) &&
        !gotoTargets.some((target) =>
          target >= previous.addrRange[0] && target <= r.addrRange[0]
        )
      ) {
        r.expr = previous.value;
        stmts.splice(i - 1, 1);
        i--;
        continue;
      }
      const producer = this.findPriorCall(stmts, i);
      if (!producer) continue;
      // A return that other paths jump into (`call puts; jmp merge` per
      // case) does not belong to the call laid out before it: leave the
      // register, so each path folds its own producer once the tail is
      // inlined there.
      const producerEnd = stmts[producer.index].addrRange[1];
      if (
        gotoTargets.some((t) => t >= producerEnd && t <= r.addrRange[0])
      ) {
        continue;
      }
      if (
        String(producer.call.typeInfo?.name || "").toLowerCase() === "void"
      ) {
        continue;
      }
      const aliases = this.callResultAliases(producer.call);
      const uses = this.countAliasReads(r.expr, aliases);
      // Even a single use cannot move a call across another statement.
      // A store may change a load in its arguments or observe its effects.
      if (uses > 1 || uses === 1 && producer.index !== i - 1) {
        this.anchorCallResult(stmts, producer.index, producer.call);
      } else if (uses === 1 && r.expr) {
        r.expr = this.replaceReturnAliasesWithCall(
          r.expr,
          aliases,
          producer.call,
        );
      }
    }
    this.removeConsumedCalls(stmts, true);
  }

  private managedCalls = false;
  private continuationRoots = new Set<string>();
  /** Addresses reached by a goto: flat statement lists join other paths there. */
  private joinTargets = new Set<number>();

  foldCallResultsIntoAssignments(stmts: AstNode[], managedCalls = false): void {
    this.managedCalls = managedCalls;
    this.continuationRoots = new Set();
    this.collectReadNames(stmts, this.continuationRoots);
    this.joinTargets = new Set();
    const calls = new Map<number, number>();
    walkAst(stmts, (node) => {
      if (node instanceof CallExpr) {
        calls.set(node.addrRange[0], (calls.get(node.addrRange[0]) ?? 0) + 1);
      } else if (node instanceof GotoNode) this.joinTargets.add(node.target);
    });
    // Comparison recovery may already have put the call in the test.
    // Bind any intervening users before folding it into an assignment.
    if (!managedCalls && [...calls.values()].some((count) => count > 1)) {
      this.shareTestedCallResults(stmts, true);
    }
    this.foldCallResultsWithLiveOut(stmts, new Set(), calls, new Set());
  }

  private foldCallResultsWithLiveOut(
    stmts: AstNode[],
    liveOut: ReadonlySet<string>,
    calls: ReadonlyMap<number, number>,
    escapedResults: Set<AssignmentNode>,
  ): void {
    // Structuring moves straight-line instruction runs into nested blocks.
    // Keep continuation reads when descending: an arm's last call may supply
    // a return in its parent, rather than a statement in the same arm.
    for (let index = 0; index < stmts.length; index++) {
      const stmt = stmts[index];
      const children = childStatementLists(stmt);
      if (children.length === 0) continue;
      const reads = this.continuationReads(stmts, liveOut, index + 1);
      if (
        stmt instanceof LoopNode || stmt instanceof SwitchNode ||
        this.managedCalls && stmt instanceof TryNode
      ) {
        // Iterations, fallthrough and exceptional continuations may read a
        // result in another child. Retaining an extra definition is safe.
        this.collectReadNames(stmt, reads);
      }
      for (const child of children) {
        const childReads =
          stmt instanceof TryNode && child !== stmt.finallyBlock?.statements
            ? this.continuationReads(stmt.finallyBlock?.statements ?? [], reads)
            : reads;
        this.foldCallResultsWithLiveOut(
          child,
          childReads,
          calls,
          escapedResults,
        );
      }
      if (
        stmt instanceof IfNode && !stmt.elseBlock &&
        stmt.condition instanceof BinaryExpr &&
        stmt.condition.op === "!="
      ) {
        const condition = stmt.condition;
        const tested = condition.left instanceof VarRefExpr &&
            condition.right instanceof ConstExpr && condition.right.value === 0
          ? condition.left
          : condition.right instanceof VarRefExpr &&
              condition.left instanceof ConstExpr && condition.left.value === 0
          ? condition.right
          : undefined;
        if (
          tested && this.arch.isRegister(tested.name) &&
          !this.hasLocalDefinition(stmts, index, tested.name) &&
          this.arch.registerBank(tested.name) === "gpr" &&
          this.arch.registerBitWidth(tested.name) ===
            this.arch.registerBitWidth(
              this.arch.canonicalRegister(tested.name),
            ) &&
          [...this.arch.aliasesOf(tested.name)].some((name) =>
            reads.has(name)
          ) &&
          stmt.thenBlock.statements.some(
            (node) =>
              node instanceof AssignmentNode &&
              escapedResults.has(node) &&
              node.target instanceof VarRefExpr &&
              this.arch.registerWriteDefines(node.target.name, tested.name),
          )
        ) {
          // On the skipped edge the tested physical value is exactly zero.
          // Preserve that edge value before register writes in the other arm
          // turn the shared result into a local variable during input renaming.
          stmt.elseBlock = new BlockNode(stmt.addrRange, [
            new AssignmentNode(
              tested.addrRange,
              new VarRefExpr(tested.addrRange, tested.name),
              new ConstExpr(tested.addrRange, 0),
            ),
          ]);
        }
      }
    }

    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      // A register exchange may leave a single-use result feeding a tail call.
      const next = stmts[i + 1];
      if (
        s instanceof AssignmentNode && s.target instanceof VarRefExpr &&
        this.arch.isGeneralPurposeRegister(s.target.name) &&
        s.value instanceof CallExpr &&
        s.value.callKind === "call" && !s.value.doesNotReturn &&
        next instanceof ReturnNode && next.expr instanceof CallExpr &&
        !next.expr.callee && !next.expr.receiver &&
        next.expr.callKind === "jmp" &&
        !next.expr.syscall && next.expr.args.length === 1 &&
        next.expr.args[0] instanceof VarRefExpr &&
        next.expr.args[0].name === s.target.name &&
        !this.isJoinTarget(next) && !this.managedCalls &&
        !this.otherStatementReadsRegister(stmts, i, i + 1, s.target.name)
      ) {
        next.expr.args[0] = s.value;
        stmts.splice(i--, 1);
        continue;
      }
      if (s.kind !== AstKind.ExprStmt) continue;

      const expr = (s as ExprStmtNode).expr;
      if (!expr || expr.kind !== AstKind.Call) continue;

      const call = expr as CallExpr;
      if (
        call.doesNotReturn ||
        String(call.typeInfo?.name || "").toLowerCase() === "void"
      ) continue;
      const aliases = this.callResultAliases(call);
      if (!aliases.size) continue;
      // Argument recovery can consume the setup instruction while leaving
      // e.g. allocate(result + 1) nested inside a later call. Preserve
      // the producer in place before the next call clobbers its register.
      if (
        !this.managedCalls && calls.get(call.addrRange[0]) === 1 &&
        next instanceof ExprStmtNode && next.expr instanceof CallExpr &&
        !this.isJoinTarget(next) &&
        this.argumentReadsResult(next.expr, call)
      ) {
        this.anchorCallResult(stmts, i, call);
        continue;
      }
      const liveAliases = [...aliases].filter((alias) => liveOut.has(alias));
      if (
        liveAliases.length > 0 && calls.get(call.addrRange[0]) === 1 &&
        this.callResultEscapes(stmts, i + 1, liveOut, liveAliases)
      ) {
        // The result also escapes this block. Define it before any local
        // consumers; folding into just one of them would strand the others.
        this.anchorCallResult(stmts, i, call);
        escapedResults.add(stmts[i] as AssignmentNode);
        continue;
      }
      const removeIdx = new Set<number>([i]);
      const deferredAliasCopies: AssignmentNode[] = [];
      let folded = false;
      const argumentReads = variableReadNames(call.args);

      for (let j = i + 1; j < stmts.length; j++) {
        const next = stmts[j];
        // Another path enters here: the result is only one reaching value.
        if (this.isJoinTarget(next)) break;
        if (
          (next.kind === AstKind.If || next.kind === AstKind.Loop ||
            next.kind === AstKind.Switch || next.kind === AstKind.Try) &&
          (this.countAliasReads(next, aliases) > 0 ||
            // A conditional replacement also leaves the original result
            // live on the path that skips the replacement.
            next instanceof IfNode && !this.managedCalls &&
              calls.get(call.addrRange[0]) === 1 && !this.joinTargets.size &&
              this.callResultEscapes(stmts, j, liveOut, aliases))
        ) {
          // The call executes before the structured region, while its result
          // may only be consumed on one path inside it. Keep execution order
          // explicit and give the subtree a real reaching definition.
          this.anchorCallResult(stmts, i, call);
          deferredAliasCopies.length = 0;
          removeIdx.clear();
          folded = true;
          break;
        }
        if (
          next.kind === AstKind.ExprStmt ||
          next.kind === AstKind.Return ||
          next.kind === AstKind.If ||
          next.kind === AstKind.Loop ||
          next.kind === AstKind.Switch ||
          next.kind === AstKind.Try ||
          next.kind === AstKind.Goto ||
          next.kind === AstKind.Label
        ) {
          break;
        }
        if (containsObservableEffect(next)) break;
        const assignment = next instanceof AssignmentNode ? next : undefined;
        const declaration = next instanceof VariableDeclNode ? next : undefined;
        if (!assignment && !declaration) break;

        const targetName = assignment?.target instanceof VarRefExpr
          ? assignment.target.name
          : declaration?.name;
        const value = assignment?.value ?? declaration?.initializer;
        const valueName = value instanceof VarRefExpr ? value.name : undefined;

        if (
          assignment && !(assignment.target instanceof VarRefExpr) &&
          this.countAliasReads(assignment.target, aliases) > 0
        ) {
          // A store address consumes the result, and the store runs before
          // any later consumer: the call must define its result right here.
          this.anchorCallResult(stmts, i, call);
          deferredAliasCopies.length = 0;
          removeIdx.clear();
          folded = true;
          break;
        }

        if (
          targetName &&
          Array.from(aliases).some((alias) =>
            this.arch.sameRegister(alias, targetName)
          )
        ) {
          // A self-update reads the old result before replacing its ABI
          // register. Preserve that producer even when it cannot be inlined.
          if (
            value && this.countAliasReads(value, aliases) > 0 &&
            !stmts.slice(j + 1).some((stmt) =>
              this.exprContainsCallRange(stmt, call)
            )
          ) {
            const computation = (node: AstNode): boolean =>
              node instanceof ConstExpr ||
              node instanceof VarRefExpr && aliases.has(node.name) ||
              node instanceof BinaryExpr &&
                [
                  "+",
                  "-",
                  "*",
                  "/",
                  "%",
                  "&",
                  "|",
                  "^",
                  "<<",
                  ">>",
                  "==",
                  "!=",
                  "<",
                  "<=",
                  ">",
                  ">=",
                ].includes(node.op) && computation(node.left) &&
                computation(node.right);
            if (
              assignment && j === i + 1 &&
              this.countAliasReads(value, aliases) === 1 && computation(value)
            ) {
              assignment.value = this.replaceReturnAliasesWithCall(
                value,
                aliases,
                call,
              )!;
            } else {
              this.anchorCallResult(stmts, i, call);
              removeIdx.clear();
            }
            deferredAliasCopies.length = 0;
            folded = true;
          }
          break;
        }

        if (declaration && valueName && aliases.has(valueName)) {
          if (this.aliasReadCount(stmts, j, aliases) > 1) {
            this.anchorCallResult(stmts, i, call);
            break;
          }
          declaration.initializer = call;
          folded = true;
          break;
        }

        if (
          assignment && targetName && valueName && aliases.has(valueName) &&
          this.arch.isRegister(targetName)
        ) {
          if (
            this.aliasReadCount(
              stmts,
              j + 1,
              this.arch.aliasesOf(targetName),
              false,
            ) > 1
          ) {
            assignment.value = call;
            folded = true;
            break;
          }
          this.addAlias(aliases, targetName);
          removeIdx.add(j);
          deferredAliasCopies.push(assignment);
          continue;
        }

        if (assignment && valueName && aliases.has(valueName)) {
          if (this.aliasReadCount(stmts, j, aliases) > 1) {
            this.anchorCallResult(stmts, i, call);
            break;
          }
          assignment.value = call;
          folded = true;
          break;
        }

        if (
          assignment && targetName &&
          this.exprUsesAnyReturnAlias(assignment.value, aliases)
        ) {
          if (this.aliasReadCount(stmts, j, aliases) > 1) {
            this.anchorCallResult(stmts, i, call);
            break;
          }
          assignment.value = this.replaceReturnAliasesWithCall(
            assignment.value,
            aliases,
            call,
          );
          folded = true;
          break;
        }

        if (
          declaration?.initializer &&
          this.exprUsesAnyReturnAlias(declaration.initializer, aliases)
        ) {
          if (this.aliasReadCount(stmts, j, aliases) > 1) {
            this.anchorCallResult(stmts, i, call);
            break;
          }
          declaration.initializer = this.replaceReturnAliasesWithCall(
            declaration.initializer,
            aliases,
            call,
          );
          folded = true;
          break;
        }

        // Moving the call past a write to one of its inputs would evaluate
        // the arguments with the new value.
        if (targetName && this.writesAnyName(targetName, argumentReads)) {
          // A reload can restore a caller's input before it tests the
          // result. Keep the call at its original site and bind the result
          // there if it is read before the next write or control transfer.
          if (
            !this.managedCalls && !deferredAliasCopies.length &&
            calls.get(call.addrRange[0]) === 1 &&
            this.aliasReadCount(stmts, j + 1, aliases, false) > 0
          ) {
            this.anchorCallResult(stmts, i, call);
          }
          break;
        }

        // A non-copy write kills that register's old call-result alias. Keep
        // other aliases alive: x8 may be overwritten while x0 still carries
        // the result.
        if (targetName && this.arch.isRegister(targetName)) {
          for (const alias of this.arch.aliasesOf(targetName)) {
            aliases.delete(alias);
          }
        }
      }

      // A callee-saved copy may carry the result across another call or a
      // control-flow boundary (`x21 = x0; call ...; use x21`).  The optimistic
      // alias walk above cannot inline through that boundary, so preserve the
      // last copy as the explicit result definition instead of leaving a raw
      // post-call x0 read for later passes to misinterpret.
      if (
        !folded && deferredAliasCopies.length === 1 &&
        !this.callResultEscapes(
          stmts,
          stmts.indexOf(deferredAliasCopies[0]) + 1,
          liveOut,
          this.callResultAliases(call),
        )
      ) {
        stmts[i] = new AssignmentNode(
          call.addrRange,
          deferredAliasCopies[0].target,
          call,
        );
        removeIdx.delete(i);
        folded = true;
      } else if (!folded && deferredAliasCopies.length >= 1) {
        // Several registers may independently preserve the same return value
        // across the boundary. Keep every copy and define their shared source
        // at the call site; choosing only the last copy would lose the others.
        this.anchorCallResult(stmts, i, call);
        removeIdx.clear();
        folded = true;
      }

      if (!folded) continue;

      for (const idx of Array.from(removeIdx).sort((a, b) => b - a)) {
        stmts.splice(idx, 1);
        if (idx <= i) i--;
      }
    }
  }

  // If the local already holds the tested value, the skipped arm
  // naturally retains it. Only rely on a straight-line definition.
  private hasLocalDefinition(
    stmts: AstNode[],
    index: number,
    name: string,
  ): boolean {
    if (this.isJoinTarget(stmts[index])) return false;
    for (let i = index - 1; i >= 0; i--) {
      const stmt = stmts[i];
      if (
        !(stmt instanceof AssignmentNode || stmt instanceof VariableDeclNode)
      ) break;
      const write = variableWrite(stmt);
      if (write?.value && write.name === name) return true;
      if (
        this.isJoinTarget(stmt) || containsCall(stmt) ||
        containsStateBarrier(stmt) ||
        write && this.arch.registerViews(name).has(write.name)
      ) break;
    }
    return false;
  }

  private callResultEscapes(
    stmts: readonly AstNode[],
    start: number,
    liveOut: ReadonlySet<string>,
    aliases: Iterable<string>,
  ): boolean {
    const reads = this.continuationReads(stmts, liveOut, start);
    for (const alias of aliases) {
      if (reads.has(alias)) return true;
    }
    return false;
  }

  /** Reads reaching a continuation before a definite write replaces them.
   * Join structured paths conservatively, honor native return-register clobbers,
   * and retain all read roots at unstructured edges.
   */
  private continuationReads(
    stmts: readonly AstNode[],
    liveOut: ReadonlySet<string>,
    start = 0,
  ): Set<string> {
    let live = new Set(liveOut);
    for (let index = start; index < stmts.length; index++) {
      const kind = stmts[index].kind;
      if (kind !== AstKind.Goto && kind !== AstKind.Label) continue;
      for (const name of this.continuationRoots) live.add(name);
      return live;
    }
    for (let index = stmts.length - 1; index >= start; index--) {
      const stmt = stmts[index];
      if (stmt instanceof IfNode) {
        const yes = this.continuationReads(stmt.thenBlock.statements, live);
        if (stmt.elseBlock) {
          live = this.continuationReads(stmt.elseBlock.statements, live);
        }
        for (const name of yes) live.add(name);
        this.collectReadNames(stmt.condition, live);
        continue;
      }
      if (stmt instanceof BlockNode) {
        live = this.continuationReads(stmt.statements, live);
        continue;
      }
      if (stmt instanceof TryNode) {
        const after = this.continuationReads(
          stmt.finallyBlock?.statements ?? [],
          live,
        );
        live = this.continuationReads(stmt.tryBlock.statements, after);
        // A native exception handler receives fresh ABI registers. Its raw
        // caller-clobbered inputs are not the normal call result of the try.
        for (const child of childStatementLists(stmt)) {
          if (
            child === stmt.tryBlock.statements ||
            child === stmt.finallyBlock?.statements
          ) continue;
          for (const name of this.continuationReads(child, after)) {
            if (
              this.managedCalls || !this.arch.isRegister(name) ||
              this.arch.isPreservedAcrossCalls(name)
            ) live.add(name);
          }
        }
        continue;
      }
      if (childStatementLists(stmt).length) {
        this.collectReadNames(stmt, live);
        continue;
      }
      if (stmt instanceof ReturnNode || stmt.kind === AstKind.Throw) {
        live.clear();
      }
      const value = stmt instanceof AssignmentNode
        ? stmt.value
        : stmt instanceof ExprStmtNode || stmt instanceof ReturnNode
        ? stmt.expr
        : variableWrite(stmt)?.value;
      // A nested call can be conditional (`enabled && replace()`). Only a
      // direct call supplies a definite result on every path through this node.
      if (
        value instanceof CallExpr && !this.managedCalls &&
        !value.callKind?.startsWith("invoke-") &&
        value.callKind !== "opaque-effect" && value.callKind !== "system-effect"
      ) {
        // Even a void native call can overwrite the ABI result register.
        const storage = this.callResultStorage(value) ??
          this.arch.primaryReturnRegisterName();
        if (storage) this.killWrite(storage, live);
      }
      this.recordLiveness(stmt, live);
    }
    return live;
  }

  private argumentReadsResult(consumer: CallExpr, producer: CallExpr): boolean {
    const storage = this.callResultStorage(producer);
    if (!storage) return false;
    // Only the innermost call in a single chain has an unambiguous
    // reaching definition. Sibling calls may replace it in either order.
    let use = consumer;
    while (
      use.addrRange[0] > producer.addrRange[0] && !use.callee &&
      !use.receiver && !use.syscall
    ) {
      const nested = use.args.filter(containsCall);
      if (!nested.length) {
        return use.args.some((arg) =>
          arg instanceof BinaryExpr && variableReadNames(arg).has(storage)
        );
      }
      if (
        nested.length !== 1 || !(nested[0] instanceof CallExpr) ||
        nested[0].addrRange[0] >= use.addrRange[0]
      ) break;
      use = nested[0];
    }
    return false;
  }

  private anchorCallResult(
    stmts: AstNode[],
    index: number,
    call: CallExpr,
  ): void {
    const register = this.callResultStorage(call);
    if (!register) return;
    stmts[index] = new AssignmentNode(
      call.addrRange,
      new VarRefExpr(call.addrRange, register, call.typeInfo),
      call,
    );
  }

  materializeStandaloneCallResults(stmts: AstNode[]): void {
    // Skip name collection and the recursive rewrite when no call can
    // produce a named pointer result.
    if (
      !someAst(stmts, (n) =>
        n.kind === AstKind.Call &&
        !!this.pointerReturnCallBaseName(n as CallExpr))
    ) return;
    const usedNames = variableNames(stmts, true);

    // Visit each statement in its own block. Never hoist a call out of
    // a conditional arm, a short-circuit expression, or a loop test.
    forEachStatementList(stmts, (list) => {
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        const value = stmt instanceof IfNode
          ? stmt.condition
          : stmt instanceof ExprStmtNode || stmt instanceof ReturnNode
          ? stmt.expr
          : stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr
          ? stmt.value
          : undefined;
        if (
          !value ||
          someAst(value, (node) =>
            node.kind === AstKind.Conditional ||
            node instanceof BinaryExpr && ["&&", "||", "??"].includes(node.op))
        ) continue;
        const generated: VariableDeclNode[] = [];
        const result = rewriteExpressions(value, (expr) => {
          if (!(expr instanceof CallExpr) || expr.doesNotReturn) return expr;
          const base = this.pointerReturnCallBaseName(expr);
          if (!base) return expr;
          const name = this.makeUniqueName(base, usedNames);
          usedNames.add(name);
          const type = new TypeInfo(
            "char *",
            this.arch.stackSlotSize() * 8,
            true,
          );
          generated.push(
            new VariableDeclNode(expr.addrRange, name, type, expr),
          );
          return new VarRefExpr(expr.addrRange, name, type);
        });
        if (!generated.length) continue;
        if (stmt instanceof ExprStmtNode && result instanceof VarRefExpr) {
          list.splice(i, 1, ...generated);
          i += generated.length - 1;
          continue;
        }
        if (stmt instanceof IfNode) stmt.condition = result;
        else if (stmt instanceof AssignmentNode) stmt.value = result;
        else if (stmt instanceof ReturnNode || stmt instanceof ExprStmtNode) {
          stmt.expr = result;
        }
        list.splice(i, 0, ...generated);
        i += generated.length;
      }
    });
  }

  /** Run after label placement. Only forward an immutable pointer when
   * every incoming edge carries the same definition in its lexical scope. */
  forwardPointerCopies(stmts: AstNode[], stack = new Set<string>()): void {
    if (
      !stack.size &&
      !someAst(stmts, (node) =>
        node instanceof VariableDeclNode &&
        node.initializer instanceof CallExpr &&
        !!this.pointerReturnCallBaseName(node.initializer))
    ) return;
    type Values = Map<string, VarRefExpr | UnaryExpr>;
    const remaining = new Map<string, number>();
    const mutable = new Set<string>();
    const incoming = new Map<string, Values>();
    const indirect = new Set<number>();
    walkAst(stmts, (node) => {
      if (node instanceof AssignmentNode && node.target instanceof VarRefExpr) {
        mutable.add(node.target.name);
      }
      if (
        node instanceof UnaryExpr && node.op === "&" &&
        node.operand instanceof VarRefExpr
      ) mutable.add(node.operand.name);
      if (node instanceof GotoNode) {
        remaining.set(node.label, (remaining.get(node.label) ?? 0) + 1);
      }
      if (node instanceof CallExpr && node.branchTargets) {
        for (const target of node.branchTargets) indirect.add(target);
      }
    });
    const intersect = (left: Values, right: Values) => {
      for (const [name, value] of left) {
        if (right.get(name) !== value) left.delete(name);
      }
      return left;
    };
    const visit = (
      list: AstNode[],
      values: Values,
      scope: Set<string>,
    ): Values | undefined => {
      let fallsThrough = true;
      for (const stmt of list) {
        if (stmt instanceof LabelNode) {
          const edges = incoming.get(stmt.name);
          if (
            !edges || remaining.get(stmt.name) ||
            indirect.has(stmt.addrRange[0])
          ) values.clear();
          else {
            values = fallsThrough ? intersect(values, edges) : new Map(edges);
            for (const [name, value] of values) {
              if (value instanceof VarRefExpr && !scope.has(value.name)) {
                values.delete(name);
              }
            }
          }
          fallsThrough = true;
          continue;
        }
        if (stmt instanceof GotoNode) {
          const edges = incoming.get(stmt.label);
          if (edges) intersect(edges, values);
          else incoming.set(stmt.label, new Map(values));
          remaining.set(stmt.label, remaining.get(stmt.label)! - 1);
          values.clear();
          fallsThrough = false;
          continue;
        }
        if (!fallsThrough) continue;
        if (!(stmt instanceof IfNode) && childStatementLists(stmt).length) {
          for (const child of childStatementLists(stmt)) {
            visit(child, new Map(), new Set(scope));
          }
          values.clear();
          continue;
        }
        const input = stmt instanceof IfNode ? stmt.condition : stmt;
        if (
          containsStateBarrier(input) || stmt.kind === AstKind.TupleAssignment
        ) {
          values.clear();
          continue;
        }
        if (values.size) {
          rewriteExpressions(stmt, (expr, parent, key) => {
            if (expr instanceof CallExpr) {
              for (const [i, arg] of expr.args.entries()) {
                const addr = arg instanceof VarRefExpr && values.get(arg.name);
                if (addr instanceof UnaryExpr) expr.args[i] = cloneAst(addr);
              }
            }
            if (
              !(expr instanceof VarRefExpr) ||
              parent instanceof AssignmentNode && key === "target" ||
              parent instanceof UnaryExpr && parent.op === "&"
            ) return expr;
            const local = values.get(expr.name);
            return local instanceof VarRefExpr
              ? new VarRefExpr(expr.addrRange, local.name, local.typeInfo)
              : expr;
          }, "statement");
        }
        if (containsObservableEffect(input)) values.clear();
        if (stmt instanceof IfNode) {
          const yes = visit(
            stmt.thenBlock.statements,
            new Map(values),
            new Set(scope),
          );
          const no = stmt.elseBlock
            ? visit(stmt.elseBlock.statements, values, new Set(scope))
            : values;
          fallsThrough = !!(yes || no);
          values = yes && no ? intersect(yes, no) : yes ?? no ?? new Map();
          for (const [name, value] of values) {
            if (value instanceof VarRefExpr && !scope.has(value.name)) {
              values.delete(name);
            }
          }
          continue;
        }
        if (
          stmt instanceof VariableDeclNode &&
          stmt.initializer instanceof CallExpr &&
          !mutable.has(stmt.name) &&
          this.pointerReturnCallBaseName(stmt.initializer)
        ) scope.add(stmt.name);
        const write = variableWrite(stmt);
        if (!write) continue;
        for (const alias of this.arch.overlappingRegisters(write.name)) {
          values.delete(alias);
        }
        const value = write.value;
        if (
          this.arch.isRegister(write.name) &&
          (value instanceof VarRefExpr && scope.has(value.name) &&
              this.arch.registerBitWidth(write.name) === value.typeInfo?.size ||
            value instanceof UnaryExpr && value.op === "&" &&
              value.operand instanceof VarRefExpr &&
              stack.has(value.operand.name) &&
              this.arch.registerBitWidth(write.name) ===
                this.arch.stackSlotSize() * 8)
        ) {
          values.set(write.name, value);
        }
      }
      return fallsThrough ? values : undefined;
    };
    visit(stmts, new Map(), new Set());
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
    for (const alias of this.arch.aliasesOf(name)) aliases.add(alias);
  }

  private callResultStorage(call: CallExpr): string | undefined {
    return call.returnStorage ?? this.arch.returnStorageForType(call.typeInfo);
  }

  private callResultAliases(call: CallExpr): Set<string> {
    const storage = this.callResultStorage(call);
    return new Set(storage ? this.arch.returnStorageAliases(storage) : []);
  }

  private countAliasReads(
    node: AstNode | undefined,
    aliases: Set<string>,
  ): number {
    return variableReads(node).filter((read) => aliases.has(read.name)).length;
  }

  private aliasReadCount(
    stmts: AstNode[],
    start: number,
    aliases: Set<string>,
    includeFirstEffect = true,
  ): number {
    let reads = 0;
    for (let index = start; index < stmts.length; index++) {
      const stmt = stmts[index];
      if (includeFirstEffect && index > start && this.isJoinTarget(stmt)) {
        // Reads past a join see this definition too; never fold into one.
        const live = this.continuationReads(stmts, new Set(), index);
        if ([...aliases].some((alias) => live.has(alias))) reads++;
        break;
      }
      if (
        (!includeFirstEffect || index > start) &&
        (containsObservableEffect(stmt) || this.isControlBoundary(stmt))
      ) {
        // The boundary can itself consume the result (store, then test).
        if (includeFirstEffect) reads += this.countAliasReads(stmt, aliases);
        break;
      }
      reads += this.countAliasReads(stmt, aliases);
      const target = variableWrite(stmt)?.name;
      if (target && this.writesAnyName(target, aliases)) break;
    }
    return reads;
  }

  private isJoinTarget(node: AstNode): boolean {
    return this.joinTargets.has(node.addrRange[0]);
  }

  private writesAnyName(target: string, names: ReadonlySet<string>): boolean {
    if (names.has(target)) return true;
    if (!this.arch.isRegister(target)) return false;
    return [...names].some((name) =>
      this.arch.isRegister(name) && this.arch.sameRegister(target, name)
    );
  }

  private isControlBoundary(node: AstNode): boolean {
    return node.kind === AstKind.ExprStmt || node.kind === AstKind.Return ||
      node.kind === AstKind.If || node.kind === AstKind.Loop ||
      node.kind === AstKind.Switch || node.kind === AstKind.Try ||
      node.kind === AstKind.Goto ||
      node.kind === AstKind.Label;
  }

  private exprUsesAnyReturnAlias(
    expr: AstNode | undefined,
    aliases: Set<string>,
  ): boolean {
    return variableReads(expr).some((read) => aliases.has(read.name));
  }

  private replaceReturnAliasesWithCall(
    expr: AstNode,
    aliases: Set<string>,
    call: CallExpr,
  ): AstNode {
    if (someAst(expr, (node) => node === call)) return expr;
    return rewriteExpressions(
      expr,
      (node) =>
        node instanceof VarRefExpr && aliases.has(node.name) ? call : node,
    );
  }

  /** Preserve a forwarded result at its call site, before restoring a custom frame. */
  forwardFrameResult(stmts: AstNode[], storage?: string): void {
    const ret = stmts.at(-1);
    if (!storage || !(ret instanceof ReturnNode) || ret.expr) return;
    const producer = this.findPriorCall(stmts, stmts.length - 1);
    const call = producer?.call;
    if (
      !producer || !call?.returnStorage || call.doesNotReturn ||
      call.typeInfo?.name === "void" ||
      !this.arch.sameRegister(call.returnStorage, storage)
    ) return;
    this.anchorCallResult(stmts, producer.index, call);
    ret.expr = new VarRefExpr(ret.addrRange, call.returnStorage, call.typeInfo);
  }

  private findPriorCall(
    stmts: AstNode[],
    idx: number,
  ): { call: CallExpr; index: number } | undefined {
    for (let j = idx - 1; j >= 0; j--) {
      const prev = stmts[j];
      if (prev.kind === AstKind.ExprStmt) {
        const expr = (prev as ExprStmtNode).expr;
        if (expr?.kind === AstKind.Call) {
          const call = expr as CallExpr;
          const aliases = this.callResultAliases(call);
          const overwritten = stmts.slice(j + 1, idx).some((candidate) => {
            const target = variableWrite(candidate)?.name;
            return !!target &&
              Array.from(aliases).some((alias) =>
                this.arch.sameRegister(alias, target)
              );
          });
          return overwritten ? undefined : { call, index: j };
        }
      }

      // A store can separate the call and its use without killing the
      // register. The caller must keep such a producer at its original site.
      if (
        containsCall(prev) ||
        (!(prev instanceof AssignmentNode) && containsObservableEffect(prev)) ||
        this.isControlBoundary(prev) ||
        prev.kind === AstKind.Break || prev.kind === AstKind.Continue
      ) {
        break;
      }
    }
    return undefined;
  }

  // A tested call can feed another guard before the value is consumed.
  // Follow forward conditional jumps without crossing unrelated labels
  // or assuming an intervening call preserves the result.
  private fallthroughReadsResult(
    list: AstNode[],
    start: number,
    aliases: Set<string>,
  ): boolean {
    const pending = [start];
    const seen = new Set<number>();
    while (pending.length) {
      const i = pending.pop()!;
      if (i >= list.length || seen.has(i)) continue;
      seen.add(i);
      const stmt = list[i];
      // The guard reads the previous result before either arm can
      // clobber it. Only inspect the condition for this use.
      if (
        stmt instanceof IfNode && !containsStateBarrier(stmt.condition) &&
        !containsCall(stmt.condition) &&
        this.exprUsesAnyReturnAlias(stmt.condition, aliases)
      ) return true;
      if (containsStateBarrier(stmt) || containsCall(stmt)) continue;
      if (
        stmt instanceof IfNode && !stmt.elseBlock &&
        stmt.thenBlock.statements.length === 1 &&
        stmt.thenBlock.statements[0] instanceof GotoNode
      ) {
        const jump = stmt.thenBlock.statements[0];
        const dest = list.findIndex((s) => s.addrRange[0] === jump.target);
        if (dest > i) pending.push(dest);
        pending.push(i + 1);
        continue;
      }
      if (stmt instanceof ReturnNode) {
        if (this.exprUsesAnyReturnAlias(stmt.expr, aliases)) return true;
        continue;
      }
      if (!(stmt instanceof AssignmentNode)) continue;
      if (this.exprUsesAnyReturnAlias(stmt.value, aliases)) return true;
      if (stmt.target instanceof VarRefExpr) {
        if (this.writesAnyName(stmt.target.name, aliases)) continue;
      } else if (this.exprUsesAnyReturnAlias(stmt.target, aliases)) continue;
      pending.push(i + 1);
    }
    return false;
  }

  removeCallsConsumedByLaterExpressions(stmts: AstNode[]): void {
    this.shareTestedCallResults(stmts, false);
    this.removeConsumedCalls(stmts, false);
  }

  private shareTestedCallResults(
    stmts: AstNode[],
    beforeFolding: boolean,
  ): void {
    // A branch test may already contain the call that produced its value.
    // Check the instruction range, not just the callee. Two calls with the
    // same arguments can return different results.
    forEachStatementList(stmts, (list) => {
      for (let i = 1; i < list.length; i++) {
        const branch = list[i];
        if (
          !(branch instanceof IfNode && branch.condition instanceof BinaryExpr)
        ) continue;
        const test = branch.condition;
        const cast = test.left instanceof CastExpr ? test.left : undefined;
        const call = cast?.expr ?? test.left;
        if (
          !(call instanceof CallExpr && test.right instanceof ConstExpr) ||
          call.addrRange[1] <= call.addrRange[0] || call.callee ||
          call.callKind === "opaque-effect" ||
          call.callKind === "system-effect" ||
          this.isJoinTarget(branch)
        ) continue;
        const storage = this.callResultStorage(call);
        if (!storage) continue;
        const aliases = new Set(this.arch.returnStorageAliases(storage));
        const useResult = (name: string) => {
          const ref = new VarRefExpr(call.addrRange, name, call.typeInfo);
          if (cast) cast.expr = ref;
          else test.left = ref;
        };
        let readsResult = false;
        for (let j = i - 1; j >= 0; j--) {
          const stmt = list[j];
          const producer = stmt instanceof ExprStmtNode
            ? stmt.expr
            : stmt instanceof AssignmentNode
            ? stmt.value
            : undefined;
          if (
            producer instanceof CallExpr && producer.func === call.func &&
            producer.addrRange[0] === call.addrRange[0] &&
            producer.addrRange[1] === call.addrRange[1]
          ) {
            if (beforeFolding) {
              if (
                readsResult && stmt instanceof ExprStmtNode &&
                !producer.doesNotReturn &&
                producer.typeInfo?.name.toLowerCase() !== "void" &&
                this.callResultStorage(producer) === storage
              ) {
                this.anchorCallResult(list, j, producer);
                useResult(storage);
              }
              break;
            }
            if (
              stmt instanceof AssignmentNode &&
              stmt.target instanceof VarRefExpr &&
              aliases.has(stmt.target.name)
            ) {
              useResult(stmt.target.name);
            } else if (stmt instanceof ExprStmtNode) {
              // Preserve the result at its producer even when unrelated
              // register copies separate the call from its first test.
              // Both outgoing edges can still use the value compared
              // by this very guard. Its taken edge often saves an error
              // code in a cold block after the normal return.
              const armReads = (block: BlockNode) => {
                const arm = block.statements;
                if (this.fallthroughReadsResult(arm, 0, aliases)) return true;
                const jump = arm[0];
                if (!(jump instanceof GotoNode)) return false;
                const target = list.findIndex((n) =>
                  n.addrRange[0] === jump.target
                );
                return target > i &&
                  this.fallthroughReadsResult(list, target, aliases);
              };
              // Only move the invocation into the test past independent
              // register writes. The two AST calls denote one instruction,
              // including when the guard is nested inside a loop.
              const inputs = new Set(machineReads(producer, this.arch));
              const keepSite = list.slice(j + 1, i).some((n) => {
                const name = variableWrite(n)?.name;
                return !name || !this.arch.isRegister(name) ||
                  this.writesAnyName(name, inputs);
              });
              if (
                readsResult || keepSite || armReads(branch.thenBlock) ||
                branch.elseBlock && armReads(branch.elseBlock) ||
                this.fallthroughReadsResult(list, i + 1, aliases)
              ) {
                this.anchorCallResult(list, j, producer);
                useResult(storage);
              } else {
                list.splice(j, 1);
                i--;
              }
            }
            break;
          }
          if (
            !(stmt instanceof AssignmentNode &&
              stmt.target instanceof VarRefExpr) ||
            this.isJoinTarget(stmt) ||
            this.writesAnyName(stmt.target.name, aliases) ||
            containsObservableEffect(stmt) || containsStateBarrier(stmt)
          ) break;
          readsResult ||= this.exprUsesAnyReturnAlias(stmt.value, aliases);
        }
      }
    });
  }

  private removeConsumedCalls(stmts: AstNode[], returnsOnly: boolean): void {
    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];
      if (!(stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr)) {
        continue;
      }
      const call = stmt.expr;
      if (
        call.callKind === "opaque-effect" || call.callKind === "system-effect"
      ) continue;
      for (let j = i + 1; j < stmts.length; j++) {
        const next = stmts[j];
        if (returnsOnly && !(next instanceof ReturnNode)) continue;
        if (this.exprContainsCallRange(next, call)) {
          stmts.splice(i, 1);
          break;
        }
      }
    }
  }

  private exprContainsCallRange(expr: AstNode | undefined, call: CallExpr) {
    return someAst(
      expr,
      (node) =>
        node.kind === AstKind.Call &&
        node.addrRange[0] === call.addrRange[0] &&
        node.addrRange[1] === call.addrRange[1],
    );
  }

  /**
   * Remove assignments to condition-flag registers that no remaining
   * statement reads. Branch conditions are recovered from comparison facts,
   * so leftover ESIL flag writes (nf/zf/cf/vf/...) are dead unless some
   * condition still references the flag by name.
   */
  removeDeadFlagAssignments(
    stmts: AstNode[],
    isFlagRegister: (name: string) => boolean,
  ): void {
    for (let pass = 0; pass < 8; pass++) {
      const reads = new Set(machineReads(stmts, this.arch));

      let removed = false;
      forEachStatementList(stmts, (list) => {
        for (let i = list.length - 1; i >= 0; i--) {
          const stmt = list[i];
          if (stmt.kind !== AstKind.Assignment) continue;
          const assignment = stmt as AssignmentNode;
          const name = variableWrite(assignment)?.name;
          if (!name || !isFlagRegister(name)) continue;
          if (reads.has(name)) continue;
          if (containsObservableEffect(assignment.value)) continue;
          list.splice(i, 1);
          removed = true;
        }
      });
      if (!removed) break;
    }
  }

  /**
   * Remove epilogue restores of callee-saved registers: assignments that
   * load a register from a named stack slot which is never written anywhere
   * in the function body (its only store was the prologue save, already
   * filtered out). Keeping them would clobber live values right before the
   * return with the caller's saved register contents.
   */
  removeUnpairedSlotRestores(
    stmts: AstNode[],
    isSlotName: (name: string) => boolean,
  ): void {
    if (this.preserveMachineState) return;
    const { assigned, addressTaken, declarations } = localFacts(stmts);
    forEachStatementList(stmts, (list) => {
      let live: Set<string> | undefined;
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (!(stmt instanceof AssignmentNode)) {
          live = stmt instanceof ReturnNode && !stmt.flowUnreachable
            ? new Set(machineReads(stmt, this.arch))
            : undefined;
          continue;
        }
        if (!live) continue;
        const target = variableWrite(stmt)?.name;
        const src = stmt.value;
        // A POP may expand to a stack read, an SP increment and a
        // register copy. Only a straight-line suffix ending in return
        // can prove all three dead independently of later cold blocks.
        if (containsCall(stmt)) {
          live = undefined;
          continue;
        }
        if (
          target && !addressTaken.has(target) &&
          !this.arch.isReturnRegister(target) &&
          !this.arch.isRead(target, live)
        ) {
          const saved = this.arch.isPreservedAcrossCalls(target);
          const adjust =
            this.arch.isStackPointer(target) && src instanceof BinaryExpr
              ? constantByteAddress(src, this.arch.stackSlotSize() * 8)
              : undefined;
          const release = adjust && adjust.offset > 0 &&
            this.arch.isStackPointer(adjust.base.name);
          const restore = src instanceof MemExpr && !src.hardwareRegister && (
            saved && this.isStackTopAddress(src.expr) ||
            this.arch.isLifterTemporary(target) &&
              src.expr instanceof VarRefExpr &&
              this.arch.isStackPointer(src.expr.name)
          );
          // An escaped slot can have been filled through a pointer.
          const copy = saved && src instanceof VarRefExpr && (
            this.arch.isLifterTemporary(src.name) ||
            isSlotName(src.name) && !assigned.has(src.name) &&
              !addressTaken.has(src.name) &&
              !declarations.get(src.name)?.initializer
          );
          if (release || restore || copy) {
            list.splice(i, 1);
            continue;
          }
        }
        for (const name of machineReads(stmt, this.arch)) live.add(name);
      }
    });
  }

  /** The stack pointer, or a constant offset from it. */
  private isStackTopAddress(expr: ExprNode): boolean {
    if (expr instanceof VarRefExpr) return this.arch.isStackPointer(expr.name);
    return expr instanceof BinaryExpr &&
      expr.left instanceof VarRefExpr &&
      this.arch.isStackPointer(expr.left.name) &&
      expr.right instanceof ConstExpr;
  }

  /**
   * Remove register argument setup that a recovered callsite fact already
   * folded into the call (e.g. `x0 = x19` right before `printf("fmt", ...)`).
   * For a register clobbered by the call, the assignment is
   * dead once the call carries a recovered argument for that slot and no
   * statement in between reads the register.
   */
  removeCallConsumedArgAssignments(
    stmts: AstNode[],
    calls: ReadonlyMap<number, IRInstruction> = new Map(),
  ): void {
    const joins = collectBranchTargets(stmts);
    forEachStatementList(stmts, (list) => {
      let call: CallExpr | undefined;
      const blocked = new Set<string>();
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (
          stmt instanceof ExprStmtNode && stmt.expr instanceof CallExpr &&
          !containsStateBarrier(stmt)
        ) {
          call = stmt.expr;
          blocked.clear();
        } else if (
          call && stmt instanceof AssignmentNode &&
          !containsObservableEffect(stmt)
        ) {
          const name = variableWrite(stmt)?.name;
          if (name && !this.arch.isRead(name, blocked)) {
            const inst = calls.get(call.addrRange[0]);
            const storage = call.argumentStorage ??
              inst?.callStorage?.argumentRegisters;
            const slot = storage
              ? storage.findIndex((reg) => this.arch.sameRegister(reg, name))
              : this.arch.argumentIndex(name);
            if (
              slot >= 0 && slot < call.args.length && !inst?.conditionalCall &&
              !(inst
                ? this.arch.isPreservedByCall(inst, name)
                : this.arch.isPreservedAcrossCalls(name))
            ) {
              list.splice(i, 1);
              if (joins.has(stmt.addrRange[0])) call = undefined;
              continue;
            }
          }
          if (name) blocked.add(name);
        } else call = undefined;
        if (joins.has(stmt.addrRange[0])) call = undefined;
        if (call) this.collectReadNames(stmt, blocked);
      }
    });
  }

  /** Remove statements whose value a callsite fact consumed as an argument. */
  removeConsumedCallsiteStatements(
    stmts: AstNode[],
    consumedAddrs: Set<number>,
  ): void {
    if (consumedAddrs.size === 0) return;

    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        const addr = stmt.addrRange?.[0];
        if (typeof addr !== "number" || !consumedAddrs.has(addr)) continue;
        if (stmt.kind === AstKind.ExprStmt) {
          if ((stmt as ExprStmtNode).expr.kind !== AstKind.Call) continue;
          list.splice(i, 1);
          continue;
        }
        if (stmt.kind !== AstKind.Assignment) continue;
        const assignment = stmt as AssignmentNode;
        if (assignment.indirectStore === true) continue;
        if (containsObservableEffect(assignment.value)) continue;
        const name = variableWrite(assignment)?.name;
        if (name && this.isReadBeforeOverwrite(list, i + 1, name)) {
          continue;
        }
        list.splice(i, 1);
      }
    });
  }

  /** Backward-compatible name retained for callers that only consume stores. */
  removeConsumedCallsiteStores(
    stmts: AstNode[],
    consumedAddrs: Set<number>,
  ): void {
    this.removeConsumedCallsiteStatements(stmts, consumedAddrs);
  }

  /**
   * Reduce statements without dropping assignments that feed later statements.
   */
  reduceToMeaningful(stmts: AstNode[]): AstNode[] {
    if (this.preserveMachineState) return stmts.slice();
    if (containsStateBarrier(stmts)) return stmts.slice();
    const hasGotos = someAst(stmts, (node) => node.kind === AstKind.Goto);
    const retained = stmts.slice();
    const scopeReads = new Set(machineReads(stmts, this.arch));
    forEachStatementList(stmts, (list) => {
      if (list !== stmts) {
        this.removeDeadAddressBaseAssignments(list, scopeReads);
      }
    }, "post");
    const live = new Set<string>();
    const readsBelow = new Set<string>();
    const out: AstNode[] = [];

    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];

      const reads = machineReads(stmt, this.arch);
      for (const name of reads) readsBelow.add(name);
      if (stmt instanceof AssignmentNode) {
        const target = variableWrite(stmt)?.name;
        if (
          !this.shouldKeepAssignment(stmt, target, live) &&
          !(hasGotos && target &&
            this.isReadBeforeOverwrite(retained, i + 1, target))
        ) {
          retained.splice(i, 1);
          continue;
        }
        if (target) this.killWrite(target, live);
      } else if (!this.isMeaningfulStatement(stmt)) {
        continue;
      } else if (!(stmt instanceof ExprStmtNode)) {
        // Later kills are path-specific across a branch or merge.
        for (const name of readsBelow) live.add(name);
      }
      out.push(stmt);
      for (const name of reads) live.add(name);
    }

    return out.reverse();
  }

  private removeDeadAddressBaseAssignments(
    stmts: AstNode[],
    scopeReads: Set<string>,
  ): void {
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (stmt.kind !== AstKind.Assignment) continue;
      const assignment = stmt as AssignmentNode;
      const targetName = variableWrite(assignment)?.name;
      if (!targetName || !this.arch.isRegister(targetName)) continue;
      if (!(assignment.value instanceof ConstExpr)) continue;
      const value = assignment.value.value;
      if (typeof value !== "number" || Math.abs(value) <= MIN_MAPPED_ADDR) {
        continue;
      }
      if (this.isReadBeforeOverwrite(stmts, i + 1, targetName, scopeReads)) {
        continue;
      }
      stmts.splice(i, 1);
      i--;
    }
  }

  /** Simplify scratch definitions killed by a known call. Stop at
   * unknown edges, overlapping reads and observable effects. */
  simplifyCallSetup(
    stmts: AstNode[],
    calls: ReadonlyMap<number, IRInstruction>,
  ): void {
    if (this.preserveMachineState || !containsCall(stmts)) return;
    const boundary = (call: AstNode | undefined) =>
      callBoundary(call, calls, this.arch);
    const copy = (b?: Boundary) => b && { inst: b.inst, live: new Set(b.live) };
    const labels = new Map<number, Boundary>();
    const prune = (list: AstNode[], next?: Boundary, header?: Boundary) => {
      let state = copy(next);
      let store: AssignmentNode | undefined;
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt instanceof LabelNode) {
          if (state) labels.set(stmt.addrRange[0], copy(state)!);
          continue;
        }
        if (stmt instanceof GotoNode) {
          state = copy(labels.get(stmt.target));
          continue;
        }
        if (stmt.kind === AstKind.Continue) {
          state = copy(header);
          continue;
        }
        if (stmt instanceof IfNode) {
          prune(stmt.thenBlock.statements, state, header);
          if (stmt.elseBlock) prune(stmt.elseBlock.statements, state, header);
        } else if (
          stmt instanceof LoopNode && stmt.loopType === LoopType.While &&
          !stmt.iter && stmt.condition instanceof ConstExpr &&
          stmt.condition.value === 1
        ) {
          const body = stmt.body.statements;
          const start = body.length
            ? boundary(variableWrite(body[0])?.value)
            : undefined;
          prune(body, start, start);
        } else if (stmt instanceof SwitchNode) {
          // A case without a terminating transfer inherits its successor's
          // live inputs. The last case has no proven call on fallthrough.
          let entry: Boundary | undefined;
          for (let j = stmt.cases.length - 1; j >= 0; j--) {
            const arm = stmt.cases[j];
            entry = prune(arm.body.statements, entry, header);
            if (arm.whereCondition || arm.swiftPattern) entry = undefined;
          }
        } else if (
          state && stmt instanceof VariableDeclNode &&
          !containsObservableEffect(stmt)
        ) {
          this.collectReadNames(stmt.initializer, state.live);
          continue;
        } else if (
          state && stmt instanceof AssignmentNode &&
          !containsObservableEffect(stmt)
        ) {
          const { value, target } = stmt;
          const name = variableWrite(stmt)?.name;
          // A dead address may have separated the store from its literal.
          if (
            store && store === list[i + 1] &&
            store.value instanceof VarRefExpr &&
            name === store.value.name && value instanceof ConstExpr &&
            typeof value.value === "number" &&
            Number.isSafeInteger(value.value) &&
            value.value >= 0 &&
            value.value < 2 ** (this.arch.registerBitWidth(name) - 1)
          ) {
            store.value = value;
            list.splice(i, 1);
            this.killWrite(name, state.live);
            continue;
          }
          const source =
            value instanceof VarRefExpr && target instanceof MemExpr
              ? value.name
              : undefined;
          const reg = source ?? name;
          if (
            reg && this.arch.isGeneralPurposeRegister(reg) &&
            !this.arch.isFloatRegister(reg) &&
            !this.arch.isReturnRegister(reg) &&
            !this.arch.isPreservedByCall(state.inst, reg) &&
            !this.arch.isRead(reg, state.live)
          ) {
            if (
              value instanceof UnaryExpr && value.op === "&" &&
              value.address?.absolute !== undefined &&
              value.operand instanceof VarRefExpr
            ) {
              list.splice(i, 1);
              continue;
            }
            if (
              source && !this.arch.isRead(source, variableReadNames(target))
            ) store = stmt;
          }
          this.recordLiveness(stmt, state.live);
          continue;
        }
        state = boundary(
          stmt instanceof ExprStmtNode ? stmt.expr : variableWrite(stmt)?.value,
        );
      }
      return state;
    };
    prune(stmts);
  }

  private isReadBeforeOverwrite(
    stmts: AstNode[],
    start: number,
    name: string,
    scopeReads?: Set<string>,
  ): boolean {
    const aliases = this.arch.registerViews(name);
    const frame = (this.arch.isStackBase(name) ||
      this.arch.isLinkRegister(name) ||
      this.arch.isProgramCounter(name)) &&
      !scopeReads &&
      !someAst(stmts.slice(start), (node) => node.kind === AstKind.Goto);
    const scopeReadsView = scopeReads !== undefined &&
      [...aliases].some((alias) => scopeReads.has(alias));
    const pending: (AstNode | undefined)[] = [stmts[start]];
    const visited = new Set<AstNode>();
    let paths: ReturnType<typeof statementPaths> | undefined;
    let index = start;
    while (pending.length) {
      const stmt = pending.pop();
      if (!stmt) {
        // Falling off a nested arm reaches its enclosing continuation.
        if (scopeReadsView) return true;
        continue;
      }
      if (visited.has(stmt)) continue;
      visited.add(stmt);
      // Frame adjustments are setup, but arguments to a call still observe them.
      if (
        !(frame && stmt instanceof AssignmentNode &&
          !containsObservableEffect(stmt))
      ) {
        const scope = stmt instanceof IfNode || stmt instanceof BlockNode
          ? "statement"
          : "all";
        if (
          machineReads(stmt, this.arch, scope).some((read) => aliases.has(read))
        ) return true;
      }
      if (
        stmt.kind === AstKind.Assignment &&
        this.arch.registerWriteCovers(
          variableWrite(stmt)?.name,
          name,
        )
      ) continue;
      if (stmt.kind === AstKind.Goto) {
        paths ??= statementPaths(stmts);
        const landing = paths.resolveTarget((stmt as GotoNode).target);
        // The jump leaves this statement tree, or lands in an unsupported
        // structure. Its live-out state is unknown.
        if (!landing) return true;
        pending.push(landing);
        continue;
      }
      if (stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw) {
        if (
          stmt instanceof ReturnNode && !stmt.expr && !this.returnsVoid &&
          this.arch.isReturnRegister(name)
        ) return true;
        // A nested-list return/throw can unwind through an enclosing finally.
        // Scope-wide reads conservatively include those hidden successors.
        if (scopeReadsView) return true;
        continue;
      }
      // A nested list does not carry its enclosing loop/switch successor.
      // Values may be read after break, or on the next continue iteration.
      if (stmt.kind === AstKind.Break || stmt.kind === AstKind.Continue) {
        if (!scopeReads || scopeReadsView) return true;
        continue;
      }
      if (
        !(stmt instanceof IfNode) && stmt.kind !== AstKind.Block &&
        someAst(stmt, (node) => node.kind === AstKind.Goto)
      ) return true;
      // Most queries stop within a straight-line run. Build the function's
      // edges only when the scan actually reaches a branch or nested list.
      if (!paths && !(stmt instanceof IfNode) && stmt.kind !== AstKind.Block) {
        pending.push(stmts[++index]);
      } else {
        paths ??= statementPaths(stmts);
        pending.push(...(paths.edges.get(stmt) ?? []));
      }
    }
    return false;
  }

  private shouldKeepAssignment(
    assignment: AssignmentNode,
    name: string | undefined,
    live: Set<string>,
  ): boolean {
    // All indirect lvalues are observable, including fields and elements.
    return !name || this.arch.isRead(name, live) ||
      containsObservableEffect(assignment.value);
  }

  /** Only a write covering every bit of a later read kills its old value. */
  private killWrite(target: string, live: Set<string>): void {
    if (live.size) {
      forEachWrittenView(this.arch, target, (name) => live.delete(name));
    }
  }

  private recordLiveness(stmt: AstNode, live: Set<string>): void {
    const target = variableWrite(stmt)?.name;
    if (target) this.killWrite(target, live);
    this.collectReadNames(stmt, live);
  }

  private isMeaningfulStatement(stmt: AstNode): boolean {
    if (stmt.kind === AstKind.ExprStmt) {
      const expr = (stmt as ExprStmtNode).expr;
      return !!expr &&
        (expr.kind === AstKind.Call || containsObservableEffect(expr));
    }
    return (
      stmt.kind === AstKind.Return ||
      stmt.kind === AstKind.TupleAssignment ||
      stmt.kind === AstKind.Throw ||
      stmt.kind === AstKind.Break ||
      stmt.kind === AstKind.Continue ||
      stmt.kind === AstKind.VariableDecl ||
      stmt.kind === AstKind.Loop ||
      stmt.kind === AstKind.If ||
      stmt.kind === AstKind.Switch ||
      stmt.kind === AstKind.Try ||
      stmt.kind === AstKind.Goto ||
      stmt.kind === AstKind.Label
    );
  }

  /**
   * Remove instrumentation-counter read-modify-write triples and then any
   * local that is only ever WRITTEN (never read anywhere in the function)
   * whose value has no call side effect: callee-saved register spills,
   * dead constant loads, orphaned counter increments. Iterates to a
   * fixpoint since removing one dead store can make its inputs dead.
   */
  eliminateDeadCode(stmts: AstNode[]): void {
    if (this.preserveMachineState) return;
    if (containsStateBarrier(stmts)) return;
    this.foldTerminalMemoryUpdates(stmts);
    this.removeDeadHoistedInitializers(stmts);
    this.collapseSpillRestores(stmts);
    this.removeWriteOnly(stmts, this.genuineReads(stmts));
    this.dropInstrumentationCounters(stmts);
    this.removeOverwrittenTerminalStores(stmts);
    for (let pass = 0; pass < 8; pass++) {
      if (!this.removeWriteOnly(stmts, this.genuineReads(stmts))) break;
    }
  }

  /** Fold a load/update/store when its temporary is dead before leaving the list. */
  foldTerminalMemoryUpdates(stmts: AstNode[]): void {
    const targets = [...collectBranchTargets(stmts)];
    forEachStatementList(stmts, (list) => {
      for (let i = 0; i + 2 < list.length; i++) {
        const [load, update, store] = list.slice(i, i + 3);
        if (
          !(load instanceof AssignmentNode) ||
          !(update instanceof AssignmentNode) ||
          !(store instanceof AssignmentNode) ||
          !(load.target instanceof VarRefExpr) ||
          !(load.value instanceof MemExpr) ||
          !(store.target instanceof MemExpr) ||
          !(
            load.value.expr instanceof VarRefExpr &&
              store.target.expr instanceof VarRefExpr &&
              store.target.expr.name === load.value.expr.name ||
            this.sameCounterMemory(load.value, store.target)
          ) ||
          !(update.value instanceof BinaryExpr) || update.value.op !== "+" ||
          [load, update, store].some((node) => node.indirectStore)
        ) continue;
        const name = load.target.name;
        const aliases = this.arch.registerViews(name);
        const width = this.arch.registerBitWidth(name);
        const integerType = (node: AstNode): boolean =>
          !node.typeInfo ||
          (!node.typeInfo.isPointer && !node.typeInfo.isArray &&
            node.typeInfo.size === width &&
            /^u?int(?:8|16|32|64)_t$/.test(node.typeInfo.name || ""));
        if (
          this.arch.registerBank(name) !== "gpr" ||
          ![
            load.target,
            update.target,
            update.value,
            update.value.left,
            update.value.right,
            store.value,
          ].every(integerType) ||
          [...variableReadNames(load.value.expr)].some((name) =>
            aliases.has(name)
          ) ||
          load.value.typeInfo?.isPointer || store.target.typeInfo?.isPointer ||
          load.value.typeInfo?.isArray || store.target.typeInfo?.isArray ||
          !/^u?int(?:8|16|32|64)_t$/.test(load.value.typeInfo?.name || "") ||
          !/^u?int(?:8|16|32|64)_t$/.test(store.target.typeInfo?.name || "") ||
          load.value.typeInfo?.size !== width ||
          store.target.typeInfo?.size !== width ||
          variableWrite(update)?.name !== name ||
          !(update.value.left instanceof VarRefExpr) ||
          update.value.left.name !== name ||
          !(update.value.right instanceof ConstExpr) ||
          update.value.right.value !== 1 ||
          !(store.value instanceof VarRefExpr) || store.value.name !== name ||
          load.addrRange[0] <= 0 ||
          load.addrRange[1] > update.addrRange[0] ||
          update.addrRange[1] > store.addrRange[0] ||
          targets.some((target) =>
            target > load.addrRange[0] && target < store.addrRange[1]
          )
        ) continue;
        let dead = false;
        for (let j = i + 3; j < list.length; j++) {
          const next = list[j];
          if (
            [...variableReadNames(next)].some((read) => aliases.has(read)) ||
            containsObservableEffect(next)
          ) break;
          if (next instanceof ReturnNode || next.kind === AstKind.Throw) {
            dead = !(next instanceof ReturnNode && !next.expr &&
              this.arch.isReturnRegister(name));
            break;
          }
          if (
            next instanceof AssignmentNode &&
            next.target instanceof VarRefExpr &&
            this.arch.registerWriteCovers(next.target.name, name)
          ) {
            dead = true;
            break;
          }
          if (
            next.kind !== AstKind.Assignment &&
            next.kind !== AstKind.VariableDecl
          ) break;
        }
        if (!dead) continue;
        store.value = new BinaryExpr(
          update.value.addrRange,
          update.value.op,
          load.value,
          update.value.right,
          update.value.typeInfo,
        );
        store.addrRange = [load.addrRange[0], store.addrRange[1]];
        list.splice(i, 2);
      }
    });
  }

  /**
   * Remove superseded register writes inside straight-line terminal regions.
   * A case/branch ending in return or throw has no live-out state, so backward
   * liveness can safely discard plain copies and constants overwritten before
   * their next read. Property loads and calls stay because they can have
   * observable effects in source languages such as JavaScript.
   */
  private removeOverwrittenTerminalStores(stmts: AstNode[]): void {
    forEachStatementList(stmts, (list) => {
      const tail = list.at(-1);
      if (
        tail?.kind !== AstKind.Return && tail?.kind !== AstKind.Throw
      ) return;

      const live = new Set<string>();
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        // A jump can bypass the following writes and reach the same
        // return with a different value. Only scan the linear suffix.
        if (someAst(stmt, (n) => n instanceof GotoNode)) break;
        if (stmt instanceof AssignmentNode) {
          const name = variableWrite(stmt)?.name;
          if (
            name && !this.shouldKeepAssignment(stmt, name, live) &&
            this.isRemovableDeadValue(stmt.value, name)
          ) {
            list.splice(i, 1);
            continue;
          }
        }
        this.recordLiveness(stmt, live);
      }
    });
  }

  /**
   * Drop dead statements that read a register before it is defined. A
   * conditional-select or spill hoisted to the function top (e.g.
   * `arg = (x21 & 1) ? *(x19+40) : *(x19+24)` emitted above `x21 = ...`)
   * reads callee-saved registers that still hold incoming, meaningless
   * values. When the assigned variable is never read AND the initializer has
   * no call, a use of a not-yet-defined register marks it a mis-recovered
   * artifact rather than a real result, so it is safe to remove — unlike a
   * dead computation over already-defined values, which is kept as evidence.
   * Scoped to the top-level statement list, where such hoisting occurs.
   */
  private removeDeadHoistedInitializers(stmts: AstNode[]): void {
    const reads = this.genuineReads(stmts);
    const defined = new Set<string>();
    for (const argReg of this.arch.getArgumentRegisters()) {
      for (const alias of this.arch.aliasesOf(argReg)) defined.add(alias);
    }
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      const write = variableWrite(stmt);
      if (!write?.value) continue;
      const { name, value } = write;
      if (
        !this.arch.isRead(name, reads) && !containsObservableEffect(value) &&
        machineReads(value, this.arch).some((n) =>
          n !== name && this.arch.isRegister(n) &&
          !defined.has(n) && !this.arch.isPrologueOrSpecialRegister(n)
        )
      ) {
        stmts.splice(i--, 1);
        continue;
      }
      this.addAlias(defined, name);
    }
  }

  /**
   * Names read somewhere OTHER than a self-update of themselves. A pure
   * self-increment chain (`x = x + 1` with no external reader) counts as
   * write-only and can be removed; a real accumulator read elsewhere
   * (`return x`) stays live.
   */
  private genuineReads(stmts: AstNode[]): Set<string> {
    const reads = new Set<string>();
    forEachStatementList(stmts, (list) => {
      for (const stmt of list) {
        const self = stmt instanceof AssignmentNode &&
            !containsObservableEffect(stmt.value)
          ? variableWrite(stmt)?.name
          : undefined;
        for (const name of machineReads(stmt, this.arch, "statement")) {
          if (name !== self) reads.add(name);
        }
      }
    });
    return reads;
  }

  /**
   * Collapse callee-saved spill/restore temporaries: a slot written ONCE
   * from a register (`slot = R1`) and read ONLY to restore a register
   * (`R2 = slot`) becomes a direct `R2 = R1`, with the spill dropped, and
   * an identity (`x = x`) is removed. Flattens `var_20h = self; x20 =
   * var_20h` prologue/epilogue noise so the register keeps its value.
   */
  private collapseSpillRestores(stmts: AstNode[]): void {
    const writes = new Map<string, number>();
    const { counts: reads } = countMachineReads(stmts, this.arch, (node) => {
      const write = variableWrite(node);
      if (write?.value) {
        writes.set(write.name, (writes.get(write.name) ?? 0) + 1);
      }
    });
    forEachStatementList(stmts, (list) => {
      for (let i = 0; i < list.length; i++) {
        const save = variableWrite(list[i]);
        if (!(save?.value instanceof VarRefExpr)) continue;
        const slot = save.name, src = save.value.name;
        if (writes.get(slot) !== 1 || reads.get(slot) !== 1) continue;
        if (
          this.arch.isRegister(slot) &&
          (this.arch.registerBitWidth(slot) < this.arch.registerBitWidth(src) ||
            [...this.arch.registerViews(slot)].some((view) =>
              view !== slot && (reads.has(view) || writes.has(view))
            ))
        ) continue;
        const aliases = this.arch.registerViews(src);
        const volatile = [src, slot].some((name) =>
          this.arch.isRegister(name) &&
          !this.arch.isCalleeSavedRegister(name)
        );
        for (let j = i + 1; j < list.length; j++) {
          const stmt = list[j], restore = variableWrite(stmt);
          if (
            restore?.value instanceof VarRefExpr && restore.value.name === slot
          ) {
            const bits = restore.value.integer?.bits;
            const value = bits ? truncateInteger(save.value, bits) : save.value;
            if (restore.name === src && value === save.value) {
              list.splice(j, 1);
            } else if (stmt instanceof VariableDeclNode) {
              stmt.initializer = value;
            } else if (stmt instanceof AssignmentNode) stmt.value = value;
            list.splice(i--, 1);
            break;
          }
          // The source must retain every bit until the restore.
          if (
            someAst(stmt, (node) => {
              const write = variableWrite(node);
              return node instanceof LabelNode ||
                node.kind === AstKind.TupleAssignment ||
                volatile && node instanceof CallExpr ||
                !!write && aliases.has(write.name);
            })
          ) break;
        }
      }
    });
  }

  /**
   * Remove compiler-owned profiling counter updates only when their complete
   * load/increment/store shape and absence of other AST uses are proved.
   */
  dropInstrumentationCounters(stmts: AstNode[]): void {
    if (this.preserveMachineState) return;
    if (containsStateBarrier(stmts)) return;
    this.dropCounterTriples(stmts);
    this.dropFoldedCounters(stmts);
  }

  /** Match a counter symbol plus a constant byte offset, never display text. */
  private counterAddress(
    expr: AstNode,
  ): { name: string; offset: number } | undefined {
    if (expr instanceof VarRefExpr) {
      const name = stripR2SymbolPrefix(expr.name);
      const global = /^global\.(0x[0-9a-f]+)$/i.exec(name);
      if (global && this.profileCounter?.(Number(global[1]))) {
        return { name, offset: 0 };
      }
      return /^_{2,3}profc_[^\s+]+$/.test(name)
        ? { name, offset: 0 }
        : undefined;
    }
    if (
      expr instanceof BinaryExpr && expr.op === "+" &&
      expr.right instanceof ConstExpr &&
      typeof expr.right.value === "number" &&
      Number.isSafeInteger(expr.right.value) && expr.right.value >= 0
    ) {
      const base = this.counterAddress(expr.left);
      if (base && Number.isSafeInteger(base.offset + expr.right.value)) {
        return { name: base.name, offset: base.offset + expr.right.value };
      }
    }
    return undefined;
  }

  private sameCounterMemory(load: AstNode, store: AstNode): boolean {
    if (!(load instanceof MemExpr) || !(store instanceof MemExpr)) return false;
    const a = this.counterAddress(load.expr);
    const b = this.counterAddress(store.expr);
    return !!a && !!b && a.name === b.name && a.offset === b.offset &&
      a.offset % 8 === 0 && load.typeInfo?.size === store.typeInfo?.size &&
      [load, store].every((memory) =>
        !memory.typeInfo ||
        !memory.typeInfo.isPointer && !memory.typeInfo.isArray &&
          /^u?int64_t$/.test(memory.typeInfo.name)
      );
  }

  /** Register propagation can already have folded the three instructions. */
  private dropFoldedCounters(stmts: AstNode[]): void {
    if (
      someAst(stmts, (n) => n.kind === AstKind.Goto || n.kind === AstKind.Label)
    ) return;
    const updates = new Map<AssignmentNode, string>();
    forEachStatementList(stmts, (list) => {
      for (const stmt of list) {
        if (
          !(stmt instanceof AssignmentNode) || stmt.indirectStore
        ) continue;
        const value = stmt.value;
        if (!(value instanceof BinaryExpr) || value.op !== "+") continue;
        const load = value.left instanceof ConstExpr ? value.right : value.left;
        const amount = value.left instanceof ConstExpr
          ? value.left
          : value.right;
        if (
          !(amount instanceof ConstExpr) || amount.value !== 1 ||
          !this.sameCounterMemory(load, stmt.target)
        ) continue;
        updates.set(
          stmt,
          this.counterAddress((stmt.target as MemExpr).expr)!.name,
        );
      }
    });
    const live = new Set<string>();
    const visit = (node: AstNode): void => {
      if (node instanceof AssignmentNode && updates.has(node)) return;
      if (node instanceof VarRefExpr) live.add(stripR2SymbolPrefix(node.name));
      if (node instanceof CallExpr) live.add(stripR2SymbolPrefix(node.func));
      for (const child of astChildren(node)) visit(child);
    };
    stmts.forEach(visit);
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const counter = updates.get(list[i] as AssignmentNode);
        if (counter && !live.has(counter)) list.splice(i, 1);
      }
    });
  }

  private dropCounterTriples(stmts: AstNode[]): void {
    // Unstructured edges can enter or leave the region with implicit live
    // register values that a whole-tree name search cannot prove dead.
    if (
      someAst(
        stmts,
        (node) => node.kind === AstKind.Label || node.kind === AstKind.Goto,
      )
    ) return;
    forEachStatementList(stmts, (list) => {
      for (let i = 0; i + 2 < list.length; i++) {
        const [load, inc, store] = list.slice(i, i + 3);
        if (
          !(load instanceof AssignmentNode ||
            load instanceof VariableDeclNode) ||
          !(inc instanceof AssignmentNode) ||
          !(store instanceof AssignmentNode)
        ) continue;
        const t = variableWrite(load)?.name;
        if (!t || !this.arch.isRegister(t)) continue;
        const loaded = load instanceof VariableDeclNode
          ? load.initializer
          : load.value;
        if (
          !loaded || !this.sameCounterMemory(loaded, store.target)
        ) continue;
        const counter = this.counterAddress((loaded as MemExpr).expr)!.name;
        const update = inc.value;
        const readsTemporary = (node: AstNode) =>
          node instanceof VarRefExpr && node.name === t;
        const isOne = (node: AstNode) =>
          node instanceof ConstExpr && node.value === 1;
        if (
          variableWrite(inc)?.name !== t ||
          !(update instanceof BinaryExpr) || update.op !== "+" ||
          !((readsTemporary(update.left) && isOne(update.right)) ||
            (isOne(update.left) && readsTemporary(update.right))) ||
          !readsTemporary(store.value) ||
          [load, inc, store].some((node) =>
            node instanceof AssignmentNode && node.indirectStore
          )
        ) continue;
        const ignored = new Set<AstNode>([load, inc, store]);
        const aliases = this.arch.aliasesOf(t);
        const isUsedName = (name: string) =>
          aliases.has(name) || stripR2SymbolPrefix(name) === counter;
        const outsideUse = (node: AstNode): boolean => {
          if (ignored.has(node)) return false;
          if (node instanceof VarRefExpr && isUsedName(node.name)) return true;
          if (node instanceof VariableDeclNode && isUsedName(node.name)) {
            return true;
          }
          if (
            node instanceof CallExpr && isUsedName(String(node.func || ""))
          ) return true;
          if (
            node instanceof ReturnNode && !node.expr &&
            this.arch.isReturnRegister(t)
          ) return true;
          return astChildren(node).some(outsideUse);
        };
        if (stmts.some(outsideUse)) continue;
        list.splice(i, 3);
        i--;
      }
    });
  }

  /**
   * A dead value safe to delete: a constant, a plain register/var copy, a
   * dead memory load, or a self-update whose only variable read is the
   * target itself. Anything reading OTHER variables is preserved.
   */
  private isRemovableDeadValue(value: AstNode, target: string): boolean {
    if (
      someAst(
        value,
        (n) =>
          [AstKind.AbiProjection, AstKind.Composite, AstKind.Tuple].includes(
            n.kind,
          ),
      ) && !containsObservableEffect(value)
    ) return true;
    if (value.kind === AstKind.Const || value.kind === AstKind.EnumConst) {
      return true;
    }
    if (value.kind === AstKind.VarRef || value.kind === AstKind.Deref) {
      return true;
    }
    if (
      value instanceof UnaryExpr && value.op === "&" &&
      value.operand instanceof VarRefExpr
    ) {
      return true;
    }
    return machineReads(value, this.arch).every((name) => name === target);
  }

  private removeWriteOnly(stmts: AstNode[], reads: Set<string>): boolean {
    let changed = false;
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        const write = variableWrite(stmt);
        if (!write || this.arch.isRead(write.name, reads)) continue;
        const { name, value } = write;
        // An xchg can save the result of a call into ESIL's temporary.
        // When the other register is restored the temporary is unread,
        // but the call itself must still execute.
        if (name === "swap" && value instanceof CallExpr) {
          list[i] = new ExprStmtNode(stmt.addrRange, value);
          changed = true;
          continue;
        }
        // Keep calls: they may have side effects even if the result dies.
        if (value && containsObservableEffect(value)) continue;
        // Only remove clearly-redundant dead writes: bare decls,
        // constants, register copies, dead loads, and self-updates
        // (`x = x + 1`). A computation over OTHER live inputs
        // (`x = argc & 7`) may be a mis-recovered real result — keep it
        // so the evidence survives.
        if (value && !this.isRemovableDeadValue(value, name)) continue;
        list.splice(i, 1);
        changed = true;
      }
    });
    return changed;
  }

  private collectReadNames(
    node: AstNode | readonly AstNode[] | undefined,
    out: Set<string>,
  ): void {
    for (const name of machineReads(node, this.arch)) out.add(name);
  }
}
