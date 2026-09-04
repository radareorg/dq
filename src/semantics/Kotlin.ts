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
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  SwitchNode,
  ThrowNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import {
  type JavaMethodDescriptor,
  parseJavaMethodDescriptor,
} from "./JavaTypes.ts";
import {
  isKotlinUpcast,
  isReferenceDescriptor,
  kotlinIntrinsic,
  kotlinSourceType,
} from "./KotlinTypes.ts";
import { dalvikTypeInfo } from "./Dalvik.ts";
import { javaSourceType } from "./JavaTypes.ts";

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

/** Source-level facts recovered from one method body. */
export interface KotlinFunctionFacts {
  /** Machine register (or existing name) -> Kotlin parameter name. */
  parameterNames: Map<string, string>;
  /** Register holding an extension function's receiver (`<this>`). */
  extensionReceiver?: string;
  /** Registers proven non-null by a parameter check. */
  nonNullParameters: Set<string>;
  /** A reference-typed return statement returns the literal null. */
  returnsNull: boolean;
}

/** Statement-list visitor over every nested block of a function body. */
function statementLists(node: AstNode, out: AstNode[][]): void {
  switch (node.kind) {
    case AstKind.Block:
      out.push((node as BlockNode).statements);
      for (const stmt of (node as BlockNode).statements) {
        statementLists(stmt, out);
      }
      break;
    case AstKind.If: {
      const n = node as IfNode;
      statementLists(n.thenBlock, out);
      if (n.elseBlock) statementLists(n.elseBlock, out);
      break;
    }
    case AstKind.Loop: {
      const n = node as LoopNode;
      if (n.init) statementLists(n.init, out);
      if (n.iter) statementLists(n.iter, out);
      statementLists(n.body, out);
      break;
    }
    case AstKind.Switch:
      for (const c of (node as SwitchNode).cases) statementLists(c.body, out);
      break;
    case AstKind.SwitchCase:
      statementLists((node as any).body, out);
      break;
    case AstKind.Try: {
      const n = node as TryNode;
      statementLists(n.tryBlock, out);
      if (n.catchBlock) statementLists(n.catchBlock, out);
      if (n.finallyBlock) statementLists(n.finallyBlock, out);
      for (const clause of n.catchClauses) {
        if (clause.body) statementLists(clause.body, out);
      }
      break;
    }
  }
}

interface ListParent {
  list: AstNode[];
  index: number;
  node: AstNode;
}

/** Enclosing statement (and its list) of every nested statement list. */
function buildParents(fn: FunctionNode): Map<AstNode[], ListParent> {
  const parents = new Map<AstNode[], ListParent>();
  const visit = (list: AstNode[]): void => {
    list.forEach((stmt, index) => {
      const children: AstNode[][] = [];
      statementListsOf(stmt, children);
      for (const child of children) {
        parents.set(child, { list, index, node: stmt });
        visit(child);
      }
    });
  };
  visit(fn.body.statements);
  return parents;
}

/** Direct child statement lists of one statement (not recursive). */
function statementListsOf(node: AstNode, out: AstNode[][]): void {
  switch (node.kind) {
    case AstKind.If: {
      const n = node as IfNode;
      out.push(n.thenBlock.statements);
      if (n.elseBlock) out.push(n.elseBlock.statements);
      break;
    }
    case AstKind.Loop: {
      const n = node as LoopNode;
      if (n.init?.kind === AstKind.Block) {
        out.push((n.init as BlockNode).statements);
      }
      if (n.iter?.kind === AstKind.Block) {
        out.push((n.iter as BlockNode).statements);
      }
      out.push(n.body.statements);
      break;
    }
    case AstKind.Switch:
      for (const c of (node as SwitchNode).cases) out.push(c.body.statements);
      break;
    case AstKind.Try: {
      const n = node as TryNode;
      out.push(n.tryBlock.statements);
      if (n.catchBlock) out.push(n.catchBlock.statements);
      if (n.finallyBlock) out.push(n.finallyBlock.statements);
      for (const clause of n.catchClauses) {
        if (clause.body) out.push(clause.body.statements);
      }
      break;
    }
  }
}

/**
 * True when the value `name` holds after `list[index]` is never read: every
 * path from there writes it first, or ends the function. Control leaving a
 * nested list continues in the enclosing statement's list; a loop body
 * re-enters through the loop's iterator/condition/body.
 */
function deadAfter(
  list: AstNode[],
  index: number,
  name: string,
  parents: Map<AstNode[], ListParent>,
): boolean {
  let current = list;
  let at = index;
  for (let depth = 0; depth < 64; depth++) {
    for (let i = at + 1; i < current.length; i++) {
      const stmt = current[i];
      const access = firstAccess(stmt, name);
      if (access === "read") return false;
      if (access === "write") return true;
      if (stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw) {
        return true;
      }
      if (stmt.kind === AstKind.Continue || stmt.kind === AstKind.Break) break;
    }
    const parent = parents.get(current);
    if (!parent) return true;
    if (parent.node.kind === AstKind.Loop) {
      const loop = parent.node as LoopNode;
      // Re-entry: iterator, condition, then the body from its start. A
      // write there covers the next iteration; the exit path is checked
      // below like any other continuation.
      let covered = false;
      for (const part of [loop.iter, loop.condition, loop.body]) {
        const access = firstAccess(part, name);
        if (access === "read") return false;
        if (access === "write") {
          covered = true;
          break;
        }
      }
      if (!covered && loop.loopType !== LoopType.DoWhile) {
        // A while/for loop re-evaluates its condition before exiting.
        const access = firstAccess(loop.condition, name);
        if (access === "read") return false;
      }
    }
    current = parent.list;
    at = parent.index;
  }
  return false;
}

/** Depth-first expression rewrite over a whole statement tree. */
function rewriteExpressions(
  node: any,
  rewrite: (expr: ExprNode, parent: any, key: string | number) => ExprNode,
  parent?: any,
  key?: string | number,
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      rewriteExpressions(node[i], rewrite, node, i);
    }
    return;
  }
  for (const [childKey, value] of Object.entries(node)) {
    if (
      childKey === "kind" || childKey === "addrRange" ||
      childKey === "typeInfo" ||
      childKey === "annotation" || childKey === "toType" ||
      childKey === "typeDesc"
    ) continue;
    if (value && typeof value === "object") {
      rewriteExpressions(value, rewrite, node, childKey);
    }
  }
  if (isExpression(node) && parent !== undefined && key !== undefined) {
    const replacement = rewrite(node as ExprNode, parent, key);
    if (replacement !== node) parent[key] = replacement;
  }
}

function isExpression(node: any): boolean {
  switch (node?.kind) {
    case AstKind.Const:
    case AstKind.VarRef:
    case AstKind.MemberAccess:
    case AstKind.ArrayAccess:
    case AstKind.Unary:
    case AstKind.Binary:
    case AstKind.Call:
    case AstKind.Cast:
    case AstKind.Deref:
    case AstKind.Conditional:
    case AstKind.EnumConst:
      return true;
    default:
      return false;
  }
}

function countVarRefs(node: any, name: string): number {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) {
    return node.reduce((sum, item) => sum + countVarRefs(item, name), 0);
  }
  let count = node.kind === AstKind.VarRef && node.name === name ? 1 : 0;
  if (node.kind === AstKind.VariableDecl && node.name === name) count++;
  for (const [key, value] of Object.entries(node)) {
    if (key === "addrRange" || key === "typeInfo") continue;
    if (value && typeof value === "object") count += countVarRefs(value, name);
  }
  return count;
}

