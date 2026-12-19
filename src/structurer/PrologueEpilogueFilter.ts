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
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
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
  storeAddressExpression,
  variableReadNames,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";
import { ArchModel, MIN_MAPPED_ADDR } from "../arch/ArchUtils.ts";
import { isObjectiveCARCNoiseCall } from "../semantics/ObjectiveCRuntime.ts";
import { isSwiftRuntimeNoiseCall } from "../semantics/SwiftRuntime.ts";
import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";

const RUNTIME_NOISE_CLASSIFIERS = [
  isSwiftRuntimeNoiseCall,
  isObjectiveCARCNoiseCall,
] as const;

interface StatementPaths {
  edges: Map<AstNode, (AstNode | undefined)[]>;
  resolveTarget(target: number): AstNode | undefined;
}

/**
 * Filters out prologue and epilogue instructions from the AST.
 */
export class PrologueEpilogueFilter {
  /** Set by filter(): the current function returns void. */
  private returnsVoid = false;
  constructor(
    private arch: ArchModel = ArchModel.fromRegisterProfile(),
    private preserveMachineState = false,
  ) {}

  /**
   * Filter statements to remove prologue/epilogue code (stack/frame manipulations)
   */
  filter(
    stmts: AstNode[],
    returnsVoid = false,
    partialStackStores?: ReadonlySet<number>,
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
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];

      if (s.kind === AstKind.Assignment) {
        const a = s as AssignmentNode;

        // Remove stack/frame pointer manipulations
        if (a.target instanceof VarRefExpr) {
          const name = (a.target as VarRefExpr).name;
          if (
            this.arch.isPrologueOrSpecialRegister(name) &&
            !(hasSyscall && this.arch.isStackBase(name)) &&
            !(this.arch.usesStackArguments() &&
              this.arch.isReturnRegister(name)) &&
            !containsObservableEffect(a.value) &&
            (this.unobservedFrameSetup(stmts, i, name, a.value) ||
              !this.registerReadBeforeRewrite(stmts, i + 1, name))
          ) {
            continue;
          }
        }

        // Remove stores to stack locals or lr/wzr saves
        const storeAddress = storeAddressExpression(a.target as ExprNode);
        if (storeAddress) {
          if (
            partialStackStores?.has(a.addrRange[0]) ||
            containsObservableEffect(a.value)
          ) {
            filtered.push(s);
            continue;
          }
          if (!hasSyscall && this.isAlignedPush(stmts[i - 1], a)) continue;
          const base = constantByteAddress(storeAddress)?.base.name;
          if (
            !hasSyscall && base && (
              this.arch.isStackBase(base) || this.arch.isLinkRegister(base) ||
              this.arch.isZeroRegister(base)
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
    const reads = new Set<string>();
    this.collectReadNames(rest, reads);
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
        const write = n instanceof VariableDeclNode
          ? { name: n.name, value: n.initializer }
          : n instanceof AssignmentNode && n.target instanceof VarRefExpr
          ? { name: n.target.name, value: n.value }
          : undefined;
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
        const n = list[i];
        const name = n instanceof VariableDeclNode
          ? n.name
          : n instanceof AssignmentNode && n.target instanceof VarRefExpr
          ? n.target.name
          : undefined;
        if (
          name && seeds.has(name) && !reads.has(name) &&
          !containsObservableEffect(
            n instanceof VariableDeclNode
              ? n.initializer
              : (n as AssignmentNode).value,
          )
        ) list.splice(i, 1);
      }
    });
  }

