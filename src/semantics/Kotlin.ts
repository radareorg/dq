// Kotlin idiom recovery over the language-neutral AST.
//
// kotlinc lowers most of what makes Kotlin source readable into ordinary JVM
// bytecode plus calls into kotlin.jvm.internal.Intrinsics: parameter null
// checks carry the source parameter names, `==` becomes `Intrinsics.areEqual`,
// string templates become StringBuilder chains, properties become getters and
// setters, `?:` and `?.` become branches around a null test. This pass folds
// those shapes back before rendering. It only rewrites when the AST proves
// the shape; it never guesses from method names alone.

import {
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
  FunctionNode,
  IfNode,
  MemberAccessExpr,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  rewriteExpressions,
  someAst,
  statementLists,
  variableWrite,
} from "../ast/AstTraversal.ts";
import {
  isBooleanOperator,
  isBooleanShaped,
  negateExpression as negate,
} from "../ast/Condition.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { isReferenceDescriptor, isReferenceTypeName } from "./KotlinTypes.ts";
import {
  hasMethodFlag,
  type JavaMethodDescriptor,
  javaSourceType,
  parseJavaMethodDescriptor,
} from "./JavaTypes.ts";
import {
  countNameReferences,
  countReads,
  deadAfter,
  dropDeadWrites,
  dropRedundantCopies,
  dropSelfUpcasts,
  foldCopies,
  inlineSingleUseTemporaries,
  type RegisterTypeTable,
  reuseCastLocals,
  substituteRegionConstants,
  varName,
  writtenBeforeRead,
} from "./KotlinDataFlow.ts";
import {
  annotateType,
  callMethod,
  foldArrayLiterals,
  foldIntrinsicStatements,
  foldJdkIdioms,
  foldPropertyAccess,
  foldStringBuilders,
  isNullConstant,
  isStaticCall,
  type KotlinFunctionFacts,
  logicalArgs,
  rewriteIntrinsicExpressions,
} from "./KotlinRuntime.ts";

export type { KotlinFunctionFacts } from "./KotlinRuntime.ts";

/** Map machine slots before running idiom recovery, including two-slot
 * parameters and the implicit receiver. This stage owns AST mutations. */
export function prepareKotlinFunction(fn: FunctionNode, rawMethod = fn.name) {
  const method = parseJavaMethodDescriptor(rawMethod);
  const isStatic = hasMethodFlag(fn.name, "static");
  const isClassInit = method?.name === "<clinit>" ||
    /\.method\._clinit_/.test(fn.name);
  const isConstructor = !isClassInit &&
    (method?.name === "<init>" || hasMethodFlag(fn.name, "constructor"));
  const machineParams = [...fn.signature.parameters ?? []];
  let receiverRegister: string | undefined;
  if (method && !isStatic && !isClassInit && machineParams.length > 0) {
    receiverRegister = machineParams.shift()!.name;
  }
  const parameterRegisters: string[] = [];
  if (method) {
    let slot = 0;
    for (const descriptor of method.parameterDescriptors) {
      parameterRegisters.push(machineParams[slot]?.name ?? `arg${slot}`);
      slot += descriptor === "J" || descriptor === "D" ? 2 : 1;
    }
  } else {
    for (const param of machineParams) parameterRegisters.push(param.name);
  }

  const facts = recoverKotlinIdioms(
    fn,
    method,
    parameterRegisters,
    receiverRegister,
  );
  return {
    fn,
    body: fn.body,
    method,
    isStatic,
    isClassInit,
    isConstructor,
    machineParams,
    receiverRegister,
    parameterRegisters,
    facts,
  };
}

/**
 * Debug tracing of the idiom pipeline: set REFLOW_KOTLIN_TRACE to a
 * substring of the function name to print the body after every pass.
 */
function kotlinTraceFor(
  fn: FunctionNode,
): ((pass: string) => void) | undefined {
  let wanted: string | undefined;
  try {
    wanted = (globalThis as any).Deno?.env?.get?.("REFLOW_KOTLIN_TRACE") ??
      (globalThis as any).process?.env?.REFLOW_KOTLIN_TRACE ??
      (globalThis as any).r2?.cmd?.("%REFLOW_KOTLIN_TRACE")?.trim();
  } catch {
    wanted = undefined;
  }
  if (!wanted || !fn.name.includes(wanted)) return undefined;
  return (pass: string) => {
    console.error(`--- after ${pass}\n${fn.body.toString(0)}`);
  };
}

/**
 * Recover Kotlin facts and rewrite the body in place. `method` is the exact
 * DEX descriptor of the function; `parameterRegisters` lists the machine
 * registers holding its source parameters in order (receiver excluded).
 */