function annotateType(node: ExprNode, descriptor: string): ExprNode {
  node.typeInfo = dalvikTypeInfo(descriptor);
  (node as any).javaType = node.typeInfo.name;
  return node;
}

function callMethod(
  node: AstNode | undefined,
): JavaMethodDescriptor | undefined {
  if (!node || node.kind !== AstKind.Call) return undefined;
  return parseJavaMethodDescriptor((node as CallExpr).func);
}

function isStaticCall(call: CallExpr, method: JavaMethodDescriptor): boolean {
  const kind = String(call.callKind || "").toLowerCase();
  if (kind) return kind.includes("static");
  return call.args.length === method.parameterTypes.length;
}

/** Logical (source-level) arguments of a call: receiver removed. */
function logicalArgs(
  call: CallExpr,
  method: JavaMethodDescriptor,
): { receiver?: ExprNode; args: ExprNode[] } {
  const raw = [...call.args];
  const receiver = isStaticCall(call, method) ? undefined : raw.shift();
  const args: ExprNode[] = [];
  for (const descriptor of method.parameterDescriptors) {
    const value = raw.shift();
    if (value) args.push(value);
    if (descriptor === "J" || descriptor === "D") raw.shift();
  }
  args.push(...raw);
  return { receiver, args };
}

function varName(node: AstNode | undefined): string | undefined {
  return node?.kind === AstKind.VarRef ? (node as VarRefExpr).name : undefined;
}

function isNullConstant(node: AstNode | undefined): boolean {
  return node?.kind === AstKind.Const &&
    ((node as ConstExpr).value === 0 || (node as ConstExpr).value === "null");
}

/**
 * Resolve a call argument that names a register to the string constant most
 * recently assigned to it in the same list; the assignment is removed when
 * that was its only use. kotlinc materializes every intrinsic message this
 * way (`const-string v0, "name"; invoke-static {v3, v0}`).
 */
function resolveStringArgument(
  list: AstNode[],
  index: number,
  arg: ExprNode | undefined,
  fn: FunctionNode,
): string | undefined {
  if (arg?.kind === AstKind.Const) {
    const value = (arg as ConstExpr).value;
    return typeof value === "string" ? value : undefined;
  }
  const name = varName(arg);
  if (!name) return undefined;
  for (let i = index - 1; i >= 0; i--) {
    const stmt = list[i];
    let target: string | undefined;
    let value: AstNode | undefined;
    if (stmt.kind === AstKind.Assignment) {
      target = varName((stmt as AssignmentNode).target);
      value = (stmt as AssignmentNode).value;
    } else if (stmt.kind === AstKind.VariableDecl) {
      target = (stmt as VariableDeclNode).name;
      value = (stmt as VariableDeclNode).initializer;
    }
    if (target !== name) continue;
    if (value?.kind !== AstKind.Const) return undefined;
    const text = (value as ConstExpr).value;
    if (typeof text !== "string") return undefined;
    // Two uses: the definition itself and this argument.
    if (countVarRefs(fn.body, name) <= 2) list.splice(i, 1);
    return text;
  }
  return undefined;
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
  const step = (name: string, pass: () => void): void => {
    pass();
    if (trace) trace(name);
  };
  step("normalizeReturns", () => normalizeReturns(fn, method));
  step("foldIntrinsicStatements", () => foldIntrinsicStatements(fn, facts));
  step("rewriteIntrinsicExpressions", () => rewriteIntrinsicExpressions(fn));
  step("foldJdkIdioms", () => foldJdkIdioms(fn));
  step("dropUnreachable", () => dropUnreachable(fn));
  step("dropPureStatements", () => dropPureStatements(fn));
  step("simplifyTruthTests", () => simplifyTruthTests(fn));
  step("structureSkipGotos", () => structureSkipGotos(fn));
  step("mergeNestedIfs", () => mergeNestedIfs(fn));
  step("flattenReturningElse", () => flattenReturningElse(fn));
  step(
    "substituteRegionConstants",
    () => substituteRegionConstants(fn, protectedNames),
  );
  step("foldAllocations", () => foldAllocations(fn));
  step("foldStringBuilders", () => foldStringBuilders(fn));
  step("foldArrayLiterals", () => foldArrayLiterals(fn));
  step("foldPropertyAccess", () => foldPropertyAccess(fn));
  step("simplifyCompanions", () => simplifyCompanions(fn));
  step("dropSelfCasts", () => dropSelfCasts(fn, method));
  // The value-level folds feed each other (a fold exposes a single-use
  // temporary, its inlining exposes a fold); two rounds settle them.
  for (let round = 0; round < 2; round++) {
    step(
      "substituteRegionConstants",
      () => substituteRegionConstants(fn, protectedNames),
    );
    step("foldConstantConditions", () => foldConstantConditions(fn));
    step("foldJdkIdioms", () => foldJdkIdioms(fn));
    step("simplifyTruthTests", () => simplifyTruthTests(fn));
    step("structureSkipGotos", () => structureSkipGotos(fn));
    step("mergeNestedIfs", () => mergeNestedIfs(fn));
    step("flattenReturningElse", () => flattenReturningElse(fn));
    step("dropRedundantCopies", () => dropRedundantCopies(fn));
    step("dropSelfUpcasts", () => dropSelfUpcasts(fn, typeOf));
    step("foldCopies", () => foldCopies(fn, protectedNames, typeOf));
    step("reuseCastLocals", () => reuseCastLocals(fn));
    step("inlineSingleUseTemporaries", () => inlineSingleUseTemporaries(fn));
    step("dropDeadWrites", () => dropDeadWrites(fn, protectedNames));
    step("foldConditionalAssignments", () => foldConditionalAssignments(fn));
    step(
      "foldBooleanMaterialization",
      () => foldBooleanMaterialization(fn, method),
    );
    step("foldGuardReturn", () => foldGuardReturn(fn));
    step(
      "foldBooleanMaterialization",
      () => foldBooleanMaterialization(fn, method),
    );
    step("foldNullIdioms", () => foldNullIdioms(fn, typeOf));
    step("foldBooleanReturns", () => foldBooleanReturns(fn, method));
    step("dropUnreachable", () => dropUnreachable(fn));
  }
  step("dropTrailingReturn", () => dropTrailingReturn(fn, method));

  if (method && isReferenceDescriptor(method.returnDescriptor)) {
    const lists: AstNode[][] = [];
    statementLists(fn.body, lists);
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

export type RegisterTypeTable = (name: string) => string | undefined;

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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (const stmt of list) {
      let target: string | undefined;
      let value: AstNode | undefined;
      if (stmt.kind === AstKind.Assignment) {
        target = varName((stmt as AssignmentNode).target);
        value = (stmt as AssignmentNode).value;
      } else if (stmt.kind === AstKind.VariableDecl) {
        target = (stmt as VariableDeclNode).name;
        value = (stmt as VariableDeclNode).initializer;
      }
      if (!target || !value) continue;
      const javaType = (value as any).javaType;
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

/** True when a type spelling (descriptor or Java name) denotes a reference. */
export function isReferenceTypeName(type: string | undefined): boolean {
  if (!type) return false;
  if (isReferenceDescriptor(type)) return true;
  if (
    /^(?:int|long|short|byte|char|boolean|float|double|void|I|J|S|B|C|Z|F|D|V)$/
      .test(type)
  ) {
    return false;
  }
  return /^[A-Za-z_$][A-Za-z0-9_$.]*(?:\[\])*$/.test(type) &&
    !/^(?:int|uint|size|ssize)/.test(type);
}

// -----------------------------------------------------------------------------
//  Intrinsics
// -----------------------------------------------------------------------------

function foldIntrinsicStatements(
  fn: FunctionNode,
  facts: KotlinFunctionFacts,
): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.ExprStmt) continue;
      const call = (stmt as ExprStmtNode).expr;
      const method = callMethod(call);
      if (!method) continue;
      const intrinsic = kotlinIntrinsic(method.owner, method.name);
      if (!intrinsic) continue;
      const args = (call as CallExpr).args;
      switch (intrinsic.kind) {
        case "check-parameter": {
          const register = varName(args[0]);
          const name = resolveStringArgument(list, index, args[1], fn);
          // The message removal may have shifted this statement.
          const at = list.indexOf(stmt);
          if (register) {
            facts.nonNullParameters.add(register);
            if (name === "<this>") facts.extensionReceiver = register;
            else if (name === "<set-?>") {
              facts.parameterNames.set(register, "value");
            } else if (name) facts.parameterNames.set(register, name);
          }
          list.splice(at, 1);
          index = at - 1;
          break;
        }
        case "check-expression":
        case "check-field": {
          resolveStringArgument(list, index, args[1], fn);
          const at = list.indexOf(stmt);
          list.splice(at, 1);
          index = at - 1;
          break;
        }
        case "check-not-null": {
          // `x!!` as a statement keeps the assertion visible.
          const target = args[0];
          if (target) {
            const assertion = new CallExpr(stmt.addrRange, "__not_null", [
              target,
            ]);
            assertion.typeInfo = target.typeInfo;
            (assertion as any).javaType = (target as any).javaType;
            list[index] = new ExprStmtNode(stmt.addrRange, assertion);
          }
          break;
        }
        case "throw-uninitialized": {
          const name = resolveStringArgument(list, index, args[0], fn) ??
            "property";
          const at = list.indexOf(stmt);
          const error = new CallExpr(
            stmt.addrRange,
            "__uninitialized_property",
            [new ConstExpr(stmt.addrRange, name)],
          );
          list[at] = new ThrowNode(stmt.addrRange, error);
          index = at;
          break;
        }
        default:
          break;
      }
    }
  }
}

