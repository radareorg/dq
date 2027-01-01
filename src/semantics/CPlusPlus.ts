import { sameAstValue } from "../ast/ValueEquality.ts";
// Source-level cleanup for Itanium/MSVC C++ runtime calls.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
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
  ThrowNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  containsCall,
  containsObservableEffect,
  isPureMachineIntrinsic,
  someAst,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { tlsGuard } from "../structurer/StackProtector.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import {
  normalizeRuntimeSymbolName as normalizedRuntimeName,
} from "./RuntimeSymbol.ts";
import {
  constructorThrowPath,
  recoverCPlusPlusCatch,
} from "./CPlusPlusCatch.ts";
import type { CPlusPlusFunctionFact } from "./CPlusPlusTypes.ts";

import type { Radare2Interface } from "../r2/RadareInterface.ts";

/** Clang can outline a constant ABI argument and a direct runtime tail branch.
 * Resolve both before argument recovery drops the caller's typeinfo setup. */
export function recoverOutlinedExceptions(
  ir: IRFunction,
  r2: Pick<Radare2Interface, "getOpsAt" | "getNameAt">,
) {
  for (const block of ir.basicBlocks.values()) {
    for (const call of block.instructions) {
      const addr = call.callTargetAddr;
      if (
        call.opcode !== IROpcode.Call || !addr || call.conditionalCall ||
        !/^OUTLINED_FUNCTION_\d+$/.test(
          normalizedRuntimeName(call.callTarget ?? ""),
        )
      ) {
        continue;
      }
      const [setup, tail] = r2.getOpsAt?.(addr, 2) ?? [];
      if (
        setup?.addr !== addr || setup.size !== 4 || tail?.addr !== addr + 4 ||
        tail.size !== 4 || tail.mnemonic !== "b" || tail.type !== "jmp" ||
        !tail.jump
      ) continue;
      const operands = setup.opex?.operands;
      if (
        setup.mnemonic !== "mov" || operands?.length !== 2 ||
        operands[0].type !== "reg" || operands[1].type !== "imm"
      ) continue;
      const reg = operands[0].value, value = operands[1].value;
      const target = r2.getNameAt?.(tail.jump);
      if (!target) continue;
      const name = normalizedRuntimeName(target);
      const constant = (n: number) =>
        new ConstantExpression(new IRConstant(n, 64));
      if (name === "cxa_throw" && reg === "x2" && value === 0) {
        call.explicitCallArgs = [
          new RegisterExpression(new IRRegister("x0", 64)),
          new RegisterExpression(new IRRegister("x1", 64)),
          constant(0),
        ];
      } else if (
        name === "cxa_allocate_exception" && reg === "w0" &&
        typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ) {
        call.explicitCallArgs = [constant(value)];
      } else continue;
      call.callTarget = target;
      call.callTargetAddr = tail.jump;
      call.callSummary = undefined;
    }
  }
}

export type CPlusPlusFunctionResolver = (
  addr: number | undefined,
  name: string,
) => CPlusPlusFunctionFact | undefined;

/** A statement position inside its owning list, for cross-list backward scans. */
type StatementSlot = { list: AstNode[]; index: number };