export function recoverKotlinIdioms(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
  parameterRegisters: string[],
  receiverRegister?: string,
): KotlinFunctionFacts {
  const facts: KotlinFunctionFacts = {
    parameterNames: new Map(),
    nonNullParameters: new Set(),
    returnsNull: false,
  };
  const typeOf = buildTypeTable(
    fn,
    method,
    parameterRegisters,
    receiverRegister,
  );
  if (receiverRegister) {
    rewriteExpressions(fn.body, (expr) => {
      if (
        expr.kind === AstKind.VarRef &&
        (expr as VarRefExpr).name === receiverRegister
      ) {
        (expr as any).isThis = true;
      }
      return expr;
    });
  }

  const protectedNames = new Set([
    ...parameterRegisters,
    receiverRegister ?? "",
  ]);
  const trace = kotlinTraceFor(fn);
  const step = <Args extends unknown[]>(
    pass: (...args: Args) => void,
    ...args: Args
  ): void => {
    pass(...args);
    if (trace) trace(pass.name);
  };
  step(normalizeReturns, fn, method);
  step(foldIntrinsicStatements, fn, facts);
  step(rewriteIntrinsicExpressions, fn);
  step(foldJdkIdioms, fn);
  step(dropUnreachable, fn);
  step(dropPureStatements, fn);
  step(simplifyTruthTests, fn);
  step(structureSkipGotos, fn);
  step(mergeNestedIfs, fn);
  step(flattenReturningElse, fn);
  step(substituteRegionConstants, fn, protectedNames);
  step(foldAllocations, fn);
  step(foldStringBuilders, fn);
  step(foldArrayLiterals, fn);
  step(foldPropertyAccess, fn);
  step(simplifyCompanions, fn);
  step(dropSelfCasts, fn, method);
  // The value-level folds feed each other (a fold exposes a single-use
  // temporary, its inlining exposes a fold); two rounds settle them.
  for (let round = 0; round < 2; round++) {
    step(substituteRegionConstants, fn, protectedNames);
    step(foldConstantConditions, fn);
    step(foldJdkIdioms, fn);
    step(simplifyTruthTests, fn);
    step(structureSkipGotos, fn);
    step(mergeNestedIfs, fn);
    step(flattenReturningElse, fn);
    step(dropRedundantCopies, fn);
    step(dropSelfUpcasts, fn, typeOf);
    step(foldCopies, fn, protectedNames, typeOf);
    step(reuseCastLocals, fn);
    step(inlineSingleUseTemporaries, fn);
    step(dropDeadWrites, fn, protectedNames);
    step(foldConditionalAssignments, fn);
    step(foldBooleanMaterialization, fn, method);
    step(foldGuardReturn, fn);
    step(foldBooleanMaterialization, fn, method);
    step(foldNullIdioms, fn, typeOf);
    step(foldBooleanReturns, fn, method);
    step(dropUnreachable, fn);
  }
  step(dropTrailingReturn, fn, method);

  if (method && isReferenceDescriptor(method.returnDescriptor)) {
    const lists = statementLists(fn.body);
    facts.returnsNull = lists.some((list) =>
      list.some((stmt) =>
        stmt.kind === AstKind.Return && mayBeNull((stmt as ReturnNode).expr)
      )
    );
  }
  return facts;
}

// -----------------------------------------------------------------------------
//  Types of registers, for null tests and literal spellings
// -----------------------------------------------------------------------------

/**
 * Descriptor-level type of each register, from the method signature and the
 * typed values assigned in the body. Only reference-ness and scalar kinds
 * matter to the idiom pass.
 */
function buildTypeTable(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
  parameterRegisters: string[],
  receiverRegister?: string,
): RegisterTypeTable {
  const types = new Map<string, string>();
  if (method) {
    method.parameterDescriptors.forEach((descriptor, index) => {
      const register = parameterRegisters[index];
      if (register) types.set(register, descriptor);
    });
    if (receiverRegister) types.set(receiverRegister, `L${method.owner};`);
  }
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (const stmt of list) {
      const write = variableWrite(stmt);
      if (!write?.value) continue;
      const { name: target, value } = write;
      const javaType = value.javaType;
      const info = (value as ExprNode).typeInfo as TypeInfo | undefined;
      const known = typeof javaType === "string"
        ? javaType
        : info?.isPointer || info?.isArray
        ? info.name
        : undefined;
      if (known && !types.has(target)) types.set(target, known);
    }
  }
  return (name) => types.get(name);
}

// -----------------------------------------------------------------------------
//  Conditional assignments, booleans, null idioms
// -----------------------------------------------------------------------------