/**
 * `Double.compare(a, b) op 0` is `a op b`; d8's
 * `$$ExternalSyntheticBackport0.m(x)` is the backported `x.hashCode()`.
 */
function foldJdkIdioms(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind === AstKind.Binary) {
      const binary = expr as BinaryExpr;
      const compare = callMethod(binary.left);
      if (
        compare &&
        /^java\.lang\.(?:Double|Float|Long|Integer|Boolean|Character)$/.test(
          compare.owner,
        ) &&
        compare.name === "compare" &&
        compare.parameterDescriptors.length === 2 &&
        isZeroOrOne(binary.right) === 0 &&
        [
          BinaryOperator.Eq,
          BinaryOperator.Ne,
          BinaryOperator.Lt,
          BinaryOperator.Le,
          BinaryOperator.Gt,
          BinaryOperator.Ge,
        ]
          .includes(binary.op)
      ) {
        const [a, b] = logicalArgs(binary.left as CallExpr, compare).args;
        if (a && b) {
          return annotateType(
            new BinaryExpr(binary.addrRange, binary.op, a, b),
            "Z",
          );
        }
      }
      return expr;
    }
    if (expr.kind !== AstKind.Call) return expr;
    const call = expr as CallExpr;
    const method = callMethod(call);
    if (!method) return expr;
    if (
      /\$\$ExternalSyntheticBackport\d+$/.test(method.owner) &&
      method.parameterDescriptors.length === 1 &&
      method.returnDescriptor === "I" && call.args.length === 1
    ) {
      const hash = new CallExpr(call.addrRange, "__hash_code", [call.args[0]]);
      return annotateType(hash, "I");
    }
    return expr;
  });
}

function rewriteIntrinsicExpressions(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Call) return expr;
    const call = expr as CallExpr;
    const method = callMethod(call);
    if (!method) return expr;
    const intrinsic = kotlinIntrinsic(method.owner, method.name);
    if (!intrinsic) return expr;
    switch (intrinsic.kind) {
      case "are-equal":
        if (call.args.length === 2) {
          return annotateType(
            new BinaryExpr(
              call.addrRange,
              BinaryOperator.Eq,
              call.args[0],
              call.args[1],
            ),
            "Z",
          );
        }
        return expr;
      case "string-plus":
        if (call.args.length === 2) {
          return annotateType(
            new BinaryExpr(
              call.addrRange,
              BinaryOperator.Add,
              call.args[0],
              call.args[1],
            ),
            "Ljava/lang/String;",
          );
        }
        return expr;
      case "compare":
        if (call.args.length >= 2) {
          const compare = new CallExpr(
            call.addrRange,
            "__compare",
            call.args.slice(0, 2),
          );
          return annotateType(compare, "I");
        }
        return expr;
      default:
        return expr;
    }
  });
}

// -----------------------------------------------------------------------------
//  String templates
// -----------------------------------------------------------------------------

function isAllocationOf(node: AstNode | undefined, type: string): boolean {
  return node?.kind === AstKind.Call &&
    (node as CallExpr).allocationType === type;
}

function stringBuilderCall(
  node: AstNode | undefined,
  name: string,
): { call: CallExpr; method: JavaMethodDescriptor } | undefined {
  const method = callMethod(node);
  if (!method || method.name !== name) return undefined;
  if (method.owner !== "java.lang.StringBuilder") return undefined;
  return { call: node as CallExpr, method };
}

/**
 * `sb = StringBuilder(); sb = sb.append(a); ...; s = sb.toString()` is one
 * string template. Statements between the appends that do not touch the
 * builder stay in place ahead of the folded assignment.
 */
function foldStringBuilders(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let start = 0; start < list.length; start++) {
      const folded = foldStringBuilderAt(list, start);
      if (folded) start = folded - 1;
    }
  }
}