/** Fold ABI exception machinery only when the source operation is provable. */
export function recoverCPlusPlusRuntimeSemantics(
  body: BlockNode,
  resolve: CPlusPlusFunctionResolver,
  ir?: IRFunction,
  diagnostics?: string[],
  nameAt?: (addr: number) => string | null,
): void {
  if (
    ir?.exceptionHandlers?.length && recoverCPlusPlusCatch(body, ir, resolve)
  ) return;
  const before = new Map<number, IRInstruction>();
  for (const block of ir?.basicBlocks.values() ?? []) {
    for (const inst of block.instructions) before.set(inst.endAddr, inst);
  }
  const visit = (statements: AstNode[], outer: StatementSlot[]): void => {
    for (let index = 0; index < statements.length; index++) {
      const statement = statements[index];
      if (ir && statement instanceof TryNode) {
        const start = foldConstructorCleanup(
          statements,
          index,
          statement,
          resolve,
          ir,
          before,
          statements === body.statements,
        );
        if (start !== undefined) {
          index = start;
          continue;
        }
      }
      // A protected region's throw sequence may begin before the TryNode:
      // ExceptionSynthesizer wraps only the LSDA range, so the exception
      // object allocation and its initializing store can sit immediately
      // before the try in the parent list. Give the try body that backward
      // context; other child regions scan only their own statements.
      const beforeHere: StatementSlot[] = [];
      for (let prior = index - 1; prior >= 0; prior--) {
        beforeHere.push({ list: statements, index: prior });
      }
      const context = [...beforeHere, ...outer];
      if (statement.kind === AstKind.Try) {
        const region = statement as TryNode;
        visit(region.tryBlock.statements, context);
        if (region.catchBlock) visit(region.catchBlock.statements, []);
        if (region.finallyBlock) visit(region.finallyBlock.statements, []);
      } else {
        for (const child of childStatementLists(statement)) visit(child, []);
      }
      // A nested throw fold may consume statements before this one.
      index = statements.indexOf(statement);

      const call = expressionCall(statement);
      if (!call || call.callee) continue;
      const runtime = normalizedRuntimeName(call.func);
      let removedBefore: number | false = false;
      if (runtime === "cxa_throw") {
        const constructorIndex = findExceptionConstructor(
          statements,
          index,
          resolve,
          outer,
          before,
        );
        const previous = constructorIndex >= 0
          ? expressionCall(statements[constructorIndex])
          : null;
        const constructor = previous
          ? resolve(previous.targetAddr, previous.func)
          : undefined;
        const allocated = previous
          ? exceptionAllocation(
            previous.args[0],
            statements,
            constructorIndex,
            outer,
          )
          : undefined;
        if (
          previous && !previous.callee && constructor?.isConstructor &&
          allocated
        ) {
          // The object lives in a register: the allocation becomes the throw.
          if (allocated.slot) {
            allocated.slot.list.splice(allocated.slot.index, 1);
            if (allocated.slot.list === statements) {
              index = statements.indexOf(statement);
            }
          }
          const constructorAt = statements.indexOf(
            statements.find((node) => expressionCall(node) === previous)!,
          );
          const thrown = new CallExpr(
            previous.addrRange,
            constructor.owner || constructor.name,
            previous.args.slice(1),
          );
          thrown.targetAddr = previous.targetAddr;
          statements.splice(
            constructorAt,
            index - constructorAt + 1,
            new ThrowNode(
              [previous.addrRange[0], statement.addrRange[1]],
              thrown,
            ),
          );
          index = constructorAt;
        } else if (
          // The fold rebuilds this list's own backward slots; passing
          // `context` here would duplicate them and corrupt the splices.
          (removedBefore = foldScalarThrow(
            statements,
            index,
            outer,
            before,
            nameAt,
          )) !==
            false
        ) {
          // Statements consumed before the throw shift its position left.
          index -= removedBefore;
        } else {
          diagnostics?.push(
            `/* reflow: unresolved C++ exception object or type at 0x${
              statement.addrRange[0].toString(16)
            } */`,
          );
        }
        const next = statements[index + 1];
        if (next instanceof ReturnNode && !next.expr) {
          statements.splice(index + 1, 1);
        }
      } else if (
        runtime === "cxa_rethrow" || runtime === "cxa_resume"
      ) {
        statements[index] = new ThrowNode(
          statement.addrRange,
          new VarRefExpr(statement.addrRange, "__current_exception"),
        );
      } else if (
        runtime === "cxa_begin_catch" || runtime === "cxa_end_catch" ||
        runtime === "cxa_free_exception"
      ) {
        statements.splice(index--, 1);
      }
    }
  };
  visit(body.statements, []);
}

// The first write to a register can already be a declaration by this pass.
function definition(node: AstNode) {
  if (node instanceof AssignmentNode) return node;
  if (node instanceof VariableDeclNode && node.initializer) {
    return new AssignmentNode(
      node.addrRange,
      new VarRefExpr(node.addrRange, node.name),
      node.initializer,
    );
  }
}

function foldConstructorCleanup(
  statements: AstNode[],
  index: number,
  region: TryNode,
  resolve: CPlusPlusFunctionResolver,
  ir: IRFunction,
  before: Map<number, IRInstruction>,
  topLevel: boolean,
) {
  const inner = region.tryBlock.statements;
  if (
    !index || inner.length < 2 || region.catchClauses[0]?.kind !== "cleanup"
  ) return;
  const ctor = expressionCall(inner[0]);
  if (
    !ctor || ctor.callee || ctor.args.length !== 2 ||
    !(ctor.args[0] instanceof VarRefExpr) || ctor.args[0].name !== "x0" ||
    !(ctor.args[1] instanceof ConstExpr) ||
    typeof ctor.args[1].value !== "string"
  ) return;
  const method = resolve(ctor.targetAddr, ctor.func);
  if (
    !method?.isConstructor || !method.owner ||
    method.parameterTypes.length !== 1 ||
    !/^(?:char const|const char)\s*\*$/.test(method.parameterTypes[0])
  ) return;
  const setup: StatementSlot[] = [];
  let end = 1;
  for (; end < inner.length; end++) {
    const d = definition(inner[end]);
    if (!d) break;
    if (
      !(d.target instanceof VarRefExpr) || !/^x[12]$/.test(d.target.name) ||
      containsCall(d.value)
    ) return;
    setup.unshift({ list: inner, index: end });
  }
  if (end === inner.length) return;
  const call = expressionCall(inner[end]);
  if (
    !call || call.callee || normalizedRuntimeName(call.func) !== "cxa_throw" ||
    exceptionType(call.args[1], setup) !== method.owner
  ) return;
  const path = constructorThrowPath(ir, before, region, ctor, call);
  if (!path) return;
  let start = index - 1;
  const last = definition(statements[start]);
  if (
    last?.value instanceof VarRefExpr && last.value.name === "x0" &&
    last.target instanceof VarRefExpr &&
    // The verified save may be a stack spill named by the host. Require
    // the same local at the throw site before consuming that definition.
    (/^x(19|2[0-8])$/.test(last.target.name) ||
      call.args[0] instanceof VarRefExpr &&
        call.args[0].name === last.target.name) &&
    last.addrRange[0] === path.save
  ) start--;
  if (start < 0) return;
  const alloc = definition(statements[start]);
  if (
    !alloc || !(alloc.target instanceof VarRefExpr) ||
    !isAllocationCall(alloc.value) ||
    ![path.save, path.allocation].includes(alloc.addrRange[0])
  ) return;
  const constructed = new CallExpr(
    ctor.addrRange,
    method.owner,
    ctor.args.slice(1),
  );
  constructed.targetAddr = ctor.targetAddr;
  // A standalone throw needs no frame variables. In a larger function
  // preserve the surrounding branches and any other labeled throw sites.
  if (
    topLevel && path.frameOnly && index === statements.length - 1 &&
    end === inner.length - 1 &&
    statements.slice(0, start).every((n) =>
      (n instanceof VariableDeclNode || n instanceof AssignmentNode) &&
      n.addrRange[0] < path.allocation && !containsCall(n)
    )
  ) start = 0;
  statements.splice(
    start,
    index - start + 1,
    new ThrowNode([path.allocation, call.addrRange[1]], constructed),
    ...inner.slice(end + 1),
  );
  return start;
}