  /**
   * Remove standalone reference-counting and exclusivity runtime calls
   * (Swift ARC, ObjC retain/release): memory management the source never
   * spelled. Skipped when pdqe.elide.arc=false.
   */
  removeRuntimeNoiseCalls(stmts: AstNode[]): void {
    if (this.preserveMachineState) return;
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt.kind !== AstKind.ExprStmt) continue;
        const expr = (stmt as ExprStmtNode).expr as CallExpr;
        if (!expr || expr.kind !== AstKind.Call) continue;
        if (expr.callee) continue;
        const name = String(expr.func || "");
        if (RUNTIME_NOISE_CLASSIFIERS.some((classify) => classify(name))) {
          // The runtime call is noise, but a call producing its operand is
          // not: keep it as the statement that defines the result register.
          const producers = expr.args.filter((arg) =>
            someAst(arg, (node) => node instanceof CallExpr)
          );
          if (producers.length === 0) list.splice(i, 1);
          else if (producers.length === 1 && producers[0] instanceof CallExpr) {
            list[i] = new ExprStmtNode(stmt.addrRange, producers[0]);
          }
        }
      }
    });
  }

  /**
   * Remove redundant x0/w0 assignment immediately before call if arg is same
   */
  removeRedundantArgAssignments(stmts: AstNode[]): void {
    if (this.preserveMachineState) return;
    for (let i = 1; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as CallExpr;
        if (containsStateBarrier(ce)) continue;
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
            if (
              this.arch.isReturnRegister(pname) &&
              prev.value instanceof ConstExpr
            ) {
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
    if (this.preserveMachineState) return;
    for (let i = 0; i < stmts.length - 1; i++) {
      const cur = stmts[i];
      const nxt = stmts[i + 1];
      if (containsStateBarrier(nxt)) continue;
      if (cur.kind === AstKind.Assignment && nxt.kind === AstKind.ExprStmt) {
        const a = cur as AssignmentNode;
        if (
          a.target instanceof VarRefExpr &&
          (a.target as VarRefExpr).name.match(/^x\d+|^w\d+/)
        ) {
          const tname = (a.target as VarRefExpr).name;
          if (
            this.arch.isReturnRegister(tname) && a.value instanceof ConstExpr
          ) {
            // When the call still spells the register in its arguments
            // (path-dependent argument kept as a register), this
            // assignment is its reaching definition — keep it.
            const reads = new Set<string>();
            this.collectReadNames(nxt, reads);
            const aliases = this.arch.aliasesOf(tname);
            if (Array.from(aliases).some((alias) => reads.has(alias))) {
              continue;
            }
            stmts.splice(i, 1);
            i--;
          }
        }
      }
    }
  }

  /**
   * Remove pure identity self-assignments (`x = x;`) anywhere in the tree,
   * including nested blocks such as try/catch bodies. A plain variable
   * assigned to itself is a no-op the source never wrote; it survives dead-
   * code removal because the name is genuinely read elsewhere. Restricted to
   * `VarRef = VarRef` of the same name so a store through a pointer or a
   * width-changing conversion is never touched.
   */
  removeSelfAssignments(stmts: AstNode[]): void {
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt.kind !== AstKind.Assignment) continue;
        const assignment = stmt as AssignmentNode;
        if (
          assignment.target.kind === AstKind.VarRef &&
          assignment.value?.kind === AstKind.VarRef &&
          (assignment.target as VarRefExpr).name ===
            (assignment.value as VarRefExpr).name
        ) {
          list.splice(i, 1);
        }
      }
    });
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
                  r.expr = value as any;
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
          if (!r.expr) this.markSyntheticReturnZero(r);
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
    const reads = [...variableReadNames(value)].filter((name) =>
      this.arch.sameRegister(name, register)
    );
    if (reads.length === 0) return undefined;
    let result: AstNode = value;
    for (const name of reads) {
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
      const reads = new Set<string>();
      this.collectReadNames(stmts[k], reads);
      if (Array.from(aliases).some((alias) => reads.has(alias))) return true;
    }
    return false;
  }

  private markSyntheticReturnZero(node: ReturnNode): void {
    node.expr = new ConstExpr([0, 0], 0 as any);
    node.annotation = "synthetic low-confidence default return";
    (node as any).synthetic = true;
    (node as any).confidence = "low";
    (node as any).provenance = ["synthetic-default-return"];
  }

  foldReturnRegisterUses(
    stmts: AstNode[],
    gotoTargets: number[] = this.collectGotoTargets(stmts),
  ): void {
    for (const stmt of stmts) {
      if (stmt instanceof IfNode) {
        this.foldReturnRegisterUses(stmt.thenBlock.statements, gotoTargets);
        if (stmt.elseBlock) {
          this.foldReturnRegisterUses(stmt.elseBlock.statements, gotoTargets);
        }
      } else if (stmt instanceof LoopNode) {
        this.foldReturnRegisterUses(stmt.body.statements, gotoTargets);
      } else if (stmt instanceof SwitchNode) {
        for (const switchCase of stmt.cases) {
          this.foldReturnRegisterUses(switchCase.body.statements, gotoTargets);
        }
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
      if (uses > 1) {
        this.anchorCallResult(stmts, producer.index, producer.call);
      } else if (uses === 1) {
        r.expr = this.replaceReturnAliasesWithCall(
          r.expr,
          aliases,
          producer.call,
        ) as any;
      }
    }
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
          this.countAliasReads(next, aliases) > 0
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
          if (this.readCountBeforeOverwrite(stmts, j + 1, targetName) > 1) {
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
          ) as any;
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
          ) as any;
          folded = true;
          break;
        }

        // Moving the call past a write to one of its inputs would evaluate
        // the arguments with the new value.
        if (targetName && this.writesAnyName(targetName, argumentReads)) break;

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
    const live = new Set(liveOut);
    for (let index = start; index < stmts.length; index++) {
      const kind = stmts[index].kind;
      if (kind !== AstKind.Goto && kind !== AstKind.Label) continue;
      for (const name of this.continuationRoots) live.add(name);
      return live;
    }
    const kill = (target: string) => {
      live.delete(target);
      if (!live.size || !this.arch.isRegister(target)) return;
      const width = this.arch.registerBitWidth(target);
      for (const name of this.arch.aliasesOf(target)) {
        if (
          live.has(name) && this.arch.isRegister(name) &&
          (width >= this.arch.registerBitWidth(name) ||
            this.arch.registerWriteDefines(target, name))
        ) live.delete(name);
      }
    };
    for (let index = stmts.length - 1; index >= start; index--) {
      const stmt = stmts[index];
      if (stmt instanceof IfNode) {
        const yes = this.continuationReads(stmt.thenBlock.statements, live);
        const no = this.continuationReads(
          stmt.elseBlock?.statements ?? [],
          live,
        );
        live.clear();
        for (const name of [...yes, ...no]) live.add(name);
        this.collectReadNames(stmt.condition, live);
        continue;
      }
      if (stmt instanceof BlockNode) {
        const before = this.continuationReads(stmt.statements, live);
        live.clear();
        for (const name of before) live.add(name);
        continue;
      }
      if (stmt instanceof TryNode) {
        const after = this.continuationReads(
          stmt.finallyBlock?.statements ?? [],
          live,
        );
        const before = this.continuationReads(stmt.tryBlock.statements, after);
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
            ) before.add(name);
          }
        }
        live.clear();
        for (const name of before) live.add(name);
        continue;
      }
      if (childStatementLists(stmt).length) {
        this.collectReadNames(stmt, live);
        continue;
      }
      if (stmt instanceof ReturnNode || stmt.kind === AstKind.Throw) {
        live.clear();
      }
      const target =
        stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr
          ? stmt.target.name
          : stmt instanceof VariableDeclNode
          ? stmt.name
          : undefined;
      if (target) kill(target);
      const value = stmt instanceof AssignmentNode
        ? stmt.value
        : stmt instanceof VariableDeclNode
        ? stmt.initializer
        : stmt instanceof ExprStmtNode
        ? stmt.expr
        : stmt instanceof ReturnNode
        ? stmt.expr
        : undefined;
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
        if (storage) kill(storage);
      }
      this.collectReadNames(stmt, live);
    }
    return live;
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
    const usedNames = this.collectNames(stmts);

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
          const type = this.charPtrType();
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
    walkAst(stmts, (node) => {
      if (node instanceof VariableDeclNode || node instanceof VarRefExpr) {
        names.add(node.name);
      }
    });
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
    for (const alias of this.arch.aliasesOf(name)) aliases.add(alias);
  }

  private callResultStorage(call: CallExpr): string | undefined {
    return call.returnStorage ?? this.arch.returnStorageForType(call.typeInfo);
  }

  private callResultAliases(call: CallExpr): Set<string> {
    const storage = this.callResultStorage(call);
    return new Set(storage ? this.arch.returnStorageAliases(storage) : []);
  }

  private readCountBeforeOverwrite(
    stmts: AstNode[],
    start: number,
    name: string,
  ): number {
    const aliases = this.arch.aliasesOf(name);
    let reads = 0;
    for (let index = start; index < stmts.length; index++) {
      const stmt = stmts[index];
      if (containsObservableEffect(stmt) || this.isControlBoundary(stmt)) break;
      reads += this.countAliasReads(stmt, aliases);
      const target = stmt instanceof AssignmentNode &&
          stmt.target instanceof VarRefExpr
        ? stmt.target.name
        : stmt instanceof VariableDeclNode
        ? stmt.name
        : undefined;
      if (
        target &&
        Array.from(aliases).some((alias) =>
          this.arch.sameRegister(alias, target)
        )
      ) {
        break;
      }
    }
    return reads;
  }

  private countAliasReads(
    node: AstNode | undefined,
    aliases: Set<string>,
  ): number {
    if (!node) return 0;
    if (node instanceof VarRefExpr) return aliases.has(node.name) ? 1 : 0;
    if (node instanceof AssignmentNode) {
      return this.countAliasReads(node.value, aliases) +
        (node.target instanceof MemExpr
          ? this.countAliasReads(node.target, aliases)
          : 0);
    }
    if (node instanceof VariableDeclNode) {
      return this.countAliasReads(node.initializer, aliases);
    }
    return astChildren(node).reduce(
      (count, child) => count + this.countAliasReads(child, aliases),
      0,
    );
  }

  private aliasReadCount(
    stmts: AstNode[],
    start: number,
    aliases: Set<string>,
  ): number {
    let reads = 0;
    for (let index = start; index < stmts.length; index++) {
      const stmt = stmts[index];
      if (index > start && this.isJoinTarget(stmt)) {
        // Reads past a join see this definition too; never fold into one.
        const live = this.continuationReads(stmts, new Set(), index);
        if ([...aliases].some((alias) => live.has(alias))) reads++;
        break;
      }
      if (
        index > start &&
        (containsObservableEffect(stmt) || this.isControlBoundary(stmt))
      ) {
        break;
      }
      reads += this.countAliasReads(stmt, aliases);
      const target = stmt instanceof AssignmentNode &&
          stmt.target instanceof VarRefExpr
        ? stmt.target.name
        : stmt instanceof VariableDeclNode
        ? stmt.name
        : undefined;
      if (
        target &&
        Array.from(aliases).some((alias) =>
          this.arch.sameRegister(alias, target)
        )
      ) {
        break;
      }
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
      if (key === "integer" || key === "address") continue;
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
            const target = this.declOrAssignTarget(candidate);
            return !!target &&
              Array.from(aliases).some((alias) =>
                this.arch.sameRegister(alias, target)
              );
          });
          return overwritten ? undefined : { call, index: j };
        }
      }

      // Do not associate a return with a call from another side-effect or
      // control-flow region.  A standalone call above is handled before this
      // boundary check and is therefore always the nearest producer.
      if (
        containsObservableEffect(prev) || this.isControlBoundary(prev) ||
        prev.kind === AstKind.Break || prev.kind === AstKind.Continue
      ) {
        break;
      }
    }
    return undefined;
  }

  /** Every goto target address in the statement tree. */
  private collectGotoTargets(stmts: AstNode[]): number[] {
    const targets: number[] = [];
    forEachStatementList(stmts, (list) => {
      for (const stmt of list) {
        const target = (stmt as any).target;
        if (stmt.kind === AstKind.Goto && typeof target === "number") {
          targets.push(target);
        }
      }
    });
    return targets;
  }

  removeCallsConsumedByReturn(stmts: AstNode[]): void {
    for (const stmt of stmts) {
      if (stmt instanceof IfNode) {
        this.removeCallsConsumedByReturn(stmt.thenBlock.statements);
        if (stmt.elseBlock) {
          this.removeCallsConsumedByReturn(stmt.elseBlock.statements);
        }
      } else if (stmt instanceof LoopNode) {
        this.removeCallsConsumedByReturn(stmt.body.statements);
      } else if (stmt instanceof SwitchNode) {
        for (const switchCase of stmt.cases) {
          this.removeCallsConsumedByReturn(switchCase.body.statements);
        }
      }
    }

    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.kind !== AstKind.ExprStmt) continue;

      const expr = (s as ExprStmtNode).expr;
      if (!expr || expr.kind !== AstKind.Call) continue;

      const call = expr as CallExpr;
      if (
        call.callKind === "opaque-effect" || call.callKind === "system-effect"
      ) continue;
      const consumed = stmts.some((candidate, idx) =>
        idx > i && candidate.kind === AstKind.Return &&
        this.exprContainsCallRange((candidate as ReturnNode).expr, call)
      );
      if (consumed) stmts.splice(i, 1);
    }
  }

  removeCallsConsumedByLaterExpressions(stmts: AstNode[]): void {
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
        const call = test.left;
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
            if (
              stmt instanceof AssignmentNode &&
              stmt.target instanceof VarRefExpr &&
              aliases.has(stmt.target.name)
            ) {
              test.left = new VarRefExpr(
                call.addrRange,
                stmt.target.name,
                call.typeInfo,
              );
            } else if (stmt instanceof ExprStmtNode && j === i - 1) {
              // A null check can be followed by a load through the same
              // physical pointer. Keep a definition for that second use.
              let read = false;
              for (let k = i + 1; k < list.length; k++) {
                const next = list[k];
                if (
                  !(next instanceof AssignmentNode) || this.isJoinTarget(next)
                ) break;
                read = this.exprUsesAnyReturnAlias(next.value, aliases);
                if (
                  read || !(next.target instanceof VarRefExpr) ||
                  this.writesAnyName(next.target.name, aliases) ||
                  containsObservableEffect(next) || containsStateBarrier(next)
                ) break;
              }
              if (read) {
                this.anchorCallResult(list, j, producer);
                test.left = new VarRefExpr(
                  call.addrRange,
                  storage,
                  call.typeInfo,
                );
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
        }
      }
    });
    for (let i = stmts.length - 1; i >= 0; i--) {
      const s = stmts[i];
      if (s.kind !== AstKind.ExprStmt) continue;

      const expr = (s as ExprStmtNode).expr;
      if (!expr || expr.kind !== AstKind.Call) continue;

      const call = expr as CallExpr;
      if (
        call.callKind === "opaque-effect" || call.callKind === "system-effect"
      ) continue;
      const consumed = stmts.some((candidate, idx) =>
        idx > i && this.exprContainsCallRange(candidate, call)
      );
      if (consumed) stmts.splice(i, 1);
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
      const reads = new Set<string>();
      for (const stmt of stmts) this.collectReadNames(stmt, reads);

      let removed = false;
      forEachStatementList(stmts, (list) => {
        for (let i = list.length - 1; i >= 0; i--) {
          const stmt = list[i];
          if (stmt.kind !== AstKind.Assignment) continue;
          const assignment = stmt as AssignmentNode;
          const name = this.assignmentTargetName(assignment);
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
   * Remove a pure flag store whose value is overwritten before it is ever read.
   * Scanning FORWARD in the same straight-line statement list, if the first
   * statement that mentions the flag at all is an unconditional top-level
   * redefinition (`f = ...` with f not on the right), the store is dead. Any
   * other first mention — a read, or a conditional/nested reference — leaves it
   * in place, as does a flag with no forward redefinition (possibly live-out).
   *
   * This is sound (local, forward, conservative) and complements
   * removeDeadFlagAssignments: a single genuine flag use elsewhere in a large
   * function no longer keeps every intermediate flag store alive.
   */
  removeOverwrittenFlagStores(
    stmts: AstNode[],
    isFlagRegister: (name: string) => boolean,
  ): void {
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt.kind !== AstKind.Assignment) continue;
        const assignment = stmt as AssignmentNode;
        const name = this.assignmentTargetName(assignment);
        if (!name || !isFlagRegister(name)) continue;
        if (containsObservableEffect(assignment.value)) continue;
        // A self-referential store (`f = f | x`) reads the flag: keep it.
        const selfReads = new Set<string>();
        this.collectReadNames(assignment.value, selfReads);
        if (selfReads.has(name)) continue;

        let dead = false;
        for (let j = i + 1; j < list.length; j++) {
          const nxt = list[j];
          const reads = new Set<string>();
          this.collectReadNames(nxt, reads);
          const topLevelWrite = nxt.kind === AstKind.Assignment &&
            this.assignmentTargetName(nxt as AssignmentNode) === name;
          if (topLevelWrite && !reads.has(name)) {
            dead = true;
            break;
          }
          // Any other mention of the flag (a read, or a nested/conditional
          // write) means we cannot prove the store dead: stop and keep it.
          if (containsStateBarrier(nxt) || this.nodeMentionsName(nxt, name)) {
            break;
          }
        }
        if (dead) list.splice(i, 1);
      }
    });
  }

  /**
   * Drop a register store that the next straight-line write of the same
   * register replaces before any read: `adrp x8, page` leaves
   * `x8 = &page_symbol` behind once `ldr x8, [x8, off]` resolved its absolute
   * address. Only plain statements may sit in between; any control flow,
   * call or mention of the register keeps the store.
   */
  removeOverwrittenRegisterStores(
    stmts: AstNode[],
    isRegister: (name: string) => boolean,
  ): void {
    if (this.preserveMachineState) return;
    const plain = (node: AstNode) =>
      (node.kind === AstKind.Assignment ||
        node.kind === AstKind.VariableDecl) &&
      !containsObservableEffect(node) && !containsStateBarrier(node);
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        let name: string | undefined;
        let value: AstNode | undefined;
        if (stmt.kind === AstKind.Assignment) {
          name = this.assignmentTargetName(stmt as AssignmentNode);
          value = (stmt as AssignmentNode).value;
        } else if (stmt.kind === AstKind.VariableDecl) {
          name = (stmt as VariableDeclNode).name;
          value = (stmt as VariableDeclNode).initializer;
        }
        if (!name || !value || !isRegister(name)) continue;
        if (containsObservableEffect(value) || containsStateBarrier(value)) {
          continue;
        }
        for (let j = i + 1; j < list.length; j++) {
          const next = list[j];
          if (
            next.kind === AstKind.Assignment &&
            this.assignmentTargetName(next as AssignmentNode) === name
          ) {
            const reads = new Set<string>();
            this.collectReadNames(next, reads);
            if (reads.has(name)) break;
            if (stmt.kind === AstKind.Assignment) list.splice(i, 1);
            else (stmt as VariableDeclNode).initializer = undefined;
            break;
          }
          if (!plain(next) || this.nodeMentionsName(next, name)) break;
        }
      }
    });
  }

  /** True when `name` appears as a VarRef anywhere in the subtree. */
  private nodeMentionsName(node: AstNode | undefined, name: string): boolean {
    return someAst(
      node,
      (child) => child instanceof VarRefExpr && child.name === name,
    );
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
    const written = new Set<string>();
    forEachStatementList(stmts, (list) => {
      for (const stmt of list) {
        if (stmt.kind === AstKind.Assignment) {
          const name = this.assignmentTargetName(stmt as AssignmentNode);
          if (name) written.add(name);
        } else if (stmt.kind === AstKind.VariableDecl) {
          const decl = stmt as VariableDeclNode;
          if (decl.initializer) written.add(decl.name);
        }
      }
    });

    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt.kind !== AstKind.Assignment) continue;
        // A load in the middle of a loop/body is an ordinary use of a local,
        // even when the local is populated indirectly (for example through
        // `sscanf(&local, ...)`). Only consider the trailing assignment run
        // immediately before a return as an epilogue restore; statements
        // laid out after that return belong to other paths.
        const ret = list.findIndex((candidate, idx) =>
          idx > i && candidate.kind === AstKind.Return
        );
        if (
          ret < 0 ||
          list.slice(i + 1, ret).some((candidate) =>
            candidate.kind !== AstKind.Assignment
          )
        ) {
          continue;
        }
        const assignment = stmt as AssignmentNode;
        const target = this.assignmentTargetName(assignment);
        if (!target || !this.isRegisterName(target)) continue;
        // `pop rbx` lifts to a load from the stack top; before a return it
        // restores a callee-saved register the caller owns.
        if (
          assignment.value instanceof MemExpr &&
          this.isStackTopAddress(assignment.value.expr) &&
          this.arch.isPreservedAcrossCalls(target)
        ) {
          list.splice(i, 1);
          continue;
        }
        if (!(assignment.value instanceof VarRefExpr)) continue;
        const source = assignment.value.name;
        if (!isSlotName(source) || written.has(source)) continue;
        list.splice(i, 1);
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
   * Argument registers are clobbered by the call itself, so the assignment is
   * dead once the call carries a recovered argument for that slot and no
   * statement in between reads the register.
   */
  removeCallConsumedArgAssignments(
    stmts: AstNode[],
    argumentIndex: (name: string) => number,
  ): void {
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt.kind !== AstKind.Assignment) continue;
        const assignment = stmt as AssignmentNode;
        if ((assignment as any).cilIndirectStore === true) continue;
        if (assignment.target.kind === AstKind.Deref) continue;
        const name = this.assignmentTargetName(assignment);
        if (!name) continue;
        const argIdx = argumentIndex(name);
        if (argIdx < 0) continue;
        if (containsObservableEffect(assignment.value)) continue;
        if (this.consumedByFollowingCall(list, i + 1, name, argIdx)) {
          list.splice(i, 1);
        }
      }
    });
  }

  /**
   * True when a later statement still reads the register before any
   * rewrite: a call that kept a path-dependent argument as a raw register
   * (e.g. `puts(x0)` after branch arms assigned x0) must keep its
   * reaching assignments alive.
   */
  private registerReadBeforeRewrite(
    stmts: AstNode[],
    start: number,
    name: string,
  ): boolean {
    if (someAst(stmts.slice(start), (node) => node.kind === AstKind.Goto)) {
      return this.isReadBeforeOverwrite(stmts, start, name);
    }
    const aliases = this.arch.aliasesOf(name);
    const visited = new Set<number>();
    for (let j = start; j < stmts.length; j++) {
      if (visited.has(j)) return false;
      visited.add(j);
      const stmt = stmts[j];
      // An unconditional goto transfers control: statements after it in
      // layout belong to OTHER paths, so follow the jump instead of
      // misreading a sibling arm's assignment as a rewrite.
      if (stmt.kind === AstKind.Goto) {
        const target = (stmt as any).target;
        if (typeof target !== "number") return false;
        const idx = stmts.findIndex(
          (s) =>
            typeof s.addrRange?.[0] === "number" && s.addrRange[0] >= target,
        );
        if (idx < 0) return false;
        j = idx - 1;
        continue;
      }
      // A call spelling the register counts whether it is standalone or its
      // result has already been folded into an assignment/declaration.
      if (containsObservableEffect(stmt)) {
        const reads = new Set<string>();
        this.collectReadNames(stmt, reads);
        if (Array.from(aliases).some((alias) => reads.has(alias))) {
          return true;
        }
      }
      if (stmt.kind === AstKind.Assignment) {
        // A self-update (reg = reg + v, e.g. an accumulator seeded by
        // this assignment) READS the value before rewriting it. Prologue
        // registers (sp/bp adjustments) are exempt — those genuinely are
        // dead setup being removed here. The return register is not: x86
        // uses rax as an ordinary scratch register (`rax = slot; rdx =
        // *(rax + 8)`).
        if (
          !this.arch.isStackBase(name) && !this.arch.isLinkRegister(name) &&
          !this.arch.isProgramCounter(name)
        ) {
          const valueReads = new Set<string>();
          this.collectReadNames((stmt as AssignmentNode).value, valueReads);
          // A store's address reads the register too (`*(rax + 4) = edx`).
          const storeTarget = (stmt as AssignmentNode).target;
          if (storeTarget instanceof MemExpr) {
            this.collectReadNames(storeTarget.expr, valueReads);
          }
          if (Array.from(aliases).some((alias) => valueReads.has(alias))) {
            return true;
          }
        }
        const target = this.assignmentTargetName(stmt as AssignmentNode);
        if (target && aliases.has(target)) return false;
      }
      // A bare `return` whose value is resolved later (fixReturnExpression)
      // consumes the return register; dropping its definition here would
      // leave an older, wrong one to be picked up.
      if (
        stmt.kind === AstKind.Return && !(stmt as ReturnNode).expr &&
        !this.returnsVoid && this.arch.isReturnRegister(name)
      ) {
        return true;
      }
      // Returns, throws, and non-call expression statements are ordinary
      // register consumers too. In particular, keep a final source-level
      // transform such as `r0 = r0.value; return r0`; looking only at calls
      // and control-flow nodes would discard the transform as epilogue noise.
      if (stmt.kind !== AstKind.Assignment) {
        const reads = new Set<string>();
        this.collectReadNames(stmt, reads);
        if (Array.from(aliases).some((alias) => reads.has(alias))) {
          return true;
        }
      }
      // A control-flow statement (if/loop/switch) may read on any of its
      // paths; conservatively keep the definition alive.
      if (
        stmt.kind === AstKind.If || stmt.kind === AstKind.Loop ||
        stmt.kind === AstKind.Switch || stmt.kind === AstKind.Try
      ) {
        const reads = new Set<string>();
        this.collectReadNames(stmt, reads);
        if (Array.from(aliases).some((alias) => reads.has(alias))) {
          return true;
        }
      }
    }
    return false;
  }

  private consumedByFollowingCall(
    list: AstNode[],
    start: number,
    name: string,
    argIdx: number,
  ): boolean {
    const aliases = this.arch.aliasesOf(name);

    for (let j = start; j < list.length; j++) {
      const stmt = list[j];
      if (stmt.kind === AstKind.ExprStmt) {
        const expr = (stmt as ExprStmtNode).expr;
        if (!expr || expr.kind !== AstKind.Call) return false;
        const call = expr as CallExpr;
        const reads = new Set<string>();
        this.collectReadNames(call, reads);
        // If the call still spells the register in its args, it is the use.
        if (Array.from(aliases).some((a) => reads.has(a))) return false;
        // Only treat the setup as consumed when the fact recovered a value
        // for this argument slot.
        const slot = call.argumentStorage
          ? call.argumentStorage.findIndex((reg) =>
            this.arch.sameRegister(reg, name)
          )
          : argIdx;
        return slot >= 0 && call.args.length > slot;
      }
      if (stmt.kind === AstKind.Assignment) {
        const reads = new Set<string>();
        this.collectReadNames(stmt, reads);
        if (Array.from(aliases).some((a) => reads.has(a))) return false;
        const targetName = this.assignmentTargetName(stmt as AssignmentNode);
        if (targetName && aliases.has(targetName)) return false;
        continue;
      }
      // Control flow or anything else: stay conservative.
      return false;
    }
    return false;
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
        if ((assignment as any).cilIndirectStore === true) continue;
        if (containsObservableEffect(assignment.value)) continue;
        const name = this.assignmentTargetName(assignment);
        if (name && this.registerReadBeforeRewrite(list, i + 1, name)) {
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
    const scopeReads = new Set<string>();
    this.collectReadNames(stmts, scopeReads);
    const live = new Set<string>();
    const readsBelow = new Set<string>();
    const out: AstNode[] = [];

    for (let i = stmts.length - 1; i >= 0; i--) {
      const stmt = stmts[i];
      this.removeDeadAddressBaseAssignmentsInNested(stmt, scopeReads);

      if (stmt.kind === AstKind.Assignment) {
        const assignment = stmt as AssignmentNode;
        const target = this.assignmentTargetName(assignment);
        if (
          this.shouldKeepAssignment(assignment, live) ||
          (hasGotos && target &&
            this.isReadBeforeOverwrite(retained, i + 1, target))
        ) {
          this.recordAssignmentLiveness(assignment, live);
          out.push(stmt);
        } else {
          retained.splice(i, 1);
        }
        this.collectReadNames(stmt, readsBelow);
        continue;
      }

      if (this.isMeaningfulStatement(stmt)) {
        // A control-flow statement is a branch/merge boundary: a kill
        // performed by a later assignment only holds on ITS path, so
        // registers read anywhere below may still be live on the paths
        // joining here.
        if (stmt.kind !== AstKind.ExprStmt) {
          for (const name of readsBelow) live.add(name);
        }
        this.collectReadNames(stmt, live);
        out.push(stmt);
      }
      this.collectReadNames(stmt, readsBelow);
    }

    return out.reverse();
  }

  private removeDeadAddressBaseAssignmentsInNested(
    stmt: AstNode,
    scopeReads: Set<string>,
  ): void {
    if (stmt.kind === AstKind.If) {
      const node = stmt as IfNode;
      this.removeDeadAddressBaseAssignments(
        node.thenBlock.statements,
        scopeReads,
      );
      if (node.elseBlock) {
        this.removeDeadAddressBaseAssignments(
          node.elseBlock.statements,
          scopeReads,
        );
      }
      return;
    }

    if (stmt.kind === AstKind.Loop) {
      const node = stmt as LoopNode;
      this.removeDeadAddressBaseAssignments(node.body.statements, scopeReads);
      return;
    }

    if (stmt.kind === AstKind.Switch) {
      const node = stmt as SwitchNode;
      for (const caseNode of node.cases) {
        this.removeDeadAddressBaseAssignments(
          caseNode.body.statements,
          scopeReads,
        );
      }
      return;
    }

    if (stmt.kind === AstKind.Try) {
      const node = stmt as TryNode;
      this.removeDeadAddressBaseAssignments(
        node.tryBlock.statements,
        scopeReads,
      );
      if (node.catchBlock) {
        this.removeDeadAddressBaseAssignments(
          node.catchBlock.statements,
          scopeReads,
        );
      }
      if (node.finallyBlock) {
        this.removeDeadAddressBaseAssignments(
          node.finallyBlock.statements,
          scopeReads,
        );
      }
    }
  }

  private removeDeadAddressBaseAssignments(
    stmts: AstNode[],
    scopeReads: Set<string>,
  ): void {
    for (let i = 0; i < stmts.length; i++) {
      this.removeDeadAddressBaseAssignmentsInNested(stmts[i], scopeReads);
      const stmt = stmts[i];
      if (stmt.kind !== AstKind.Assignment) continue;
      const assignment = stmt as AssignmentNode;
      const targetName = this.assignmentTargetName(assignment);
      if (!targetName || !this.isRegisterName(targetName)) continue;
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

  private buildStatementPaths(stmts: AstNode[]): StatementPaths {
    // Model the supported structured branches explicitly. Merely seeing a
    // backward edge does not make every register live: its destination may
    // overwrite the register, or return without reading it.
    const edges = new Map<AstNode, (AstNode | undefined)[]>();
    const targets = new Map<number, AstNode>();
    const registerTargets = (list: AstNode[]): void => {
      for (const stmt of list) {
        if (!targets.has(stmt.addrRange[0])) {
          targets.set(stmt.addrRange[0], stmt);
        }
        if (stmt instanceof IfNode) {
          registerTargets(stmt.thenBlock.statements);
          if (stmt.elseBlock) registerTargets(stmt.elseBlock.statements);
        } else if (stmt.kind === AstKind.Block) {
          registerTargets((stmt as any).statements);
        }
      }
    };
    registerTargets(stmts);
    const addressed = [...targets.values()].filter((node) =>
      node.addrRange[0] > 0
    );
    const firstAddress = Math.min(
      ...addressed.map((node) => node.addrRange[0]),
    );
    const endAddress = Math.max(...addressed.map((node) => node.addrRange[1]));
    const resolveTarget = (target: number): AstNode | undefined => {
      const exact = targets.get(target);
      if (exact) return exact;
      if (target < firstAddress || target >= endAddress) return undefined;
      // Calls and ABI setup can consume the instruction at the branch
      // destination. A gap continues at the nearest retained statement, as
      // label placement does. Entering the middle of a retained expression
      // cannot be modeled safely.
      if (
        addressed.some((node) =>
          !(node instanceof IfNode) && node.kind !== AstKind.Block &&
          node.addrRange[0] < target && target < node.addrRange[1]
        )
      ) return undefined;
      let next: AstNode | undefined;
      for (const node of addressed) {
        if (
          node.addrRange[0] > target &&
          (!next || node.addrRange[0] < next.addrRange[0])
        ) next = node;
      }
      return next;
    };
    const connect = (
      list: AstNode[],
      continuation?: AstNode,
    ): AstNode | undefined => {
      let next = continuation;
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        if (stmt instanceof IfNode) {
          edges.set(stmt, [
            connect(stmt.thenBlock.statements, next),
            stmt.elseBlock ? connect(stmt.elseBlock.statements, next) : next,
          ]);
        } else if (stmt.kind === AstKind.Block) {
          edges.set(stmt, [connect((stmt as any).statements, next)]);
        } else {
          edges.set(stmt, [next]);
        }
        next = stmt;
      }
      return next;
    };
    connect(stmts);
    return { edges, resolveTarget };
  }

  private isReadBeforeOverwrite(
    stmts: AstNode[],
    start: number,
    name: string,
    scopeReads?: Set<string>,
  ): boolean {
    const aliases = this.arch.overlappingRegisters(name);
    const scopeReadsView = scopeReads !== undefined &&
      [...aliases].some((alias) => scopeReads.has(alias));
    const pending: (AstNode | undefined)[] = [stmts[start]];
    const visited = new Set<AstNode>();
    let paths: StatementPaths | undefined;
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
      const reads = new Set<string>();
      this.collectReadNames(
        stmt instanceof IfNode
          ? stmt.condition
          : stmt.kind === AstKind.Block
          ? undefined
          : stmt,
        reads,
      );
      if ([...reads].some((read) => aliases.has(read))) return true;
      if (
        stmt.kind === AstKind.Assignment &&
        this.arch.registerWriteDefines(
          this.assignmentTargetName(stmt as AssignmentNode) || "",
          name,
        )
      ) continue;
      if (stmt.kind === AstKind.Goto) {
        paths ??= this.buildStatementPaths(stmts);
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
        paths ??= this.buildStatementPaths(stmts);
        pending.push(...(paths.edges.get(stmt) ?? []));
      }
    }
    return false;
  }

  private shouldKeepAssignment(
    assignment: AssignmentNode,
    live: Set<string>,
  ): boolean {
    if ((assignment as any).cilIndirectStore === true) return true;
    if (containsObservableEffect(assignment.value)) return true;
    // Assigning through any source-level lvalue has an observable effect.
    // Besides raw dereferences this includes object fields, properties and
    // array elements recovered from managed bytecode.
    if (assignment.target.kind !== AstKind.VarRef) return true;
    const targetName = this.assignmentTargetName(assignment);
    if (!targetName) return false;
    if (live.has(targetName)) return true;
    // Width aliases of the same storage (e.g. w8/x8, eax/rax) keep the
    // defining assignment live.
    return Array.from(this.arch.aliasesOf(targetName)).some((alias) =>
      alias !== targetName && live.has(alias)
    );
  }

  private recordAssignmentLiveness(
    assignment: AssignmentNode,
    live: Set<string>,
  ): void {
    const targetName = this.assignmentTargetName(assignment);
    if (targetName) {
      for (const alias of this.arch.aliasesOf(targetName)) live.delete(alias);
    }

    if (assignment.target.kind !== AstKind.VarRef) {
      this.collectReadNames(assignment.target, live);
    }
    this.collectReadNames(assignment.value, live);
  }

  private assignmentTargetName(assignment: AssignmentNode): string | undefined {
    return assignment.target instanceof VarRefExpr
      ? assignment.target.name
      : undefined;
  }

  private isRegisterName(name: string): boolean {
    return this.arch.isRegister(name);
  }

  private isMeaningfulStatement(stmt: AstNode): boolean {
    if (stmt.kind === AstKind.ExprStmt) {
      const expr = (stmt as ExprStmtNode).expr;
      return !!expr && expr.kind === AstKind.Call;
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
    const targets: number[] = [];
    walkAst(stmts, (node) => {
      if (node.kind === AstKind.Goto) targets.push((node as any).target);
    });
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
          [load, update, store].some((node) => (node as any).cilIndirectStore)
        ) continue;
        const name = load.target.name;
        const aliases = this.arch.overlappingRegisters(name);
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
          this.assignmentTargetName(update) !== name ||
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
            this.arch.registerWriteDefines(next.target.name, name)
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
        if (
          stmt.kind === AstKind.Assignment &&
          (stmt as AssignmentNode).target.kind === AstKind.VarRef &&
          (stmt as any).cilIndirectStore !== true
        ) {
          const assignment = stmt as AssignmentNode;
          const name = (assignment.target as VarRefExpr).name;
          const value = assignment.value;
          const isLive = this.isReadUnderAnyAlias(name, live);
          const hasEffect = containsObservableEffect(value) ||
            !this.isRemovableDeadValue(value, name);
          if (!isLive && !hasEffect) {
            list.splice(i, 1);
            continue;
          }

          const aliases = this.isRegisterName(name)
            ? this.arch.aliasesOf(name)
            : new Set([name]);
          for (const alias of aliases) live.delete(alias);
          this.collectReadNames(value, live);
          continue;
        }
        this.collectReadNames(stmt, live);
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
      const isDecl = stmt.kind === AstKind.VariableDecl;
      const isAssign = stmt.kind === AstKind.Assignment;
      const target = this.declOrAssignTarget(stmt);
      const value = isDecl
        ? (stmt as VariableDeclNode).initializer
        : isAssign
        ? (stmt as AssignmentNode).value
        : undefined;
      const markDefined = () => {
        if (!target) return;
        for (
          const alias of this.isRegisterName(target)
            ? this.arch.aliasesOf(target)
            : [target]
        ) {
          defined.add(alias);
        }
      };

      const storeThroughPointer = isAssign &&
        (stmt as AssignmentNode).target.kind !== AstKind.VarRef;
      if (
        !target || !value || storeThroughPointer ||
        this.isReadUnderAnyAlias(target, reads) ||
        containsObservableEffect(value)
      ) {
        if (value !== undefined) markDefined();
        continue;
      }

      const rnames = new Set<string>();
      this.collectReadNames(value, rnames);
      rnames.delete(target);
      const usesUndefinedRegister = Array.from(rnames).some((n) =>
        this.isRegisterName(n) && !defined.has(n) &&
        !this.arch.isPrologueOrSpecialRegister(n)
      );
      if (usesUndefinedRegister) {
        stmts.splice(i, 1);
        i--;
        continue;
      }
      markDefined();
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
        if (stmt.kind === AstKind.Assignment) {
          const a = stmt as AssignmentNode;
          const self = a.target.kind === AstKind.VarRef
            ? (a.target as VarRefExpr).name
            : undefined;
          const here = new Set<string>();
          this.collectReadNames(a.value, here);
          if (a.target.kind !== AstKind.VarRef) {
            this.collectReadNames(a.target, here);
          }
          const consumesPriorTarget = containsObservableEffect(a.value);
          for (const n of here) {
            if (n !== self || consumesPriorTarget) reads.add(n);
          }
          continue;
        }
        // Non-assignment statement reads count fully (but do not recurse
        // into nested lists here — forEachStatementList already does).
        const here = new Set<string>();
        this.collectShallowReads(stmt, here);
        for (const n of here) reads.add(n);
      }
    });
    return reads;
  }

  /** Reads of a statement, not descending into nested statement lists. */
  private collectShallowReads(node: AstNode, out: Set<string>): void {
    // forEachStatementList visits the bodies, but selectors and pattern
    // guards are evaluated outside those lists.
    if (node instanceof SwitchNode) {
      this.collectReadNames(node.expr, out);
      for (const arm of node.cases) {
        this.collectReadNames(arm.whereCondition, out);
      }
    } else if (node instanceof LoopNode) {
      this.collectReadNames(node.init, out);
      this.collectReadNames(node.condition, out);
      this.collectReadNames(node.iter, out);
      this.collectReadNames(node.iterable, out);
    } else if (node instanceof IfNode) {
      this.collectReadNames(node.condition, out);
    } else if (!(node instanceof TryNode)) {
      this.collectReadNames(node, out);
    }
  }

  /**
   * Collapse callee-saved spill/restore temporaries: a slot written ONCE
   * from a register (`slot = R1`) and read ONLY to restore a register
   * (`R2 = slot`) becomes a direct `R2 = R1`, with the spill dropped, and
   * an identity (`x = x`) is removed. Flattens `var_20h = self; x20 =
   * var_20h` prologue/epilogue noise so the register keeps its value.
   */
  private collapseSpillRestores(stmts: AstNode[]): void {
    const reads = new Map<string, number>();
    const writes = new Map<string, number>();
    const bump = (m: Map<string, number>, k: string) =>
      m.set(k, (m.get(k) || 0) + 1);
    forEachStatementList(stmts, (list) => {
      for (const stmt of list) {
        const rd = new Set<string>();
        this.collectReadNames(stmt, rd);
        for (const n of rd) bump(reads, n);
        // A bare (initializer-less) declaration is not a definition.
        if (
          stmt.kind === AstKind.VariableDecl &&
          !(stmt as VariableDeclNode).initializer
        ) {
          continue;
        }
        const t = this.declOrAssignTarget(stmt);
        if (t) bump(writes, t);
      }
    });

    forEachStatementList(stmts, (list) => {
      for (let i = 0; i < list.length; i++) {
        const src = this.simpleCopySource(list[i]);
        if (!src) continue;
        const slot = this.declOrAssignTarget(list[i]);
        if (!slot || writes.get(slot) !== 1 || (reads.get(slot) || 0) !== 1) {
          continue;
        }
        for (let j = i + 1; j < list.length; j++) {
          if (this.simpleCopySource(list[j]) !== slot) {
            // `R2 = R1` is only equivalent while R1 still holds the spilled
            // value: stop at any write to R1, and at calls or join points
            // unless R1 is preserved across calls.
            if (this.clobbersCopySource(list[j], src)) break;
            continue;
          }
          const dst = this.declOrAssignTarget(list[j]);
          if (!dst) break;
          if (dst === src) {
            list.splice(j, 1); // identity restore
          } else {
            this.retargetCopySource(list[j], src);
          }
          list.splice(i, 1);
          i--;
          break;
        }
      }
    });
  }

  /** Whether `stmt` may change the value held by register/variable `name`. */
  private clobbersCopySource(stmt: AstNode, name: string): boolean {
    const preserved = this.arch.isCalleeSavedRegister(name) ||
      !this.arch.isRegister(name);
    return someAst(stmt, (node) => {
      if (!preserved && node.kind === AstKind.Label) return true;
      if (!preserved && node.kind === AstKind.Call) return true;
      return this.declOrAssignTarget(node) === name;
    });
  }

  private declOrAssignTarget(stmt: AstNode): string | undefined {
    if (stmt.kind === AstKind.VariableDecl) {
      return (stmt as VariableDeclNode).name;
    }
    if (stmt.kind === AstKind.Assignment) {
      return this.assignmentTargetName(stmt as AssignmentNode);
    }
    return undefined;
  }

  /** The source variable name of a plain `x = y` copy (decl or assign). */
  private simpleCopySource(stmt: AstNode): string | undefined {
    const value = stmt.kind === AstKind.VariableDecl
      ? (stmt as VariableDeclNode).initializer
      : stmt.kind === AstKind.Assignment
      ? (stmt as AssignmentNode).value
      : undefined;
    return value && value.kind === AstKind.VarRef
      ? (value as VarRefExpr).name
      : undefined;
  }

  private retargetCopySource(stmt: AstNode, name: string): void {
    const ref = new VarRefExpr([0, 0], name);
    if (stmt.kind === AstKind.VariableDecl) {
      (stmt as VariableDeclNode).initializer = ref;
    } else if (stmt.kind === AstKind.Assignment) {
      (stmt as AssignmentNode).value = ref;
    }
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
          !(stmt instanceof AssignmentNode) || (stmt as any).cilIndirectStore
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
        const t = this.declOrAssignTarget(load);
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
          this.assignmentTargetName(inc) !== t ||
          !(update instanceof BinaryExpr) || update.op !== "+" ||
          !((readsTemporary(update.left) && isOne(update.right)) ||
            (isOne(update.left) && readsTemporary(update.right))) ||
          !readsTemporary(store.value) ||
          [load, inc, store].some((node) => (node as any).cilIndirectStore)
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
    const reads = new Set<string>();
    this.collectReadNames(value, reads);
    reads.delete(target);
    // Self-update (x = x + 1) or a constant expression: nothing external.
    return reads.size === 0;
  }

  private removeWriteOnly(stmts: AstNode[], reads: Set<string>): boolean {
    let changed = false;
    forEachStatementList(stmts, (list) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const stmt = list[i];
        const isDecl = stmt.kind === AstKind.VariableDecl;
        const isAssign = stmt.kind === AstKind.Assignment;
        if (!isDecl && !isAssign) continue;
        const name = isDecl
          ? (stmt as VariableDeclNode).name
          : this.assignmentTargetName(stmt as AssignmentNode);
        // Read-liveness is width-agnostic: a narrow def (ldr w8, ...) is live
        // when a wider alias is read (printf(x8)) — same physical register.
        if (!name || this.isReadUnderAnyAlias(name, reads)) continue;
        if (isAssign && (stmt as any).cilIndirectStore === true) continue;
        // A store THROUGH a pointer (deref/index target) has an effect.
        if (
          isAssign && (stmt as AssignmentNode).target.kind !== AstKind.VarRef
        ) {
          continue;
        }
        const value = isDecl
          ? (stmt as VariableDeclNode).initializer
          : (stmt as AssignmentNode).value;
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

  /**
   * True when `name` or any width alias of it (w8/x8) appears in `reads`.
   * Non-register names have no aliases and fall back to a direct lookup.
   */
  private isReadUnderAnyAlias(name: string, reads: Set<string>): boolean {
    if (reads.has(name)) return true;
    if (!this.isRegisterName(name)) return false;
    for (const alias of this.arch.aliasesOf(name)) {
      if (reads.has(alias)) return true;
    }
    return false;
  }

  private collectReadNames(
    node: AstNode | readonly AstNode[] | undefined,
    out: Set<string>,
  ): void {
    if (!node) return;
    let callReads: Set<string> | undefined;
    const names = variableReadNames(node, (call) => {
      if (call.callKind === "opaque-effect" || call.machineClobbers === "all") {
        callReads ??= new Set();
        for (const name of this.arch.getRegisterSizes().keys()) {
          callReads.add(name);
        }
      }
      if (call.callee) return;
      // Legacy indirect calls may still spell their register callee as text.
      for (const token of call.func.match(/[A-Za-z_][A-Za-z_0-9]*/g) ?? []) {
        if (this.arch.isRegister(token)) (callReads ??= new Set()).add(token);
      }
    });
    for (const name of names) out.add(name);
    if (callReads) { for (const name of callReads) out.add(name); }
  }
}