function foldStringBuilderAt(
  list: AstNode[],
  start: number,
): number | undefined {
  const first = list[start];
  let builder: string | undefined;
  let construction: CallExpr | undefined;
  if (first.kind === AstKind.Assignment) {
    const assignment = first as AssignmentNode;
    if (isAllocationOf(assignment.value, "Ljava/lang/StringBuilder;")) {
      builder = varName(assignment.target);
      construction = assignment.value as CallExpr;
    }
  } else if (first.kind === AstKind.VariableDecl) {
    const declaration = first as VariableDeclNode;
    if (isAllocationOf(declaration.initializer, "Ljava/lang/StringBuilder;")) {
      builder = declaration.name;
      construction = declaration.initializer as CallExpr;
    }
  }
  if (!builder) return undefined;

  const parts: ExprNode[] = [];
  const consumed: number[] = [start];
  let alias = builder;
  let initialized = false;
  if (construction && (construction as any).constructed) {
    // Already folded with its constructor: a string argument seeds the text.
    const descriptors: string[] =
      (construction as any).constructorDescriptors ?? [];
    if (
      construction.args.length === 1 && descriptors[0] === "Ljava/lang/String;"
    ) {
      parts.push(construction.args[0]);
    } else if (construction.args.length > 0) {
      return undefined;
    }
    initialized = true;
  }
  for (let index = start + 1; index < list.length; index++) {
    const stmt = list[index];
    if (stmt.kind === AstKind.ExprStmt) {
      const init = stringBuilderCall((stmt as ExprStmtNode).expr, "<init>");
      if (init && varName(init.call.args[0]) === alias && !initialized) {
        initialized = true;
        const { args } = logicalArgs(init.call, init.method);
        if (
          args.length === 1 &&
          init.method.parameterDescriptors[0] === "Ljava/lang/String;"
        ) {
          parts.push(args[0]);
        } else if (args.length > 0) {
          return undefined;
        }
        consumed.push(index);
        continue;
      }
      const append = stringBuilderCall((stmt as ExprStmtNode).expr, "append");
      if (append && varName(append.call.args[0]) === alias) {
        parts.push(...typedAppendArgs(append.call, append.method));
        consumed.push(index);
        continue;
      }
    }
    if (
      stmt.kind === AstKind.Assignment || stmt.kind === AstKind.VariableDecl
    ) {
      const target = stmt.kind === AstKind.Assignment
        ? varName((stmt as AssignmentNode).target)
        : (stmt as VariableDeclNode).name;
      const value = stmt.kind === AstKind.Assignment
        ? (stmt as AssignmentNode).value
        : (stmt as VariableDeclNode).initializer;
      const append = stringBuilderCall(value, "append");
      if (append && varName(append.call.args[0]) === alias && target) {
        parts.push(...typedAppendArgs(append.call, append.method));
        consumed.push(index);
        alias = target;
        continue;
      }
      const toString = stringBuilderCall(value, "toString");
      if (toString && varName(toString.call.args[0]) === alias && initialized) {
        const template = buildTemplate(first.addrRange, parts);
        if (stmt.kind === AstKind.Assignment) {
          (stmt as AssignmentNode).value = template;
        } else {
          (stmt as VariableDeclNode).initializer = template;
        }
        for (const at of consumed.sort((a, b) => b - a)) list.splice(at, 1);
        return index - consumed.length + 1;
      }
    }
    if (stmt.kind === AstKind.Return) {
      const toString = stringBuilderCall((stmt as ReturnNode).expr, "toString");
      if (toString && varName(toString.call.args[0]) === alias && initialized) {
        (stmt as ReturnNode).expr = buildTemplate(first.addrRange, parts);
        for (const at of consumed.sort((a, b) => b - a)) list.splice(at, 1);
        return index - consumed.length + 1;
      }
    }
    // Any other statement may stay in place only if it ignores the builder.
    if (countVarRefs(stmt, alias) > 0 || countVarRefs(stmt, builder) > 0) {
      return undefined;
    }
    if (
      stmt.kind === AstKind.If || stmt.kind === AstKind.Loop ||
      stmt.kind === AstKind.Switch || stmt.kind === AstKind.Try ||
      stmt.kind === AstKind.Goto || stmt.kind === AstKind.Label ||
      stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw
    ) return undefined;
  }
  return undefined;
}

/** `append(C)` of a literal is a character part, not a number. */
function typedAppendArgs(
  call: CallExpr,
  method: JavaMethodDescriptor,
): ExprNode[] {
  const { args } = logicalArgs(call, method);
  return args.map((arg, index) => {
    const descriptor = method.parameterDescriptors[index];
    if (
      descriptor && arg.kind === AstKind.Const &&
      typeof (arg as ConstExpr).value === "number" && !(arg as any).javaType
    ) {
      return annotateType(arg, descriptor);
    }
    return arg;
  });
}

function buildTemplate(range: [number, number], parts: ExprNode[]): CallExpr {
  const template = new CallExpr(range, "__string_template", parts);
  return annotateType(template, "Ljava/lang/String;") as CallExpr;
}

// -----------------------------------------------------------------------------
//  Array literals
// -----------------------------------------------------------------------------

/** `a = new T[n]; a[0] = e0; ... a[n-1] = e(n-1)` is one array literal. */
function foldArrayLiterals(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let start = 0; start < list.length; start++) {
      const stmt = list[start];
      let name: string | undefined;
      let allocation: CallExpr | undefined;
      if (stmt.kind === AstKind.Assignment) {
        const a = stmt as AssignmentNode;
        if (
          a.value.kind === AstKind.Call &&
          (a.value as CallExpr).func === "__new_array"
        ) {
          name = varName(a.target);
          allocation = a.value as CallExpr;
        }
      } else if (stmt.kind === AstKind.VariableDecl) {
        const d = stmt as VariableDeclNode;
        if (
          d.initializer?.kind === AstKind.Call &&
          (d.initializer as CallExpr).func === "__new_array"
        ) {
          name = d.name;
          allocation = d.initializer as CallExpr;
        }
      }
      if (!name || !allocation) continue;
      const size = allocation.args[0];
      if (
        size?.kind !== AstKind.Const ||
        typeof (size as ConstExpr).value !== "number"
      ) continue;
      const length = (size as ConstExpr).value as number;
      if (length <= 0 || length > 64) continue;
      const elements: ExprNode[] = [];
      let index = start + 1;
      for (; index < list.length && elements.length < length; index++) {
        const next = list[index];
        if (next.kind !== AstKind.Assignment) break;
        const target = (next as AssignmentNode).target;
        if (target.kind !== AstKind.ArrayAccess) break;
        const access = target as ArrayAccessExpr;
        if (varName(access.array) !== name) break;
        if (
          access.index.kind !== AstKind.Const ||
          (access.index as ConstExpr).value !== elements.length
        ) break;
        elements.push((next as AssignmentNode).value as ExprNode);
      }
      if (elements.length !== length) continue;
      const literal = new CallExpr(stmt.addrRange, "__array_literal", elements);
      literal.allocationType = allocation.allocationType;
      literal.typeInfo = allocation.typeInfo;
      (literal as any).javaType = (allocation as any).javaType;
      (literal as any).arrayLiteral = true;
      if (stmt.kind === AstKind.Assignment) {
        (stmt as AssignmentNode).value = literal;
      } else (stmt as VariableDeclNode).initializer = literal;
      list.splice(start + 1, length);
    }
  }
}

// -----------------------------------------------------------------------------
//  Properties
// -----------------------------------------------------------------------------

function propertyName(method: JavaMethodDescriptor): string | undefined {
  const getter = method.name.match(/^get([A-Z].*)$/);
  if (
    getter && method.parameterDescriptors.length === 0 &&
    method.returnDescriptor !== "V"
  ) {
    if (method.name === "getClass") return "javaClass";
    return getter[1][0].toLowerCase() + getter[1].slice(1);
  }
  if (
    /^is[A-Z]/.test(method.name) && method.parameterDescriptors.length === 0 &&
    method.returnDescriptor === "Z"
  ) return method.name;
  return undefined;
}

/**
 * Instance getters become property reads and statement-level setters become
 * property writes. This mirrors how Kotlin source spells both Kotlin and Java
 * accessors, so it applies to every owner.
 */