// The same relocation may appear as its Itanium name or its demangled flag.
const scalarTypeInfo = new Map([
  ["b", "bool"],
  ["c", "char"],
  ["a", "signed char"],
  ["h", "unsigned char"],
  ["s", "short"],
  ["t", "unsigned short"],
  ["i", "int"],
  ["j", "unsigned int"],
  ["l", "long"],
  ["m", "unsigned long"],
  ["x", "long long"],
  ["y", "unsigned long long"],
  ["f", "float"],
  ["d", "double"],
]);

// The second __cxa_throw argument identifies the dynamic exception type.
// Follow a split relocation through its register setup, never a nearby
// typeinfo belonging to another throw.
function exceptionType(
  arg: AstNode | undefined,
  setup: StatementSlot[],
  nameAt?: (addr: number) => string | null,
) {
  if (!arg) return;
  const refs = new Set<string>();
  const collect = (node: AstNode) =>
    walkAst(node, (n) => {
      if (n instanceof VarRefExpr) refs.add(n.name);
    });
  collect(arg);
  if (arg instanceof ConstExpr && nameAt && typeof arg.value !== "string") {
    const address = Number(arg.value);
    if (Number.isSafeInteger(address) && address > 0) {
      const name = nameAt(address);
      if (name) refs.add(name);
    }
  }
  for (const slot of setup) {
    const d = definition(slot.list[slot.index]);
    if (d?.target instanceof VarRefExpr && refs.delete(d.target.name)) {
      collect(d.value);
    }
  }
  const types = [...refs].filter((n) =>
    /^(?:reloc|obj|global)\.(?:typeinfo_for_|_+ZTI)/.test(n)
  ).map((n) => n.slice(n.indexOf(".") + 1));
  if (types.length === 1) {
    const raw = /^_+ZTI(.+)$/.exec(types[0]);
    if (raw) return scalarTypeInfo.get(raw[1]) ?? raw[0];
    const type = types[0].slice("typeinfo_for_".length);
    return /^(?:unsigned|signed|long)_/.test(type)
      ? type.replace(/_/g, " ")
      : type;
  }
}

// Even when a value fits in int, throwing it as int would change which
// handler catches it. Require a matching store width for each scalar type.
function typedScalar(
  value: ExprNode,
  type: string,
  store: AssignmentNode,
  before: Map<number, IRInstruction>,
) {
  const bits = store.target.typeInfo?.size;
  if (type === "float" || type === "double") {
    if (bits !== (type === "float" ? 32 : 64)) return;
    let raw = bits === 32 && value instanceof CastExpr &&
        value.registerTruncation && value.toType.size === 32
      ? value.expr
      : value;
    let wide = bits === 64;
    if (
      bits === 32 && raw instanceof BinaryExpr && raw.op === "&" &&
      raw.right instanceof ConstExpr &&
      Number(raw.right.value) === 0xffffffff &&
      raw.left instanceof CastExpr && raw.left.registerTruncation
    ) {
      // ESIL represents an immediate fmov to sN as a double before
      // the generic register truncation. Check its actual producer.
      const move = before.get(store.addrRange[0]);
      const write = before.get(store.addrRange[1]);
      if (
        move?.mnemonic !== "fmov" || write?.mnemonic !== "str" ||
        !/^s\d+$/.test(String(move.operands[0])) ||
        String(move.operands[0]) !== String(write.operands[0])
      ) return;
      raw = raw.left.expr;
      wide = true;
    }
    if (!(raw instanceof ConstExpr) || typeof raw.value === "string") return;
    const integer = exactInteger(raw.value);
    if (integer === undefined) return;
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, integer, true);
    const n = wide ? view.getFloat64(0, true) : view.getFloat32(0, true);
    if (!Number.isFinite(n) || (bits === 32 && Math.fround(n) !== n)) return;
    return new ConstExpr(value.addrRange, n, new TypeInfo(type, bits));
  }
  const width = /^(?:bool|(?:signed |unsigned )?char)$/.test(type)
    ? 8
    : /^(?:unsigned )?short$/.test(type)
    ? 16
    : /^(?:unsigned )?int$/.test(type)
    ? 32
    : /^(?:unsigned )?long long$/.test(type)
    ? 64
    : /^(?:unsigned )?long$/.test(type) && (bits === 32 || bits === 64)
    ? bits
    : undefined;
  if (!width || bits !== width) return;
  if (
    type === "int" && value instanceof ConstExpr &&
    typeof value.value !== "string"
  ) {
    const integer = exactInteger(value.value);
    if (integer !== undefined) {
      return new ConstExpr(value.addrRange, Number(BigInt.asIntN(32, integer)));
    }
  }
  if (type === "int" && /^(?:int|int32_t)$/.test(value.typeInfo?.name ?? "")) {
    return value;
  }
  return new CastExpr(value.addrRange, new TypeInfo(type, width), value);
}