function singleAssignment(
  block: BlockNode | undefined,
): AssignmentNode | undefined {
  if (!block || block.statements.length !== 1) return undefined;
  const stmt = block.statements[0];
  return stmt.kind === AstKind.Assignment ? stmt as AssignmentNode : undefined;
}

function assignmentThenReturn(
  block: BlockNode | undefined,
): { assignment: AssignmentNode; returned: string } | undefined {
  if (!block || block.statements.length !== 2) return undefined;
  const [first, second] = block.statements;
  if (first.kind !== AstKind.Assignment || second.kind !== AstKind.Return) {
    return undefined;
  }
  const returned = varName((second as ReturnNode).expr);
  const target = varName((first as AssignmentNode).target);
  return returned && target && returned === target
    ? { assignment: first as AssignmentNode, returned }
    : undefined;
}

/**
 * `if (c) { x = A } else { x = B }` (with either arm optionally ending in
 * `return x` when the join returns x too) is `x = if (c) A else B`.
 */
function foldConditionalAssignments(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.If) continue;
      const node = stmt as IfNode;
      if (!node.elseBlock) continue;
      const next = list[index + 1];
      const nextReturns = next?.kind === AstKind.Return
        ? varName((next as ReturnNode).expr)
        : undefined;

      const thenSingle = singleAssignment(node.thenBlock);
      const elseSingle = singleAssignment(node.elseBlock);
      const thenReturning = assignmentThenReturn(node.thenBlock);
      const elseReturning = assignmentThenReturn(node.elseBlock);
      const thenAssign = thenSingle ?? thenReturning?.assignment;
      const elseAssign = elseSingle ?? elseReturning?.assignment;
      if (!thenAssign || !elseAssign) continue;
      const target = varName(thenAssign.target);
      if (!target || varName(elseAssign.target) !== target) continue;
      const anyReturn = !!thenReturning || !!elseReturning;
      if (anyReturn && nextReturns !== target) continue;

      const conditional = new ConditionalExpr(
        node.addrRange,
        node.condition as ExprNode,
        thenAssign.value as ExprNode,
        elseAssign.value as ExprNode,
      );
      conditional.typeInfo = (thenAssign.value as ExprNode).typeInfo ??
        (elseAssign.value as ExprNode).typeInfo;
      conditional.javaType = (thenAssign.value as any).javaType ??
        (elseAssign.value as any).javaType;
      if (anyReturn) {
        list.splice(index, 2, new ReturnNode(node.addrRange, conditional));
      } else {
        list[index] = new AssignmentNode(
          node.addrRange,
          thenAssign.target,
          conditional,
        );
      }
    }
  }
}

function isZeroOrOne(node: AstNode | undefined): 0 | 1 | undefined {
  if (node?.kind !== AstKind.Const) return undefined;
  const value = (node as ConstExpr).value;
  return value === 0 ? 0 : value === 1 ? 1 : undefined;
}

/** `x != 0` / `x == 0` read as truth tests of `x`. */
function truthTest(
  condition: AstNode,
): { name: string; negated: boolean } | undefined {
  if (condition.kind !== AstKind.Binary) return undefined;
  const binary = condition as BinaryExpr;
  const name = varName(binary.left);
  if (!name || isZeroOrOne(binary.right) !== 0) return undefined;
  if (binary.op === BinaryOperator.Ne) return { name, negated: false };
  if (binary.op === BinaryOperator.Eq) return { name, negated: true };
  return undefined;
}

/**
 * kotlinc materializes boolean expressions through an int temporary:
 * `b = 0; if (c) b = 1; if (b != 0) ...` and `b = if (c) 1 else 0`. Fold the
 * temporary back into the condition wherever it is consumed as a truth value.
 */