function foldPropertyAccess(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.ExprStmt) continue;
      const call = (stmt as ExprStmtNode).expr;
      const method = callMethod(call);
      if (!method || isStaticCall(call as CallExpr, method)) continue;
      const setter = method.name.match(/^set([A-Z].*)$/);
      if (!setter || method.parameterDescriptors.length !== 1) continue;
      const { receiver, args } = logicalArgs(call as CallExpr, method);
      if (!receiver || args.length !== 1) continue;
      const name = setter[1][0].toLowerCase() + setter[1].slice(1);
      const target = new MemberAccessExpr(stmt.addrRange, receiver, name);
      annotateType(target, method.parameterDescriptors[0]);
      (target as any).propertyAccess = true;
      list[index] = new AssignmentNode(stmt.addrRange, target, args[0]);
    }
  }
  rewriteExpressions(fn.body, (expr) => {
    if (expr.kind !== AstKind.Call) return expr;
    const call = expr as CallExpr;
    const method = callMethod(call);
    if (!method || isStaticCall(call, method)) return expr;
    const name = propertyName(method);
    if (!name) return expr;
    const { receiver, args } = logicalArgs(call, method);
    if (!receiver || args.length !== 0) return expr;
    const access = new MemberAccessExpr(call.addrRange, receiver, name);
    annotateType(access, method.returnDescriptor);
    (access as any).propertyAccess = true;
    return access;
  });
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
      (conditional as any).javaType = (thenAssign.value as any).javaType ??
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

function negate(condition: ExprNode): ExprNode {
  if (condition.kind === AstKind.Binary) {
    const binary = condition as BinaryExpr;
    const flipped: Partial<Record<BinaryOperator, BinaryOperator>> = {
      [BinaryOperator.Eq]: BinaryOperator.Ne,
      [BinaryOperator.Ne]: BinaryOperator.Eq,
      [BinaryOperator.Lt]: BinaryOperator.Ge,
      [BinaryOperator.Ge]: BinaryOperator.Lt,
      [BinaryOperator.Gt]: BinaryOperator.Le,
      [BinaryOperator.Le]: BinaryOperator.Gt,
    };
    const op = flipped[binary.op];
    if (op) {
      return new BinaryExpr(
        binary.addrRange,
        op,
        binary.left as ExprNode,
        binary.right as ExprNode,
        binary.typeInfo,
      );
    }
  }
  if (
    condition.kind === AstKind.Unary &&
    (condition as UnaryExpr).op === UnaryOperator.LogicalNot
  ) return (condition as UnaryExpr).operand;
  return new UnaryExpr(
    condition.addrRange,
    UnaryOperator.LogicalNot,
    condition,
  );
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
      (node as any).javaType === "boolean" || (node.kind === AstKind.Binary && [
        BinaryOperator.Eq,
        BinaryOperator.Ne,
        BinaryOperator.Lt,
        BinaryOperator.Le,
        BinaryOperator.Gt,
        BinaryOperator.Ge,
        BinaryOperator.InstanceOf,
        BinaryOperator.LogAnd,
        BinaryOperator.LogOr,
      ].includes((node as BinaryExpr).op));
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

  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
      const parents = buildParents(fn);
      if (!deadAfter(list, index + 2, name, parents)) continue;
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
    const presentType = (present as any).javaType ??
      (present.typeInfo as any)?.name;
    const absentIsNull = isNullConstant(absent) &&
      (isReferenceTypeName(presentType) || varName(present) === test.name);
    if (varName(present) === test.name) {
      const elvis = new CallExpr(range, "__elvis", [present, absent]);
      elvis.typeInfo = conditional.typeInfo;
      (elvis as any).javaType = (conditional as any).javaType;
      return elvis;
    }
    if (receiverName(present) === test.name) {
      markSafeCall(present);
      if (absentIsNull) return present;
      const elvis = new CallExpr(range, "__elvis", [present, absent]);
      elvis.typeInfo = conditional.typeInfo;
      (elvis as any).javaType = (conditional as any).javaType;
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
      (singleton as any).javaType = (access as any).javaType;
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

function containsGotoTo(node: any, label: string): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) => containsGotoTo(item, label));
  }
  if (isGotoTo(node, label)) return true;
  return Object.entries(node).some(([key, value]) =>
    key !== "addrRange" && key !== "typeInfo" && value &&
    typeof value === "object" &&
    containsGotoTo(value, label)
  );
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
    const lists: AstNode[][] = [];
    statementLists(fn.body, lists);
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
        node = node;
      }
    }
  }
}

function writesRegister(node: any, name: string): boolean {
  if (!node || typeof node !== "object") return false;
  if (Array.isArray(node)) {
    return node.some((item) => writesRegister(item, name));
  }
  if (node.kind === AstKind.Assignment && varName(node.target) === name) {
    return true;
  }
  if (
    node.kind === AstKind.VariableDecl && node.name === name && node.initializer
  ) return true;
  return Object.entries(node).some(([key, value]) =>
    key !== "addrRange" && key !== "typeInfo" && value &&
    typeof value === "object" &&
    writesRegister(value, name)
  );
}

function replaceReads(node: any, name: string, value: ExprNode): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      if (node[i]?.kind === AstKind.VarRef && node[i].name === name) {
        node[i] = value;
      } else replaceReads(node[i], name, value);
    }
    return;
  }
  for (const [key, child] of Object.entries(node)) {
    if (key === "addrRange" || key === "typeInfo") continue;
    if (key === "target" && node.kind === AstKind.Assignment) {
      // An indexed or member store still reads its base and index.
      if ((child as any)?.kind !== AstKind.VarRef) {
        replaceReads(child, name, value);
      }
      continue;
    }
    if (child && typeof child === "object") {
      if (
        (child as any).kind === AstKind.VarRef && (child as any).name === name
      ) node[key] = value;
      else replaceReads(child, name, value);
    }
  }
}

/**
 * A literal written to a register at the top level of a statement list is
 * that literal for every read up to the next write of the register (the
 * write dominates the rest of the list). Dalvik keeps `const` results in
 * registers for a while; the source spelled them inline.
 */
function substituteRegionConstants(
  fn: FunctionNode,
  protectedNames: Set<string>,
): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      let name: string | undefined;
      let value: AstNode | undefined;
      if (stmt.kind === AstKind.Assignment) {
        name = varName((stmt as AssignmentNode).target);
        value = (stmt as AssignmentNode).value;
      } else if (stmt.kind === AstKind.VariableDecl) {
        name = (stmt as VariableDeclNode).name;
        value = (stmt as VariableDeclNode).initializer;
      }
      if (!name || !value || protectedNames.has(name)) continue;
      if (
        value.kind !== AstKind.Const ||
        (value as ConstExpr).literalKind === "class"
      ) continue;
      const literal = (value as ConstExpr).value;
      if (
        typeof literal !== "string" &&
        !(typeof literal === "number" && Number.isInteger(literal))
      ) continue;
      // Region: following statements up to (excluding) the next writer.
      let end = index + 1;
      while (end < list.length && !writesRegister(list[end], name)) end++;
      const region = list.slice(index + 1, end);
      // A loop in the region reads the register on every iteration but the
      // constant still holds: nothing in the region writes it.
      for (const target of region) {
        replaceReads(target, name, value as ExprNode);
      }
      const next = list[end];
      if (
        next?.kind === AstKind.Assignment &&
        varName((next as AssignmentNode).target) === name
      ) {
        replaceReads((next as AssignmentNode).value, name, value as ExprNode);
        if (
          (next as AssignmentNode).value?.kind === AstKind.VarRef &&
          ((next as AssignmentNode).value as VarRefExpr).name === name
        ) {
          (next as AssignmentNode).value = value as ExprNode;
        }
      }
      // The write is dead when no read of it survives.
      if (deadAfter(list, index, name, buildParents(fn))) {
        list.splice(index, 1);
        index--;
      }
    }
  }
}