/**
 * Recover `throw <value>` from the register-level Itanium sequence
 * `p = __cxa_allocate_exception(n); *p = value; __cxa_throw(p, typeinfo, 0)`.
 * The compiler emits this shape for scalar and trivially-copyable throws that
 * need no constructor call. The initializing store may precede the TryNode
 * the throw was structured into, so the scan walks the provided backward
 * context across that boundary.
 */
function foldScalarThrow(
  statements: AstNode[],
  throwIndex: number,
  context: StatementSlot[],
  before: Map<number, IRInstruction>,
  nameAt?: (addr: number) => string | null,
): number | false {
  const throwStatement = statements[throwIndex];
  const throwCall = expressionCall(throwStatement);
  if (!throwCall) return false;

  const scan: StatementSlot[] = [];
  for (let prior = throwIndex - 1; prior >= 0; prior--) {
    scan.push({ list: statements, index: prior });
  }
  scan.push(...context);

  // Locate the exception-object store `*(reg) = value` and the allocation.
  // Statements between the throw and the store must be provable ABI setup;
  // anything else means this is not a self-contained throw sequence. Past
  // the store, only the stored value's own definition and the allocation
  // itself are consumed, so unrelated earlier assignments stay untouched.
  let store: StatementSlot | undefined;
  let storeBase: string | undefined;
  let storeValue: ExprNode | undefined;
  let type: string | undefined;
  let sawAllocation = containsAllocationCall(throwCall.args[0]);
  const consumed: StatementSlot[] = [];
  for (let step = 0; step < 10 && step < scan.length; step++) {
    if (
      store && sawAllocation && storeValue &&
      storeValue.kind !== AstKind.VarRef
    ) {
      break;
    }
    const slot = scan[step];
    const candidate = slot.list[slot.index];
    // A previous fold may have spliced the owning list; a stale slot must
    // stop the scan rather than fault.
    if (!candidate) break;
    if (candidate.kind === AstKind.Label) continue;
    if (!store && isThrowGuard(candidate, before)) {
      consumed.push(slot);
      continue;
    }
    const assignment = definition(candidate);
    if (assignment) {
      if (!store) {
        if (assignment.target.kind === AstKind.Deref) {
          const base = (assignment.target as MemExpr).expr;
          if (base.kind !== AstKind.VarRef) return false;
          store = slot;
          storeBase = (base as VarRefExpr).name;
          if (
            throwCall.args[0] instanceof VarRefExpr &&
            throwCall.args[0].name !== storeBase
          ) return false;
          type = exceptionType(throwCall.args[1], consumed, nameAt);
          storeValue = assignment.value;
          consumed.push(slot);
          continue;
        }
        if (isThrowAbiSetup(assignment)) {
          // Register-only typeinfo/size setup between store and throw is
          // part of the throw ABI sequence and dies with it.
          consumed.push(slot);
          continue;
        }
        return false;
      }
      if (
        storeValue?.kind === AstKind.VarRef &&
        assignment.target.kind === AstKind.VarRef &&
        (assignment.target as VarRefExpr).name ===
          (storeValue as VarRefExpr).name &&
        !containsCall(assignment.value)
      ) {
        // Resolve the stored register through its immediately preceding
        // definition.
        storeValue = assignment.value;
        consumed.push(slot);
        continue;
      }
      if (
        !sawAllocation && assignment.target.kind === AstKind.VarRef &&
        (assignment.target as VarRefExpr).name === storeBase &&
        isAllocationCall(assignment.value)
      ) {
        // The exception object reaches the store through its register.
        sawAllocation = true;
        consumed.push(slot);
        continue;
      }
      if (
        assignment.target.kind === AstKind.VarRef &&
        (assignment.target as VarRefExpr).name === storeBase &&
        isThrowAbiSetup(candidate)
      ) {
        // The allocation-size setup reuses the register later holding the
        // exception object (`x0 = 16; x0 = alloc(); *(x0) = v`).
        consumed.push(slot);
        continue;
      }
      // An unrelated earlier assignment: stop scanning, keep it.
      break;
    }
    if (candidate.kind === AstKind.ExprStmt) {
      const call = expressionCall(candidate);
      if (
        call &&
        !call.callee &&
        (normalizedRuntimeName(call.func) === "cxa_allocate_exception" ||
          containsAllocationCall(call))
      ) {
        sawAllocation = true;
        consumed.push(slot);
        continue;
      }
      if (store) break;
      return false;
    }
    break;
  }
  if (!store || !storeValue || !sawAllocation) return false;
  if (containsCall(storeValue)) return false;

  if (!type) return false;
  const thrown = typedScalar(
    storeValue,
    type,
    store.list[store.index] as AssignmentNode,
    before,
  );
  if (!thrown) return false;
  const replacement = new ThrowNode(
    [store.list[store.index].addrRange[0], throwStatement.addrRange[1]],
    thrown,
  );
  statements[throwIndex] = replacement;

  // Remove consumed statements per owning list, highest index first, so the
  // throw's own position (already replaced) stays valid.
  const byList = new Map<AstNode[], number[]>();
  for (const slot of consumed) {
    const indexes = byList.get(slot.list) ?? [];
    indexes.push(slot.index);
    byList.set(slot.list, indexes);
  }
  for (const [list, indexes] of byList) {
    for (const index of indexes.sort((left, right) => right - left)) {
      const node = list[index];
      if (
        node instanceof VariableDeclNode &&
        list.slice(index + 1).some((n) =>
          someAst(
            n,
            (ref) => ref instanceof VarRefExpr && ref.name === node.name,
          )
        )
      ) {
        node.initializer = undefined;
        continue;
      }
      list.splice(index, 1);
    }
  }
  return throwIndex - statements.indexOf(replacement);
}