function foldBooleanMaterialization(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
): void {
  const returnsBoolean = method?.returnDescriptor === "Z";
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Conditional) return expr;
    const conditional = expr as ConditionalExpr;
    const t = isZeroOrOne(conditional.whenTrue);
    const f = isZeroOrOne(conditional.whenFalse);
    if (t === 1 && f === 0) return annotateType(conditional.condition, "Z");
    if (t === 0 && f === 1) {
      return annotateType(negate(conditional.condition), "Z");
    }
    // `if (c) false else b` is `!c && b`; `if (c) true else b` is `c || b`;
    // `if (c) b else false` is `c && b`; `if (c) b else true` is `!c || b`.
    const isTruth = (node: ExprNode): boolean =>
      node.javaType === "boolean" ||
      (node.kind === AstKind.Binary &&
        isBooleanOperator((node as BinaryExpr).op));
    const range = conditional.addrRange;
    if (t !== undefined && f === undefined && isTruth(conditional.whenFalse)) {
      return annotateType(
        t === 0
          ? new BinaryExpr(
            range,
            BinaryOperator.LogAnd,
            negate(conditional.condition),
            conditional.whenFalse,
          )
          : new BinaryExpr(
            range,
            BinaryOperator.LogOr,
            conditional.condition,
            conditional.whenFalse,
          ),
        "Z",
      );
    }
    if (f !== undefined && t === undefined && isTruth(conditional.whenTrue)) {
      return annotateType(
        f === 0
          ? new BinaryExpr(
            range,
            BinaryOperator.LogAnd,
            conditional.condition,
            conditional.whenTrue,
          )
          : new BinaryExpr(
            range,
            BinaryOperator.LogOr,
            negate(conditional.condition),
            conditional.whenTrue,
          ),
        "Z",
      );
    }
    return expr;
  });

  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (let index = 0; index + 1 < list.length; index++) {
      const init = list[index];
      const guard = list[index + 1];
      if (init.kind !== AstKind.Assignment || guard.kind !== AstKind.If) {
        continue;
      }
      const name = varName((init as AssignmentNode).target);
      const initValue = isZeroOrOne((init as AssignmentNode).value);
      if (!name || initValue === undefined) continue;
      const guardNode = guard as IfNode;
      if (guardNode.elseBlock) continue;
      const set = singleAssignment(guardNode.thenBlock);
      const setValue = set ? isZeroOrOne(set.value) : undefined;
      if (
        !set || varName(set.target) !== name || setValue === undefined ||
        setValue === initValue
      ) continue;
      const consumer = list[index + 2];
      if (!consumer) continue;
      let condition: ExprNode = guardNode.condition as ExprNode;
      if (initValue === 1) condition = negate(condition);
      // The temporary must have no other reader before it is rewritten.
      if (!deadAfter(fn, list, index + 2, name)) continue;
      if (
        consumer.kind === AstKind.If &&
        !writtenBeforeRead((consumer as IfNode).thenBlock.statements, name)
      ) continue;
      if (
        consumer.kind === AstKind.If && (consumer as IfNode).elseBlock &&
        !writtenBeforeRead((consumer as IfNode).elseBlock!.statements, name)
      ) continue;
      if (consumer.kind === AstKind.If) {
        const test = truthTest((consumer as IfNode).condition);
        if (!test || test.name !== name) continue;
        if (countReads((consumer as IfNode).condition, name) !== 1) continue;
        (consumer as IfNode).condition = test.negated
          ? negate(condition)
          : condition;
        list.splice(index, 2);
        index--;
        continue;
      }
      if (
        consumer.kind === AstKind.Return && returnsBoolean &&
        varName((consumer as ReturnNode).expr) === name
      ) {
        (consumer as ReturnNode).expr = annotateType(condition, "Z");
        list.splice(index, 2);
        index--;
        continue;
      }
      const conditionalConsumer = consumer.kind === AstKind.Return
        ? (consumer as ReturnNode).expr
        : consumer.kind === AstKind.Assignment
        ? (consumer as AssignmentNode).value
        : undefined;
      if (conditionalConsumer?.kind === AstKind.Conditional) {
        const test = truthTest(
          (conditionalConsumer as ConditionalExpr).condition,
        );
        if (!test || test.name !== name) continue;
        if (countReads(consumer, name) !== 1) continue;
        (conditionalConsumer as ConditionalExpr).condition = test.negated
          ? negate(condition)
          : condition;
        list.splice(index, 2);
        index--;
        continue;
      }
    }
  }
}

/** `if (x is T) x as T else null` (and its negation) is `x as? T`. */
function safeCastOf(conditional: ConditionalExpr): ExprNode | undefined {
  let condition = conditional.condition;
  let whenTrue = conditional.whenTrue;
  let whenFalse = conditional.whenFalse;
  if (
    condition.kind === AstKind.Unary &&
    (condition as UnaryExpr).op === UnaryOperator.LogicalNot
  ) {
    condition = (condition as UnaryExpr).operand;
    [whenTrue, whenFalse] = [whenFalse, whenTrue];
  }
  if (condition.kind !== AstKind.Binary) return undefined;
  const test = condition as BinaryExpr;
  if (test.op !== BinaryOperator.InstanceOf) return undefined;
  const subject = varName(test.left);
  if (!subject || !isNullConstant(whenFalse)) return undefined;
  const typeName = (test.right as any).typeName ??
    (test.right as VarRefExpr).name;
  if (whenTrue.kind === AstKind.VarRef && varName(whenTrue) === subject) {
    const cast = new CastExpr(
      conditional.addrRange,
      { name: javaSourceType(typeName) } as any,
      whenTrue,
    );
    (cast as any).safeCast = true;
    return cast;
  }
  if (whenTrue.kind !== AstKind.Cast) return undefined;
  const cast = whenTrue as CastExpr;
  if (varName(cast.expr) !== subject) return undefined;
  (cast as any).safeCast = true;
  return cast;
}