function countWritesOf(node: any, name: string): number {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) {
    return node.reduce((sum, item) => sum + countWritesOf(item, name), 0);
  }
  let count = 0;
  if (node.kind === AstKind.Assignment && varName(node.target) === name) {
    count++;
  }
  if (node.kind === AstKind.VariableDecl && node.name === name) count++;
  for (const [key, value] of Object.entries(node)) {
    if (key === "addrRange" || key === "typeInfo") continue;
    if (value && typeof value === "object") count += countWritesOf(value, name);
  }
  return count;
}

/**
 * `x = E; return x` and `x = E; throw x` read as `return E` when x has no
 * other use; likewise a temporary consumed as the first argument of the next
 * statement's call. E moves one statement later, past nothing.
 */
function inlineSingleUseTemporaries(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index + 1 < list.length; index++) {
      const stmt = list[index];
      let name: string | undefined;
      let value: ExprNode | undefined;
      if (stmt.kind === AstKind.Assignment) {
        name = varName((stmt as AssignmentNode).target);
        value = (stmt as AssignmentNode).value as ExprNode;
      } else if (stmt.kind === AstKind.VariableDecl) {
        name = (stmt as VariableDeclNode).name;
        value = (stmt as VariableDeclNode).initializer as ExprNode | undefined;
      }
      if (!name || !value) continue;
      // A pure value may move past statements that neither touch the
      // register nor have effects; an impure one only to the next statement.
      let consumerIndex = index + 1;
      if (isPureValue(value)) {
        while (
          consumerIndex < list.length &&
          countVarRefs(list[consumerIndex], name) === 0 &&
          isPureStatement(list[consumerIndex])
        ) consumerIndex++;
      }
      const next = list[consumerIndex];
      if (!next) continue;
      const consumerExpr = next.kind === AstKind.Return
        ? (next as ReturnNode).expr
        : next.kind === AstKind.Throw
        ? (next as ThrowNode).expr
        : next.kind === AstKind.Assignment
        ? (next as AssignmentNode).value
        : next.kind === AstKind.ExprStmt
        ? (next as ExprStmtNode).expr
        : next.kind === AstKind.If
        ? (next as IfNode).condition
        : next.kind === AstKind.Switch
        ? (next as SwitchNode).expr
        : undefined;
      if (!consumerExpr || countReads(consumerExpr, name) !== 1) continue;
      // Reads elsewhere in the consumer (its arms) must see a fresh write.
      if (next.kind === AstKind.If) {
        const arms = [(next as IfNode).thenBlock, (next as IfNode).elseBlock]
          .filter(Boolean) as BlockNode[];
        if (!arms.every((arm) => writtenBeforeRead(arm.statements, name))) {
          continue;
        }
      } else if (next.kind === AstKind.Switch) {
        if (
          !(next as SwitchNode).cases.every((c) =>
            writtenBeforeRead(c.body.statements, name)
          )
        ) continue;
      } else if (countReads(next, name) !== 1) continue;
      const consumerRewrites = next.kind === AstKind.Assignment &&
        varName((next as AssignmentNode).target) === name;
      const consumerExits = next.kind === AstKind.Return ||
        next.kind === AstKind.Throw;
      if (
        !consumerRewrites && !consumerExits &&
        !deadAfter(list, consumerIndex, name, buildParents(fn))
      ) continue;
      // An assignment to a store target reads that target's base first.
      if (
        next.kind === AstKind.Assignment &&
        (next as AssignmentNode).target.kind !== AstKind.VarRef &&
        countReads((next as AssignmentNode).target, name) > 0
      ) continue;
      // Moving E past nothing is always fine when E is pure; otherwise only
      // constants and locals may be evaluated before the read.
      if (!isPureValue(value) && !readIsFirstEffect(consumerExpr, name)) {
        continue;
      }
      if (varName(consumerExpr) === name) {
        if (next.kind === AstKind.Return) (next as ReturnNode).expr = value;
        else if (next.kind === AstKind.Throw) (next as ThrowNode).expr = value;
        else if (next.kind === AstKind.Assignment) {
          (next as AssignmentNode).value = value;
        } else if (next.kind === AstKind.ExprStmt) {
          (next as ExprStmtNode).expr = value;
        } else if (next.kind === AstKind.If) (next as IfNode).condition = value;
        else if (next.kind === AstKind.Switch) {
          (next as SwitchNode).expr = value;
        }
      } else {
        replaceReads(consumerExpr, name, value);
      }
      list.splice(index, 1);
      index--;
    }
  }
}

/** A statement without calls, stores through references, or control flow. */
function isPureStatement(stmt: AstNode): boolean {
  if (stmt.kind === AstKind.Assignment) {
    const assignment = stmt as AssignmentNode;
    return assignment.target.kind === AstKind.VarRef &&
      isPureValue(assignment.value);
  }
  if (stmt.kind === AstKind.VariableDecl) {
    return isPureValue((stmt as VariableDeclNode).initializer);
  }
  return false;
}

/** Reads of a register: VarRef occurrences that are not assignment targets. */
function countReads(node: any, name: string): number {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) {
    return node.reduce((sum, item) => sum + countReads(item, name), 0);
  }
  if (node.kind === AstKind.VarRef) return node.name === name ? 1 : 0;
  let count = 0;
  for (const [key, value] of Object.entries(node)) {
    if (key === "addrRange" || key === "typeInfo") continue;
    if (
      key === "target" && node.kind === AstKind.Assignment &&
      (value as any)?.kind === AstKind.VarRef
    ) continue;
    if (value && typeof value === "object") count += countReads(value, name);
  }
  return count;
}

/** True for values without side effects (no calls, loads, or constructions). */
function isPureValue(node: any): boolean {
  if (!node || typeof node !== "object") return true;
  if (Array.isArray(node)) return node.every((item) => isPureValue(item));
  if (node.kind === AstKind.Call) {
    const call = node as CallExpr;
    if (
      call.func === "__new_array" || (call as any).arrayLiteral ||
      call.func === "__string_template"
    ) {
      return call.args.every((arg) => isPureValue(arg));
    }
    return false;
  }
  if (node.kind === AstKind.Deref) return false;
  for (const [key, value] of Object.entries(node)) {
    if (key === "addrRange" || key === "typeInfo") continue;
    if (value && typeof value === "object" && !isPureValue(value)) return false;
  }
  return true;
}

/**
 * True when nothing with observable state (calls, field or array reads) is
 * evaluated before the read of `name` in `node`. Locals and literals cannot
 * be changed by the inlined call.
 */
function readIsFirstEffect(node: AstNode | undefined, name: string): boolean {
  let found = false;
  let blocked = false;
  const visit = (n: any): void => {
    if (found || blocked || !n || typeof n !== "object") return;
    switch (n.kind) {
      case AstKind.VarRef:
        if (n.name === name) found = true;
        return;
      case AstKind.Const:
        return;
      case AstKind.Call: {
        for (const arg of (n as CallExpr).args) visit(arg);
        if (!found) blocked = true;
        return;
      }
      case AstKind.MemberAccess:
        if ((n as any).staticField) {
          blocked = true;
          return;
        }
        visit((n as MemberAccessExpr).object);
        if (!found) blocked = true;
        return;
      case AstKind.ArrayAccess:
        visit((n as ArrayAccessExpr).array);
        visit((n as ArrayAccessExpr).index);
        if (!found) blocked = true;
        return;
      case AstKind.Binary:
        visit((n as BinaryExpr).left);
        visit((n as BinaryExpr).right);
        return;
      case AstKind.Unary:
        visit((n as UnaryExpr).operand);
        return;
      case AstKind.Cast:
        visit((n as CastExpr).expr);
        return;
      case AstKind.Conditional:
        visit((n as ConditionalExpr).condition);
        if (!found) blocked = true;
        return;
      default:
        blocked = true;
    }
  };
  visit(node);
  return found && !blocked;
}