/**
 * Give each catch clause of a shared Itanium landing pad its own body.
 *
 * The personality routine hands the pad an exception object and a type
 * selector; the pad spills both and dispatches on selector comparisons whose
 * constants are the LSDA type-filter indexes carried on the clauses. Without
 * splitting, the printer must show the whole pad once per clause, which
 * duplicates statements and labels. Several protected regions may also route
 * their pads into one dispatch tail with gotos; those catch bodies get the
 * split clause bodies as well, replacing the dangling jump.
 *
 * Only provable shapes are rewritten: every selector comparison constant must
 * match exactly one clause type filter, with at most one residual branch for
 * the catch-all clause. Anything else keeps the shared pad rendering.
 */
export function splitCatchSelectorDispatch(body: BlockNode): void {
  const tryNodes: TryNode[] = [];
  walkAst(body, (node) => {
    if (node.kind === AstKind.Try) tryNodes.push(node as TryNode);
  });
  if (tryNodes.length === 0) return;

  for (const owner of tryNodes) {
    const pad = owner.catchBlock;
    if (!pad || pad.statements.length === 0) continue;
    if (owner.catchClauses.length < 2) continue;
    if (owner.catchClauses.some((clause) => clause.body)) continue;
    const split = splitDispatchPad(pad, owner.catchClauses);
    if (!split) continue;
    const attach = (
      node: TryNode,
      preamble: AstNode[],
    ): void => {
      for (const clause of node.catchClauses) {
        const shared = split.bodies.get(clauseKey(clause));
        if (!shared) continue;
        clause.body = new BlockNode(shared.addrRange, [
          ...preamble,
          ...shared.statements,
        ]);
      }
      if (node.catchClauses.every((clause) => clause.body)) {
        node.catchBlock = new BlockNode(node.catchBlock!.addrRange, []);
      }
    };
    attach(owner, split.ownerPreamble);

    // Route the other pads that jumped into this dispatch to the same
    // clause bodies, keeping their own cleanup preamble.
    for (const other of tryNodes) {
      if (other === owner || !other.catchBlock) continue;
      if (other.catchClauses.some((clause) => clause.body)) continue;
      if (other.catchBlock.statements.length === 0) {
        // A shared-pad region: its landing pad lies before the protected
        // range and is owned by another region with the same handler.
        if (
          other.sharedPad && owner.handlerAddr !== undefined &&
          other.handlerAddr === owner.handlerAddr &&
          clausesMatch(other.catchClauses, owner.catchClauses)
        ) {
          attach(other, []);
        }
        continue;
      }
      const redirect = padPreambleBeforeJump(
        other.catchBlock,
        split.entryAddresses,
        split.selectorSlot,
      );
      if (!redirect) continue;
      attach(other, redirect);
    }
  }
  pruneUnreferencedLabels(body);
}

function clausesMatch(
  left: TryNode["catchClauses"],
  right: TryNode["catchClauses"],
): boolean {
  if (left.length !== right.length) return false;
  const keys = new Set(right.map(clauseKey));
  return left.every((clause) => keys.has(clauseKey(clause)));
}

function clauseKey(clause: TryNode["catchClauses"][number]): string {
  return clause.catchAll ? "catchAll" : `filter:${clause.typeFilter}`;
}

type DispatchSplit = {
  /** Per-clause dispatch branches (with pad tail), WITHOUT any preamble. */
  bodies: Map<string, BlockNode>;
  /** The owner pad's cleanup statements ahead of the dispatch. */
  ownerPreamble: AstNode[];
  /** Addresses jumped to by sibling pads that share this dispatch. */
  entryAddresses: Set<number>;
  /** Spilled selector slot, e.g. `*(fp - 28)`. */
  selectorSlot: MemExpr | undefined;
};