/** True when an expression can evaluate to null. */
function mayBeNull(node: AstNode | undefined): boolean {
  if (!node) return false;
  if (isNullConstant(node)) return true;
  if ((node as any).safeCast) return true;
  if (node.kind === AstKind.Cast && isNullConstant((node as CastExpr).expr)) {
    return true;
  }
  if (node.kind === AstKind.Conditional) {
    return mayBeNull((node as ConditionalExpr).whenTrue) ||
      mayBeNull((node as ConditionalExpr).whenFalse);
  }
  if (node.kind === AstKind.Call && (node as CallExpr).func === "__elvis") {
    return mayBeNull((node as CallExpr).args[1]);
  }
  if ((node as any).safeCall) return true;
  return false;
}

/** Receiver of a call or member access when it is a plain variable. */
function receiverName(node: ExprNode): string | undefined {
  if (node.kind === AstKind.MemberAccess) {
    return varName((node as MemberAccessExpr).object);
  }
  if (node.kind === AstKind.Call) {
    const call = node as CallExpr;
    const method = callMethod(call);
    if (!method || isStaticCall(call, method)) return undefined;
    return varName(call.args[0]);
  }
  return undefined;
}

function markSafeCall(node: ExprNode): void {
  (node as any).safeCall = true;
}

/**
 * `if (x != null) x else B` is `x ?: B`; `if (x != null) x.f() else B` is
 * `x?.f() ?: B`; `if (x != null) x.f() else null` is `x?.f()`. Only reference
 * typed registers take part: for scalars `x != 0` is an ordinary compare.
 */
function foldNullIdioms(fn: FunctionNode, typeOf: RegisterTypeTable): void {
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Conditional) return expr;
    const conditional = expr as ConditionalExpr;
    const safeCast = safeCastOf(conditional);
    if (safeCast) return safeCast;
    const test = truthTest(conditional.condition);
    if (!test || !isReferenceTypeName(typeOf(test.name))) return expr;
    // Normalize to: when non-null -> present, else -> absent.
    const present = test.negated ? conditional.whenFalse : conditional.whenTrue;
    const absent = test.negated ? conditional.whenTrue : conditional.whenFalse;
    const range = conditional.addrRange;
    const presentType = present.javaType ??
      present.typeInfo?.name;
    const absentIsNull = isNullConstant(absent) &&
      (isReferenceTypeName(presentType) || varName(present) === test.name);
    if (varName(present) === test.name) {
      const elvis = new CallExpr(range, "__elvis", [present, absent]);
      elvis.typeInfo = conditional.typeInfo;
      elvis.javaType = conditional.javaType;
      return elvis;
    }
    if (receiverName(present) === test.name) {
      markSafeCall(present);
      if (absentIsNull) return present;
      const elvis = new CallExpr(range, "__elvis", [present, absent]);
      elvis.typeInfo = conditional.typeInfo;
      elvis.javaType = conditional.javaType;
      return elvis;
    }
    return expr;
  });
}

// -----------------------------------------------------------------------------
//  Companion objects and singletons
// -----------------------------------------------------------------------------

function simplifyCompanions(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr, parent, key) => {
    if (expr.kind !== AstKind.MemberAccess) return expr;
    if (parent?.kind === AstKind.Assignment && key === "target") return expr;
    const access = expr as MemberAccessExpr;
    if (!(access as any).staticField) return expr;
    const owner = access.object;
    if (owner.kind !== AstKind.VarRef) return expr;
    if (access.member === "Companion" || access.member === "INSTANCE") {
      const singleton = new VarRefExpr(
        access.addrRange,
        (owner as VarRefExpr).name,
        access.typeInfo,
      );
      (singleton as any).staticOwner = (owner as any).staticOwner;
      singleton.javaType = access.javaType;
      (singleton as any).singleton = true;
      return singleton;
    }
    return expr;
  });
}

// -----------------------------------------------------------------------------
//  Structure
// -----------------------------------------------------------------------------

function isGotoTo(node: AstNode | undefined, label: string): boolean {
  return node?.kind === AstKind.Goto && (node as any).label === label;
}