/** Name of the first value read when an expression is evaluated. */
function firstLeaf(node: AstNode | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.kind) {
    case AstKind.VarRef:
      return (node as VarRefExpr).name;
    case AstKind.Const:
      return "const";
    case AstKind.Call: {
      const call = node as CallExpr;
      return call.args.length > 0 ? firstLeaf(call.args[0]) : "call";
    }
    case AstKind.MemberAccess: {
      const access = node as MemberAccessExpr;
      if ((access as any).staticField || (access.object as any).staticOwner) {
        return "static";
      }
      return firstLeaf(access.object);
    }
    case AstKind.ArrayAccess:
      return firstLeaf((node as ArrayAccessExpr).array);
    case AstKind.Binary:
      return firstLeaf((node as BinaryExpr).left);
    case AstKind.Unary:
      return firstLeaf((node as UnaryExpr).operand);
    case AstKind.Cast:
      return firstLeaf((node as CastExpr).expr);
    case AstKind.Conditional:
      return firstLeaf((node as ConditionalExpr).condition);
    default:
      return undefined;
  }
}

/**
 * `x = y` where y is never written again (a parameter or a single-write
 * register) makes x an alias: reads of x up to its next write are y.
 */
function foldCopies(
  fn: FunctionNode,
  protectedNames: Set<string>,
  typeOf: RegisterTypeTable,
): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.Assignment) continue;
      const name = varName((stmt as AssignmentNode).target);
      let copied = (stmt as AssignmentNode).value as ExprNode;
      // `x = y as Supertype` copies y as far as Kotlin is concerned.
      if (copied.kind === AstKind.Cast) {
        const cast = copied as CastExpr;
        const inner = varName(cast.expr);
        const innerType = inner ? typeOf(inner) : undefined;
        if (
          inner && innerType &&
          isKotlinUpcast(
            kotlinSourceType(cast.toType?.name),
            kotlinSourceType(innerType),
          )
        ) {
          copied = cast.expr as ExprNode;
          (stmt as AssignmentNode).value = copied;
        }
      }
      const source = varName(copied);
      if (!name || !source || name === source || protectedNames.has(name)) {
        continue;
      }
      if ((copied as any).isThis) continue;
      const stable = protectedNames.has(source)
        ? countWritesOf(fn.body, source) === 0
        : countWritesOf(fn.body, source) === 1;
      if (!stable) continue;
      let end = index + 1;
      while (end < list.length && !writesRegister(list[end], name)) end++;
      const region = list.slice(index + 1, end);
      for (const target of region) {
        replaceReads(target, name, (stmt as AssignmentNode).value as ExprNode);
      }
      const following = list[end];
      if (
        following?.kind === AstKind.Assignment &&
        varName((following as AssignmentNode).target) === name
      ) {
        replaceReads(
          (following as AssignmentNode).value,
          name,
          (stmt as AssignmentNode).value as ExprNode,
        );
      }
      if (deadAfter(list, index, name, buildParents(fn))) {
        list.splice(index, 1);
        index--;
      }
    }
  }
}

/** `x = x as Supertype` is a no-op in Kotlin. */
function dropSelfUpcasts(fn: FunctionNode, typeOf: RegisterTypeTable): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.Assignment) continue;
      const name = varName((stmt as AssignmentNode).target);
      const value = (stmt as AssignmentNode).value;
      if (!name || value.kind !== AstKind.Cast) continue;
      const cast = value as CastExpr;
      if (varName(cast.expr) !== name) continue;
      const sourceType = typeOf(name);
      // Without a known source type the cast is a claim about the value.
      if (!sourceType) continue;
      if (
        !isKotlinUpcast(
          kotlinSourceType(cast.toType?.name),
          kotlinSourceType(sourceType),
        )
      ) continue;
      list.splice(index, 1);
      index--;
    }
  }
}

/** `if (c) { return A }; return B` (a lone guard) is `return if (c) A else B`. */
function foldGuardReturn(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    const guard = list[list.length - 2];
    const last = list[list.length - 1];
    if (!guard || guard.kind !== AstKind.If || last?.kind !== AstKind.Return) {
      continue;
    }
    const node = guard as IfNode;
    if (node.elseBlock || node.thenBlock.statements.length !== 1) continue;
    const inner = node.thenBlock.statements[0];
    if (
      inner.kind !== AstKind.Return || !(inner as ReturnNode).expr ||
      !(last as ReturnNode).expr
    ) continue;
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
    if (
      (inner as ReturnNode).expr!.kind === AstKind.Call &&
      (last as ReturnNode).expr!.kind === AstKind.Call
    ) {
      // Two calls in one conditional are less readable than two guards.
      continue;
    }
    const conditional = new ConditionalExpr(
      guard.addrRange,
      node.condition as ExprNode,
      (inner as ReturnNode).expr as ExprNode,
      (last as ReturnNode).expr as ExprNode,
    );
    conditional.typeInfo = ((inner as ReturnNode).expr as ExprNode).typeInfo ??
      ((last as ReturnNode).expr as ExprNode).typeInfo;
    (conditional as any).javaType =
      ((inner as ReturnNode).expr as any).javaType ??
        ((last as ReturnNode).expr as any).javaType;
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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

/**
 * After `x = y as T`, later spellings of `y as T` (which temp folding
 * duplicated) read as x while neither x nor y is rewritten.
 */
function reuseCastLocals(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (stmt.kind !== AstKind.Assignment) continue;
      const name = varName((stmt as AssignmentNode).target);
      const value = (stmt as AssignmentNode).value;
      if (!name || value.kind !== AstKind.Cast) continue;
      const cast = value as CastExpr;
      const source = varName(cast.expr);
      const type = cast.toType?.name;
      if (!source || !type) continue;
      for (let at = index + 1; at < list.length; at++) {
        const target = list[at];
        if (writesRegister(target, name) || writesRegister(target, source)) {
          break;
        }
        rewriteExpressions(target, (expr) => {
          if (expr.kind !== AstKind.Cast) return expr;
          const other = expr as CastExpr;
          if (
            other.toType?.name === type && varName(other.expr) === source &&
            !(other as any).safeCast
          ) {
            return new VarRefExpr(expr.addrRange, name, expr.typeInfo);
          }
          return expr;
        });
      }
    }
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
    const truthy = left.kind === AstKind.Binary && [
          BinaryOperator.Eq,
          BinaryOperator.Ne,
          BinaryOperator.Lt,
          BinaryOperator.Le,
          BinaryOperator.Gt,
          BinaryOperator.Ge,
          BinaryOperator.InstanceOf,
          BinaryOperator.LogAnd,
          BinaryOperator.LogOr,
        ].includes((left as BinaryExpr).op) ||
      (left.kind === AstKind.Unary &&
        (left as UnaryExpr).op === UnaryOperator.LogicalNot) ||
      (left as any).javaType === "boolean";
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    const guard = list[list.length - 2];
    const last = list[list.length - 1];
    if (!guard || guard.kind !== AstKind.If || last?.kind !== AstKind.Return) {
      continue;
    }
    const node = guard as IfNode;
    if (node.elseBlock || node.thenBlock.statements.length !== 1) continue;
    const inner = node.thenBlock.statements[0];
    if (inner.kind !== AstKind.Return) continue;
    const a = isZeroOrOne((inner as ReturnNode).expr);
    const b = isZeroOrOne((last as ReturnNode).expr);
    if (a === undefined || b === undefined || a === b) continue;
    const condition = a === 1
      ? node.condition as ExprNode
      : negate(node.condition as ExprNode);
    list.splice(
      list.length - 2,
      2,
      new ReturnNode(guard.addrRange, annotateType(condition, "Z")),
    );
  }
}