function splitDispatchPad(
  pad: BlockNode,
  clauses: TryNode["catchClauses"],
): DispatchSplit | undefined {
  const statements = pad.statements;
  const dispatchIndex = statements.findIndex((statement) =>
    statement.kind === AstKind.If
  );
  if (dispatchIndex < 0) return undefined;

  // The selector value feeding the first comparison identifies the spilled
  // selector slot; assignments touching it are routing, not source code.
  const selectorSlot = selectorSlotBeforeDispatch(statements, dispatchIndex);
  const taint = new Set<AstNode>();
  if (selectorSlot) taint.add(selectorSlot);

  const entryAddresses = new Set<number>();
  const preamble: AstNode[] = [];
  for (let index = 0; index < dispatchIndex; index++) {
    const statement = statements[index];
    if (statement.kind === AstKind.Label) {
      entryAddresses.add(statement.addrRange[0]);
      continue;
    }
    if (isSelectorPlumbing(statement, taint)) continue;
    preamble.push(statement);
  }
  entryAddresses.add(statements[dispatchIndex].addrRange[0]);

  const tail = statements.slice(dispatchIndex + 1);
  const branches = new Map<string, AstNode[]>();
  if (
    !matchDispatchChain(
      statements[dispatchIndex] as IfNode,
      clauses,
      taint,
      branches,
    )
  ) {
    return undefined;
  }

  const bodies = new Map<string, BlockNode>();
  for (const clause of clauses) {
    const branch = branches.get(clauseKey(clause));
    if (!branch) return undefined;
    const full = [...branch];
    // A branch that falls out of the dispatch continues in the pad tail.
    if (!endsInTerminator(branch)) full.push(...tail);
    bodies.set(
      clauseKey(clause),
      new BlockNode(pad.addrRange, full),
    );
  }
  return { bodies, ownerPreamble: preamble, entryAddresses, selectorSlot };
}

/**
 * Recursively match `if (selector <cmp> K)` chains, assigning each proven
 * branch to the clause whose LSDA type filter is K. The final residual
 * branch belongs to the catch-all clause when one exists.
 */
function matchDispatchChain(
  node: IfNode,
  clauses: TryNode["catchClauses"],
  taint: Set<AstNode>,
  branches: Map<string, AstNode[]>,
): boolean {
  const compare = dispatchComparison(node.condition);
  if (!compare) return false;
  const clause = clauses.find((candidate) =>
    !candidate.catchAll && candidate.typeFilter === compare.filter
  );
  if (!clause || branches.has(clauseKey(clause))) return false;

  const matchBranch = compare.equal
    ? node.thenBlock.statements
    : node.elseBlock?.statements ?? [];
  const restBranch = compare.equal
    ? node.elseBlock?.statements ?? []
    : node.thenBlock.statements;
  // Branch-local taint copies: writes inside one branch must not change how
  // the sibling branch is interpreted.
  branches.set(
    clauseKey(clause),
    stripSelectorPlumbing(matchBranch, new Set(taint)),
  );

  const restTaint = new Set(taint);
  const rest = stripSelectorPlumbing(restBranch, restTaint);
  const nested = rest.findIndex((statement) => statement.kind === AstKind.If);
  if (
    nested >= 0 &&
    rest.slice(0, nested).every((statement) =>
      statement.kind === AstKind.Label
    ) &&
    matchDispatchChain(rest[nested] as IfNode, clauses, restTaint, branches)
  ) {
    return true;
  }
  const catchAll = clauses.find((candidate) => candidate.catchAll);
  if (!catchAll || branches.has(clauseKey(catchAll))) {
    return branches.size === clauses.length;
  }
  branches.set(clauseKey(catchAll), rest);
  return branches.size === clauses.length;
}

/**
 * A selector comparison in either exact or subtraction-folded form:
 * `(sel == K)`, `(sel != K)`, or `(sel - K) <cmp> 0` where an earlier
 * subtraction moved the constant. `equal` tells which branch is the match.
 */
function dispatchComparison(
  condition: AstNode,
): { filter: number; equal: boolean } | undefined {
  if (condition.kind !== AstKind.Binary) return undefined;
  const binary = condition as BinaryExpr;
  if (binary.op !== BinaryOperator.Eq && binary.op !== BinaryOperator.Ne) {
    return undefined;
  }
  const constant = binary.right.kind === AstKind.Const
    ? (binary.right as ConstExpr).value
    : undefined;
  if (typeof constant !== "number" || constant < 0) return undefined;
  let filter = constant;
  if (constant === 0 && binary.left.kind === AstKind.Binary) {
    const left = binary.left as BinaryExpr;
    if (
      left.op === BinaryOperator.Sub && left.right.kind === AstKind.Const &&
      typeof (left.right as ConstExpr).value === "number"
    ) {
      filter = (left.right as ConstExpr).value as number;
    } else {
      return undefined;
    }
  }
  if (filter <= 0) return undefined;
  return { filter, equal: binary.op === BinaryOperator.Eq };
}