function containsGotoTo(node: AstNode, label: string): boolean {
  return someAst(node, (child) => isGotoTo(child, label));
}

/**
 * `if (c) { goto L }` followed by statements S, where L labels the statement
 * right after the enclosing `if`, skips the rest of that arm: `if (!c) { S }`.
 * kotlinc emits this for short-circuit tests inside a branch.
 */
function structureSkipGotos(fn: FunctionNode): void {
  // A rewrite moves statements into a new block, whose list must then be
  // examined too: iterate to a fixpoint.
  for (let round = 0; round < 16; round++) {
    let changedAny = false;
    const lists = statementLists(fn.body);
    for (const list of lists) {
      for (let index = 0; index + 1 < list.length; index++) {
        const outer = list[index];
        const label = list[index + 1];
        if (outer.kind !== AstKind.If || label.kind !== AstKind.Label) continue;
        const name = (label as any).name as string;
        const arms: BlockNode[] = [(outer as IfNode).thenBlock];
        if ((outer as IfNode).elseBlock) {
          arms.push((outer as IfNode).elseBlock!);
        }
        let changed = false;
        for (const arm of arms) {
          changed = rewriteSkipGoto(arm.statements, name) || changed;
        }
        if (changed && !containsGotoTo(fn.body, name)) {
          list.splice(index + 1, 1);
        }
        changedAny = changedAny || changed;
      }
    }
    if (!changedAny) break;
  }
}

function rewriteSkipGoto(statements: AstNode[], label: string): boolean {
  let changed = false;
  for (let index = 0; index < statements.length; index++) {
    const stmt = statements[index];
    if (stmt.kind !== AstKind.If) continue;
    const node = stmt as IfNode;
    if (
      !node.elseBlock && node.thenBlock.statements.length === 1 &&
      isGotoTo(node.thenBlock.statements[0], label)
    ) {
      const rest = statements.splice(index + 1);
      node.condition = negate(node.condition as ExprNode);
      node.thenBlock = new BlockNode(node.thenBlock.addrRange, rest);
      changed = true;
      // The moved statements may themselves contain skip gotos.
      rewriteSkipGoto(node.thenBlock.statements, label);
      return changed;
    }
    changed = rewriteSkipGoto(node.thenBlock.statements, label) || changed;
    if (node.elseBlock) {
      changed = rewriteSkipGoto(node.elseBlock.statements, label) || changed;
    }
  }
  return changed;
}

/** `if (a) { if (b) { S } }` with no else arms is `if (a && b) { S }`. */
function mergeNestedIfs(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (const stmt of list) {
      if (stmt.kind !== AstKind.If) continue;
      let node = stmt as IfNode;
      while (!node.elseBlock && node.thenBlock.statements.length === 1) {
        const inner = node.thenBlock.statements[0];
        if (inner.kind !== AstKind.If || (inner as IfNode).elseBlock) break;
        node.condition = annotateType(
          new BinaryExpr(
            node.addrRange,
            BinaryOperator.LogAnd,
            node.condition as ExprNode,
            (inner as IfNode).condition as ExprNode,
          ),
          "Z",
        );
        node.thenBlock = (inner as IfNode).thenBlock;
      }
    }
  }
}

function trailingReturnGuard(list: AstNode[]): {
  guard: IfNode;
  inner: ReturnNode;
  last: ReturnNode;
} | undefined {
  const guard = list.at(-2);
  const last = list.at(-1);
  if (
    !(guard instanceof IfNode) || guard.elseBlock ||
    guard.thenBlock.statements.length !== 1 || !(last instanceof ReturnNode) ||
    !last.expr
  ) return undefined;
  const inner = guard.thenBlock.statements[0];
  return inner instanceof ReturnNode && inner.expr
    ? { guard, inner, last }
    : undefined;
}

/** `if (c) { return A }; return B` (a lone guard) is `return if (c) A else B`. */
function foldGuardReturn(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    const tail = trailingReturnGuard(list);
    if (!tail) continue;
    const { guard, inner, last } = tail;
    const whenTrue = inner.expr!;
    const whenFalse = last.expr!;
    // A preceding guard makes this a chain the renderer spells as `when`.
    const previous = list[list.length - 3];
    if (previous?.kind === AstKind.If && !(previous as IfNode).elseBlock) {
      const previousLast =
        (previous as IfNode).thenBlock.statements.slice(-1)[0];
      if (
        previousLast?.kind === AstKind.Return ||
        previousLast?.kind === AstKind.Throw
      ) continue;
    }
    if (whenTrue.kind === AstKind.Call && whenFalse.kind === AstKind.Call) {
      // Two calls in one conditional are less readable than two guards.
      continue;
    }
    const conditional = new ConditionalExpr(
      guard.addrRange,
      guard.condition as ExprNode,
      whenTrue as ExprNode,
      whenFalse as ExprNode,
    );
    conditional.typeInfo = whenTrue.typeInfo ?? whenFalse.typeInfo;
    conditional.javaType = whenTrue.javaType ??
      whenFalse.javaType;
    list.splice(
      list.length - 2,
      2,
      new ReturnNode(guard.addrRange, conditional),
    );
  }
}