function countCalls(node: any): number {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) {
    return node.reduce((sum, item) => sum + countCalls(item), 0);
  }
  let count = node.kind === AstKind.Call ? 1 : 0;
  for (const [key, value] of Object.entries(node)) {
    if (key === "addrRange" || key === "typeInfo") continue;
    if (value && typeof value === "object") count += countCalls(value);
  }
  return count;
}

/**
 * True when every path through `statements` writes `name` before reading it
 * (or never touches it): the value live before them is dead.
 */
function writtenBeforeRead(statements: AstNode[], name: string): boolean {
  for (const stmt of statements) {
    const access = firstAccess(stmt, name);
    if (access === "read") return false;
    if (access === "write") return true;
    if (stmt.kind === AstKind.Return || stmt.kind === AstKind.Throw) {
      return true;
    }
  }
  return true;
}

/** First access to `name` in evaluation order of one statement tree. */
function firstAccess(node: any, name: string): "read" | "write" | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const access = firstAccess(item, name);
      if (access) return access;
    }
    return undefined;
  }
  switch (node.kind) {
    case AstKind.VarRef:
      return node.name === name ? "read" : undefined;
    case AstKind.Assignment: {
      const value = firstAccess(node.value, name);
      if (value) return value;
      if (varName(node.target) === name) return "write";
      return firstAccess(node.target, name);
    }
    case AstKind.VariableDecl: {
      const init = firstAccess(node.initializer, name);
      if (init) return init;
      return node.name === name && node.initializer ? "write" : undefined;
    }
    case AstKind.If: {
      const condition = firstAccess(node.condition, name);
      if (condition) return condition;
      const arms = [node.thenBlock, node.elseBlock].filter(Boolean)
        .map((arm) => firstAccess(arm, name));
      // A read on any path keeps the value live.
      if (arms.includes("read")) return "read";
      if (arms.length === 2 && arms.every((arm) => arm === "write")) {
        return "write";
      }
      return undefined;
    }
    case AstKind.Loop: {
      // Loop bodies run repeatedly: any read inside is a read.
      const parts = [node.init, node.condition, node.body, node.iter];
      for (const part of parts) {
        const access = firstAccess(part, name);
        if (access === "read") return "read";
      }
      return undefined;
    }
    case AstKind.Switch: {
      const subject = firstAccess(node.expr, name);
      if (subject) return subject;
      const arms = node.cases.map((c: any) => firstAccess(c.body, name));
      if (arms.includes("read")) return "read";
      return undefined;
    }
    case AstKind.Try: {
      const parts = [node.tryBlock, node.catchBlock, node.finallyBlock];
      for (const part of parts) {
        if (firstAccess(part, name) === "read") return "read";
      }
      return undefined;
    }
    default: {
      for (const [key, value] of Object.entries(node)) {
        if (key === "addrRange" || key === "typeInfo") continue;
        if (value && typeof value === "object") {
          const access = firstAccess(value, name);
          if (access) return access;
        }
      }
      return undefined;
    }
  }
}

/** `x = y; x = (T) y` (Dalvik move + check-cast) is just the cast. */
function dropRedundantCopies(fn: FunctionNode): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index + 1 < list.length; index++) {
      const first = list[index];
      const second = list[index + 1];
      if (
        first.kind !== AstKind.Assignment || second.kind !== AstKind.Assignment
      ) continue;
      const target = varName((first as AssignmentNode).target);
      const source = varName((first as AssignmentNode).value);
      if (
        !target || !source ||
        varName((second as AssignmentNode).target) !== target
      ) continue;
      const value = (second as AssignmentNode).value;
      if (value.kind !== AstKind.Cast) continue;
      const inner = varName((value as CastExpr).expr);
      if (inner === source || inner === target) {
        if (inner === target) {
          (value as CastExpr).expr = (first as AssignmentNode).value;
        }
        list.splice(index, 1);
        index--;
      }
    }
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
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
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      let name: string | undefined;
      let allocation: CallExpr | undefined;
      if (stmt.kind === AstKind.Assignment) {
        const value = (stmt as AssignmentNode).value;
        if (
          value.kind === AstKind.Call &&
          (value as CallExpr).func === "__new_instance"
        ) {
          name = varName((stmt as AssignmentNode).target);
          allocation = value as CallExpr;
        }
      } else if (stmt.kind === AstKind.VariableDecl) {
        const init = (stmt as VariableDeclNode).initializer;
        if (
          init?.kind === AstKind.Call &&
          (init as CallExpr).func === "__new_instance"
        ) {
          name = (stmt as VariableDeclNode).name;
          allocation = init as CallExpr;
        }
      }
      if (!name || !allocation?.allocationType) continue;
      for (let at = index + 1; at < list.length; at++) {
        const candidate = list[at];
        if (candidate.kind !== AstKind.ExprStmt) {
          if (countVarRefs(candidate, name) > 0) break;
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
          if (countVarRefs(candidate, name) > 0) break;
          continue;
        }
        const call = (candidate as ExprStmtNode).expr as CallExpr;
        if (method.name !== "<init>" || varName(call.args[0]) !== name) {
          if (countVarRefs(candidate, name) > 0) break;
          continue;
        }
        const { args } = logicalArgs(call, method);
        const construct = new CallExpr(stmt.addrRange, "__construct", args);
        construct.allocationType = allocation.allocationType;
        construct.typeInfo = allocation.typeInfo;
        (construct as any).javaType = (allocation as any).javaType;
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

/**
 * A pure write whose register is rewritten (or the list returns) before any
 * read is dead. Dalvik leaves many such writes: recycled temporaries and
 * duplicated tails.
 */
function dropDeadWrites(fn: FunctionNode, protectedNames: Set<string>): void {
  const lists: AstNode[][] = [];
  statementLists(fn.body, lists);
  for (const list of lists) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      let name: string | undefined;
      let value: AstNode | undefined;
      if (stmt.kind === AstKind.Assignment) {
        name = varName((stmt as AssignmentNode).target);
        value = (stmt as AssignmentNode).value;
      } else if (stmt.kind === AstKind.VariableDecl) {
        name = (stmt as VariableDeclNode).name;
        value = (stmt as VariableDeclNode).initializer;
      }
      if (!name || !value || protectedNames.has(name)) continue;
      if (!isPureValue(value)) continue;
      if (!deadAfter(list, index, name, buildParents(fn))) continue;
      list.splice(index, 1);
      index--;
    }
  }
}

/** Statement text helpers shared with the renderer. */
export function isKotlinSyntheticMethod(name: string): boolean {
  return /\$default$|^access\$|\$lambda\$|^\$r8\$lambda\$|^\$\$|^lambda\$/.test(
    name,
  );
}

export function isCastExpr(node: AstNode | undefined): node is CastExpr {
  return node?.kind === AstKind.Cast;
}