/** The spilled slot whose value the dispatch head compares, if provable. */
function selectorSlotBeforeDispatch(
  statements: AstNode[],
  dispatchIndex: number,
): MemExpr | undefined {
  for (let index = dispatchIndex - 1; index >= 0; index--) {
    const stmt = statements[index];
    if (
      stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr &&
      stmt.value instanceof MemExpr
    ) return stmt.value;
  }
}

function sameSlot(a: AstNode, b: AstNode): boolean {
  if (a instanceof MemExpr && b instanceof MemExpr) {
    return !a.hardwareRegister && !b.hardwareRegister &&
      a.typeInfo?.size === b.typeInfo?.size &&
      sameAstValue(a.expr, b.expr, "storage");
  }
  return a instanceof VarRefExpr && b instanceof VarRefExpr &&
    a.name === b.name;
}

function isSelectorPlumbing(statement: AstNode, taint: Set<AstNode>): boolean {
  if (!(statement instanceof AssignmentNode)) return false;
  const { target, value } = statement;
  const find = (node: AstNode) =>
    [...taint].find((slot) => sameSlot(node, slot));
  const reads = (node: AstNode): boolean => {
    if (node instanceof BinaryExpr) {
      return reads(node.left) || reads(node.right);
    }
    if (node instanceof UnaryExpr) return reads(node.operand);
    if (node instanceof CastExpr) return reads(node.expr);
    return !!find(node);
  };
  const existing = find(target);
  if (reads(value)) {
    if (!existing) taint.add(target);
    return true;
  }
  if (existing instanceof MemExpr) return true;
  if (existing) taint.delete(existing);
  return false;
}

function stripSelectorPlumbing(
  statements: AstNode[],
  taint: Set<AstNode>,
): AstNode[] {
  const kept: AstNode[] = [];
  for (const statement of statements) {
    if (!isSelectorPlumbing(statement, taint)) kept.push(statement);
  }
  return kept;
}

function endsInTerminator(statements: AstNode[]): boolean {
  const last = statements[statements.length - 1];
  return last !== undefined &&
    (last.kind === AstKind.Return || last.kind === AstKind.Throw ||
      last.kind === AstKind.Goto);
}

/**
 * For a pad that spills its own state and jumps into the shared dispatch:
 * the statements to keep ahead of each shared clause body. Returns
 * undefined when the pad does anything else, so it keeps its own body.
 */
function padPreambleBeforeJump(
  pad: BlockNode,
  entryAddresses: Set<number>,
  selectorSlot: MemExpr | undefined,
): AstNode[] | undefined {
  const kept: AstNode[] = [];
  let jumped = false;
  for (const statement of pad.statements) {
    if (jumped) {
      // Anything after the dispatch jump is unreachable routing residue.
      continue;
    }
    if (statement.kind === AstKind.Goto) {
      if (!entryAddresses.has((statement as GotoNode).target)) {
        return undefined;
      }
      jumped = true;
      continue;
    }
    if (statement.kind === AstKind.Label) continue;
    if (isSelectorSpill(statement, selectorSlot)) continue;
    if (statement.kind === AstKind.Assignment || isCallStatement(statement)) {
      kept.push(statement);
      continue;
    }
    return undefined;
  }
  return jumped ? kept : undefined;
}

/** A write into the shared dispatch's spilled selector slot, or its feeder. */
function isSelectorSpill(
  statement: AstNode,
  selectorSlot: MemExpr | undefined,
): boolean {
  if (!selectorSlot || statement.kind !== AstKind.Assignment) return false;
  const assignment = statement as AssignmentNode;
  return sameSlot(assignment.target, selectorSlot);
}

function isCallStatement(statement: AstNode): boolean {
  return statement.kind === AstKind.ExprStmt &&
    (statement as ExprStmtNode).expr?.kind === AstKind.Call;
}

/** Remove labels that no goto in the function references any longer. */
function pruneUnreferencedLabels(body: BlockNode): void {
  const targets = new Set<string>();
  const collectTargets = (statements: AstNode[]): void => {
    for (const statement of statements) {
      if (statement.kind === AstKind.Goto) {
        targets.add((statement as GotoNode).label);
      }
      for (const child of childStatementLists(statement)) collectTargets(child);
    }
  };
  const prune = (statements: AstNode[]): void => {
    for (let index = statements.length - 1; index >= 0; index--) {
      const statement = statements[index];
      if (
        statement.kind === AstKind.Label &&
        !targets.has((statement as LabelNode).name)
      ) {
        statements.splice(index, 1);
        continue;
      }
      for (const child of childStatementLists(statement)) prune(child);
    }
  };
  collectTargets(body.statements);
  prune(body.statements);
}

/** Whether the expression is or nests a `__cxa_allocate_exception` call. */
function containsAllocationCall(node: AstNode | undefined): boolean {
  if (node instanceof CallExpr) {
    return isAllocationCall(node) || node.args.some(containsAllocationCall);
  }
  if (node instanceof CastExpr || node instanceof MemExpr) {
    return containsAllocationCall(node.expr);
  }
  return node instanceof UnaryExpr && containsAllocationCall(node.operand);
}

function isAllocationCall(node: AstNode | undefined): boolean {
  return node instanceof CallExpr && !node.callee &&
    normalizedRuntimeName(node.func) === "cxa_allocate_exception";
}