/** `if (0 != 0) { ... }` after constant substitution has one live arm. */
function foldConstantConditions(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Conditional) return expr;
    const conditional = expr as ConditionalExpr;
    const value = constantTruth(conditional.condition);
    if (value === undefined) return expr;
    return value ? conditional.whenTrue : conditional.whenFalse;
  });
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.If) continue;
      const node = stmt as IfNode;
      const value = constantTruth(node.condition as ExprNode);
      if (value === undefined) continue;
      const arm = value
        ? node.thenBlock.statements
        : (node.elseBlock?.statements ?? []);
      list.splice(index, 1, ...arm);
      index--;
    }
  }
}

function constantTruth(condition: ExprNode): boolean | undefined {
  if (condition.kind === AstKind.Const) {
    const value = (condition as ConstExpr).value;
    return typeof value === "number" ? value !== 0 : undefined;
  }
  if (condition.kind !== AstKind.Binary) return undefined;
  const binary = condition as BinaryExpr;
  if (
    binary.left.kind !== AstKind.Const || binary.right.kind !== AstKind.Const
  ) return undefined;
  const left = (binary.left as ConstExpr).value;
  const right = (binary.right as ConstExpr).value;
  if (typeof left !== "number" || typeof right !== "number") return undefined;
  switch (binary.op) {
    case BinaryOperator.Eq:
      return left === right;
    case BinaryOperator.Ne:
      return left !== right;
    case BinaryOperator.Lt:
      return left < right;
    case BinaryOperator.Le:
      return left <= right;
    case BinaryOperator.Gt:
      return left > right;
    case BinaryOperator.Ge:
      return left >= right;
    default:
      return undefined;
  }
}

/** `b != 0` / `b == 0` where b is already a truth value is `b` / `!b`. */
function simplifyTruthTests(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Binary) return expr;
    const binary = expr as BinaryExpr;
    if (binary.op !== BinaryOperator.Eq && binary.op !== BinaryOperator.Ne) {
      return expr;
    }
    if (isZeroOrOne(binary.right) !== 0) return expr;
    const left = binary.left as ExprNode;
    const truthy = isBooleanShaped(left) ||
      left.javaType === "boolean";
    if (!truthy) return expr;
    return binary.op === BinaryOperator.Ne ? left : negate(left);
  });
}

/** `if (c) return true; return false` is `return c`. */
function foldBooleanReturns(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
): void {
  if (method?.returnDescriptor !== "Z") return;
  const lists = statementLists(fn.body);
  for (const list of lists) {
    const tail = trailingReturnGuard(list);
    if (!tail) continue;
    const { guard, inner, last } = tail;
    const a = isZeroOrOne(inner.expr);
    const b = isZeroOrOne(last.expr);
    if (a === undefined || b === undefined || a === b) continue;
    const condition = a === 1
      ? guard.condition as ExprNode
      : negate(guard.condition as ExprNode);
    list.splice(
      list.length - 2,
      2,
      new ReturnNode(guard.addrRange, annotateType(condition, "Z")),
    );
  }
}

/** A bare `return` closing a Unit function is implicit in Kotlin. */
function dropTrailingReturn(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
): void {
  if (method && method.returnDescriptor !== "V") return;
  const statements = fn.body.statements;
  const last = statements[statements.length - 1];
  if (last?.kind === AstKind.Return && !(last as ReturnNode).expr) {
    statements.pop();
  }
}

// -----------------------------------------------------------------------------
//  Returns, reachability, allocations, dead writes
// -----------------------------------------------------------------------------

/**
 * A Dalvik `return-void` carries no value. Reflow's native return fixups may
 * still attach a synthetic register or zero to it; strip those so Unit
 * functions render bare returns.
 */
function normalizeReturns(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
): void {
  if (!method || method.returnDescriptor !== "V") return;
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (const stmt of list) {
      if (stmt.kind !== AstKind.Return) continue;
      const expr = (stmt as ReturnNode).expr;
      if (expr && expr.kind !== AstKind.Call) {
        (stmt as ReturnNode).expr = undefined;
      }
    }
  }
}