/**
 * The exception allocation behind a constructor's object argument: either the
 * nested call itself, or a register whose reaching definition is the
 * allocation (returned as `slot` so the fold can consume it). Statements in
 * between may copy the register but must neither redefine it nor call.
 */
function exceptionAllocation(
  object: ExprNode | undefined,
  statements: AstNode[],
  constructorIndex: number,
  outer: StatementSlot[],
): { slot?: StatementSlot } | undefined {
  if (isAllocationCall(object)) return {};
  if (object?.kind !== AstKind.VarRef) return undefined;
  const name = (object as VarRefExpr).name;
  const scan: StatementSlot[] = [];
  for (let prior = constructorIndex - 1; prior >= 0; prior--) {
    scan.push({ list: statements, index: prior });
  }
  scan.push(...outer);
  for (const slot of scan.slice(0, 8)) {
    const candidate = slot.list[slot.index];
    if (!candidate || candidate.kind === AstKind.Label) continue;
    if (candidate.kind !== AstKind.Assignment) return undefined;
    const assignment = candidate as AssignmentNode;
    const target = assignment.target.kind === AstKind.VarRef
      ? (assignment.target as VarRefExpr).name
      : undefined;
    if (target === name) {
      return isAllocationCall(assignment.value) ? { slot } : undefined;
    }
    if (containsCall(assignment.value)) return undefined;
  }
  return undefined;
}

// GCC inserts a TLS guard check before a non-returning throw. Consume it
// as ABI setup only when the entire throw sequence can be recovered.
function isThrowGuard(node: AstNode, before: Map<number, IRInstruction>) {
  if (
    !(node instanceof IfNode) || node.elseBlock ||
    node.thenBlock.statements.length !== 1
  ) return false;
  const failure = expressionCall(node.thenBlock.statements[0]);
  if (
    !failure || failure.callee || failure.args.length ||
    normalizedRuntimeName(failure.func) !== "stack_chk_fail"
  ) return false;
  const branch = before.get(failure.addrRange[0]);
  if (
    branch?.mnemonic !== "je" || branch.addr !== node.addrRange[0] ||
    branch.jump !== failure.addrRange[1]
  ) return false;
  const sub = before.get(branch.addr);
  return sub?.mnemonic === "sub" && sub.expr instanceof AssignExpression &&
    sub.expr.src instanceof BinaryOpExpression && sub.expr.src.op === "-" &&
    tlsGuard(sub.expr.src.right);
}

// The same saved exception pointer can be passed to both calls even when
// the register snapshot has already substituted a later value of rax.
function exceptionRegister(call: CallExpr, before: Map<number, IRInstruction>) {
  const inst = before.get(call.addrRange[0]);
  if (
    inst?.mnemonic === "mov" && inst.expr instanceof AssignExpression &&
    inst.expr.dst instanceof RegisterExpression &&
    inst.expr.dst.register.name === "rdi" &&
    inst.expr.src instanceof RegisterExpression
  ) return inst.expr.src.register.name;
}

function findExceptionConstructor(
  statements: AstNode[],
  throwIndex: number,
  resolve: CPlusPlusFunctionResolver,
  outer: StatementSlot[],
  before: Map<number, IRInstruction>,
): number {
  const first = Math.max(0, throwIndex - 8);
  for (let index = throwIndex - 1; index >= first; index--) {
    if (statements[index].kind === AstKind.Label) continue;
    const call = expressionCall(statements[index]);
    if (call) {
      if (call.callee) return -1;
      const constructor = resolve(call.targetAddr, call.func);
      if (!constructor?.isConstructor) return -1;
      if (exceptionAllocation(call.args[0], statements, index, outer)) {
        return index;
      }
      const thrown = expressionCall(statements[throwIndex]);
      const reg = exceptionRegister(call, before);
      if (
        !reg || !thrown || reg !== exceptionRegister(thrown, before) ||
        !/^(rbx|r1[2-5])$/.test(reg) || !call.args.length
      ) return -1;
      if (
        statements.slice(index + 1, throwIndex).some((s) =>
          s instanceof AssignmentNode && s.target instanceof VarRefExpr &&
          s.target.name === reg
        )
      ) return -1;
      const object = new VarRefExpr(call.addrRange, reg);
      if (!exceptionAllocation(object, statements, index, outer)) return -1;
      call.args[0] = object;
      return index;
    }
    if (
      !isThrowAbiSetup(statements[index]) &&
      !isThrowGuard(statements[index], before)
    ) return -1;
  }
  return -1;
}

/** Register-only typeinfo/destructor argument setup immediately before throw. */
function isThrowAbiSetup(statement: AstNode): boolean {
  return statement instanceof AssignmentNode &&
    statement.target instanceof VarRefExpr &&
    !containsObservableEffect(statement.value, isPureMachineIntrinsic);
}

function expressionCall(statement: AstNode): CallExpr | null {
  if (statement.kind !== AstKind.ExprStmt) return null;
  const expression = (statement as ExprStmtNode).expr;
  return expression.kind === AstKind.Call ? expression as CallExpr : null;
}