/** Statements after a return or throw in the same list never run. */
function dropUnreachable(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    const stop = list.findIndex((stmt) =>
      stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw ||
      stmt.kind === AstKind.Break || stmt.kind === AstKind.Continue
    );
    if (stop >= 0 && stop + 1 < list.length) {
      const tail = list.slice(stop + 1);
      // Keep labels: another path may jump to them.
      if (tail.every((stmt) => stmt.kind !== AstKind.Label)) {
        list.splice(stop + 1);
      }
    }
  }
}

/** Results of pure JDK helpers evaluated for nothing (`Double.isNaN(x)`). */
function dropPureStatements(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.ExprStmt) continue;
      const method = callMethod((stmt as ExprStmtNode).expr);
      if (!method) continue;
      const pure = /^java\.lang\.(?:Double|Float)$/.test(method.owner) &&
        /^(?:isNaN|isInfinite|compare)$/.test(method.name);
      if (pure) {
        list.splice(index, 1);
        index--;
      }
    }
  }
}

/**
 * `if (c) { T } else { R }` where R ends in return/throw and T does not:
 * the else arm is a guard clause, `if (!c) { R }` followed by T.
 */
function flattenReturningElse(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.If) continue;
      const node = stmt as IfNode;
      if (!node.elseBlock) continue;
      const elseLast =
        node.elseBlock.statements[node.elseBlock.statements.length - 1];
      const thenLast =
        node.thenBlock.statements[node.thenBlock.statements.length - 1];
      const elseReturns = elseLast?.kind === AstKind.Return ||
        elseLast?.kind === AstKind.Throw;
      const thenReturns = thenLast?.kind === AstKind.Return ||
        thenLast?.kind === AstKind.Throw;
      if (!elseReturns || thenReturns) continue;
      if (node.elseBlock.statements.length > 2) continue;
      const guard = new IfNode(
        node.addrRange,
        negate(node.condition as ExprNode),
        node.elseBlock,
      );
      list.splice(index, 1, guard, ...node.thenBlock.statements);
    }
  }
}

/**
 * Dalvik allocates and constructs separately: `x = new T; ...; T.<init>(x,
 * args)`. Fold both into one `x = T(args)` at the constructor call (the
 * argument setup in between stays ahead of it).
 */
function foldAllocations(fn: FunctionNode): void {
  const lists = statementLists(fn.body);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      const write = variableWrite(stmt);
      if (write?.value?.kind !== AstKind.Call) continue;
      const allocation = write.value as CallExpr;
      if (allocation.func !== "__new_instance" || !allocation.allocationType) {
        continue;
      }
      const name = write.name;
      for (let at = index + 1; at < list.length; at++) {
        const candidate = list[at];
        if (candidate.kind !== AstKind.ExprStmt) {
          if (countNameReferences(candidate, name) > 0) break;
          if (
            candidate.kind === AstKind.If || candidate.kind === AstKind.Loop ||
            candidate.kind === AstKind.Return ||
            candidate.kind === AstKind.Throw ||
            candidate.kind === AstKind.Label || candidate.kind === AstKind.Goto
          ) break;
          continue;
        }
        const method = callMethod((candidate as ExprStmtNode).expr);
        if (!method) {
          if (countNameReferences(candidate, name) > 0) break;
          continue;
        }
        const call = (candidate as ExprStmtNode).expr as CallExpr;
        if (method.name !== "<init>" || varName(call.args[0]) !== name) {
          if (countNameReferences(candidate, name) > 0) break;
          continue;
        }
        const { args } = logicalArgs(call, method);
        const construct = new CallExpr(stmt.addrRange, "__construct", args);
        construct.allocationType = allocation.allocationType;
        construct.typeInfo = allocation.typeInfo;
        construct.javaType = allocation.javaType;
        (construct as any).constructed = method;
        (construct as any).constructorDescriptors = method.parameterDescriptors;
        const replacement = new AssignmentNode(
          candidate.addrRange,
          new VarRefExpr(stmt.addrRange, name),
          construct,
        );
        list.splice(at, 1, replacement);
        list.splice(index, 1);
        index--;
        break;
      }
    }
  }
}

/** `this as Owner` inside Owner is `this`. */
function dropSelfCasts(
  fn: FunctionNode,
  method: JavaMethodDescriptor | undefined,
): void {
  if (!method) return;
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Cast) return expr;
    const cast = expr as CastExpr;
    const target = cast.toType?.name;
    if (target !== method.owner) return expr;
    const inner = cast.expr as ExprNode;
    if (inner.kind === AstKind.VarRef && (inner as any).isThis) return inner;
    return expr;
  });
}
