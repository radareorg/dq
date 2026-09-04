// Kotlin/JVM runtime and standard-library idioms recovered from AST shapes.

import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  MemberAccessExpr,
  ReturnNode,
  ThrowNode,
  VariableDeclNode,
} from "../ast/HighLevelAST.ts";
import {
  rewriteExpressions,
  statementLists,
  variableWrite,
} from "../ast/AstTraversal.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { dalvikTypeInfo } from "./Dalvik.ts";
import {
  type JavaMethodDescriptor,
  parseJavaMethodDescriptor,
} from "./JavaTypes.ts";
import { countNameReferences, varName } from "./KotlinDataFlow.ts";
import { kotlinIntrinsic } from "./KotlinTypes.ts";

/** Source-level facts recovered from one method body. */
export interface KotlinFunctionFacts {
  parameterNames: Map<string, string>;
  extensionReceiver?: string;
  nonNullParameters: Set<string>;
  returnsNull: boolean;
}

export function annotateType(node: ExprNode, descriptor: string): ExprNode {
  node.typeInfo = dalvikTypeInfo(descriptor);
  (node as any).javaType = node.typeInfo.name;
  return node;
}

export function callMethod(
  node: AstNode | undefined,
): JavaMethodDescriptor | undefined {
  return node instanceof CallExpr
    ? parseJavaMethodDescriptor(node.func)
    : undefined;
}

export function isStaticCall(
  call: CallExpr,
  method: JavaMethodDescriptor,
): boolean {
  const kind = String(call.callKind || "").toLowerCase();
  return kind
    ? kind.includes("static")
    : call.args.length === method.parameterTypes.length;
}

/** Logical source arguments of a call, with the receiver removed. */
export function logicalArgs(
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
  return { receiver, args: [...args, ...raw] };
}

export function isNullConstant(node: AstNode | undefined): boolean {
  return node instanceof ConstExpr &&
    (node.value === 0 || node.value === "null");
}

function resolveStringArgument(
  list: AstNode[],
  index: number,
  arg: ExprNode | undefined,
  fn: FunctionNode,
): string | undefined {
  if (arg instanceof ConstExpr) {
    return typeof arg.value === "string" ? arg.value : undefined;
  }
  const name = varName(arg);
  if (!name) return undefined;
  for (let at = index - 1; at >= 0; at--) {
    const write = variableWrite(list[at]);
    if (write?.name !== name) continue;
    if (!(write.value instanceof ConstExpr)) return undefined;
    const text = write.value.value;
    if (typeof text !== "string") return undefined;
    if (countNameReferences(fn.body, name) <= 2) list.splice(at, 1);
    return text;
  }
  return undefined;
}

export function foldIntrinsicStatements(
  fn: FunctionNode,
  facts: KotlinFunctionFacts,
): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (!(stmt instanceof ExprStmtNode) || !(stmt.expr instanceof CallExpr)) {
        continue;
      }
      const method = callMethod(stmt.expr);
      if (!method) continue;
      const intrinsic = kotlinIntrinsic(method.owner, method.name);
      if (!intrinsic) continue;
      const args = stmt.expr.args;
      switch (intrinsic.kind) {
        case "check-parameter": {
          const register = varName(args[0]);
          const name = resolveStringArgument(list, index, args[1], fn);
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
          const target = args[0];
          if (!target) break;
          const assertion = new CallExpr(stmt.addrRange, "__not_null", [
            target,
          ]);
          assertion.typeInfo = target.typeInfo;
          (assertion as any).javaType = (target as any).javaType;
          list[index] = new ExprStmtNode(stmt.addrRange, assertion);
          break;
        }
        case "throw-uninitialized": {
          const name = resolveStringArgument(list, index, args[0], fn) ??
            "property";
          const at = list.indexOf(stmt);
          const error = new CallExpr(
            stmt.addrRange,
            "__uninitialized_property",
            [
              new ConstExpr(stmt.addrRange, name),
            ],
          );
          list[at] = new ThrowNode(stmt.addrRange, error);
          index = at;
          break;
        }
      }
    }
  }
}

/** Recover JDK compare calls and desugared hashCode backports. */
export function foldJdkIdioms(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr) => {
    if (expr instanceof BinaryExpr) {
      const compare = callMethod(expr.left);
      if (
        compare &&
        /^java\.lang\.(?:Double|Float|Long|Integer|Boolean|Character)$/.test(
          compare.owner,
        ) &&
        compare.name === "compare" &&
        compare.parameterDescriptors.length === 2 &&
        expr.right instanceof ConstExpr && expr.right.value === 0 &&
        [
          BinaryOperator.Eq,
          BinaryOperator.Ne,
          BinaryOperator.Lt,
          BinaryOperator.Le,
          BinaryOperator.Gt,
          BinaryOperator.Ge,
        ].includes(expr.op)
      ) {
        const [a, b] = logicalArgs(expr.left as CallExpr, compare).args;
        if (a && b) {
          return annotateType(
            new BinaryExpr(expr.addrRange, expr.op, a, b),
            "Z",
          );
        }
      }
      return expr;
    }
    if (!(expr instanceof CallExpr)) return expr;
    const method = callMethod(expr);
    if (
      method && /\$\$ExternalSyntheticBackport\d+$/.test(method.owner) &&
      method.parameterDescriptors.length === 1 &&
      method.returnDescriptor === "I" && expr.args.length === 1
    ) {
      return annotateType(
        new CallExpr(expr.addrRange, "__hash_code", [expr.args[0]]),
        "I",
      );
    }
    return expr;
  });
}

export function rewriteIntrinsicExpressions(fn: FunctionNode): void {
  rewriteExpressions(fn.body, (expr) => {
    if (!(expr instanceof CallExpr)) return expr;
    const method = callMethod(expr);
    if (!method) return expr;
    const intrinsic = kotlinIntrinsic(method.owner, method.name);
    if (!intrinsic) return expr;
    if (intrinsic.kind === "are-equal" && expr.args.length === 2) {
      return annotateType(
        new BinaryExpr(
          expr.addrRange,
          BinaryOperator.Eq,
          expr.args[0],
          expr.args[1],
        ),
        "Z",
      );
    }
    if (intrinsic.kind === "string-plus" && expr.args.length === 2) {
      return annotateType(
        new BinaryExpr(
          expr.addrRange,
          BinaryOperator.Add,
          expr.args[0],
          expr.args[1],
        ),
        "Ljava/lang/String;",
      );
    }
    if (intrinsic.kind === "compare" && expr.args.length >= 2) {
      return annotateType(
        new CallExpr(expr.addrRange, "__compare", expr.args.slice(0, 2)),
        "I",
      );
    }
    return expr;
  });
}

function isAllocationOf(node: AstNode | undefined, type: string): boolean {
  return node instanceof CallExpr && node.allocationType === type;
}

function stringBuilderCall(
  node: AstNode | undefined,
  name: string,
): { call: CallExpr; method: JavaMethodDescriptor } | undefined {
  const method = callMethod(node);
  return method?.name === name && method.owner === "java.lang.StringBuilder"
    ? { call: node as CallExpr, method }
    : undefined;
}

export function foldStringBuilders(fn: FunctionNode): void {
  for (const list of statementLists(fn.body)) {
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
  const write = variableWrite(first);
  if (!write || !isAllocationOf(write.value, "Ljava/lang/StringBuilder;")) {
    return undefined;
  }
  const builder = write.name;
  const construction = write.value as CallExpr;
  const parts: ExprNode[] = [];
  const consumed = [start];
  let alias = builder;
  let initialized = false;
  if ((construction as any).constructed) {
    const descriptors: string[] =
      (construction as any).constructorDescriptors ?? [];
    if (
      construction.args.length === 1 && descriptors[0] === "Ljava/lang/String;"
    ) parts.push(construction.args[0]);
    else if (construction.args.length) return undefined;
    initialized = true;
  }
  for (let index = start + 1; index < list.length; index++) {
    const stmt = list[index];
    if (stmt instanceof ExprStmtNode) {
      const init = stringBuilderCall(stmt.expr, "<init>");
      if (init && varName(init.call.args[0]) === alias && !initialized) {
        initialized = true;
        const { args } = logicalArgs(init.call, init.method);
        if (
          args.length === 1 &&
          init.method.parameterDescriptors[0] === "Ljava/lang/String;"
        ) parts.push(args[0]);
        else if (args.length) return undefined;
        consumed.push(index);
        continue;
      }
      const append = stringBuilderCall(stmt.expr, "append");
      if (append && varName(append.call.args[0]) === alias) {
        parts.push(...typedAppendArgs(append.call, append.method));
        consumed.push(index);
        continue;
      }
    }
    const assigned = variableWrite(stmt);
    if (assigned) {
      const append = stringBuilderCall(assigned.value, "append");
      if (append && varName(append.call.args[0]) === alias) {
        parts.push(...typedAppendArgs(append.call, append.method));
        consumed.push(index);
        alias = assigned.name;
        continue;
      }
      const toString = stringBuilderCall(assigned.value, "toString");
      if (toString && varName(toString.call.args[0]) === alias && initialized) {
        const template = buildTemplate(first.addrRange, parts);
        if (stmt instanceof AssignmentNode) stmt.value = template;
        else (stmt as VariableDeclNode).initializer = template;
        removeConsumed(list, consumed);
        return index - consumed.length + 1;
      }
    }
    if (stmt instanceof ReturnNode) {
      const toString = stringBuilderCall(stmt.expr, "toString");
      if (toString && varName(toString.call.args[0]) === alias && initialized) {
        stmt.expr = buildTemplate(first.addrRange, parts);
        removeConsumed(list, consumed);
        return index - consumed.length + 1;
      }
    }
    if (
      countNameReferences(stmt, alias) || countNameReferences(stmt, builder)
    ) return undefined;
    if (
      [
        AstKind.If,
        AstKind.Loop,
        AstKind.Switch,
        AstKind.Try,
        AstKind.Goto,
        AstKind.Label,
        AstKind.Return,
        AstKind.Throw,
      ].includes(stmt.kind)
    ) return undefined;
  }
  return undefined;
}

function removeConsumed(list: AstNode[], consumed: number[]): void {
  for (const at of consumed.sort((a, b) => b - a)) list.splice(at, 1);
}

function typedAppendArgs(
  call: CallExpr,
  method: JavaMethodDescriptor,
): ExprNode[] {
  return logicalArgs(call, method).args.map((arg, index) => {
    const descriptor = method.parameterDescriptors[index];
    return descriptor && arg instanceof ConstExpr &&
        typeof arg.value === "number" && !(arg as any).javaType
      ? annotateType(arg, descriptor)
      : arg;
  });
}

function buildTemplate(range: [number, number], parts: ExprNode[]): CallExpr {
  return annotateType(
    new CallExpr(range, "__string_template", parts),
    "Ljava/lang/String;",
  ) as CallExpr;
}

/** Recover a sequential new-array and element stores as one array literal. */
export function foldArrayLiterals(fn: FunctionNode): void {
  for (const list of statementLists(fn.body)) {
    for (let start = 0; start < list.length; start++) {
      const stmt = list[start];
      const write = variableWrite(stmt);
      if (!(write?.value instanceof CallExpr)) continue;
      const allocation = write.value;
      if (allocation.func !== "__new_array") continue;
      const size = allocation.args[0];
      if (!(size instanceof ConstExpr) || typeof size.value !== "number") {
        continue;
      }
      const length = size.value;
      if (length <= 0 || length > 64) continue;
      const elements: ExprNode[] = [];
      let index = start + 1;
      for (; index < list.length && elements.length < length; index++) {
        const next = list[index];
        if (
          !(next instanceof AssignmentNode) ||
          !(next.target instanceof ArrayAccessExpr)
        ) break;
        const access = next.target;
        if (
          varName(access.array) !== write.name ||
          !(access.index instanceof ConstExpr) ||
          access.index.value !== elements.length
        ) break;
        elements.push(next.value as ExprNode);
      }
      if (elements.length !== length) continue;
      const literal = new CallExpr(stmt.addrRange, "__array_literal", elements);
      literal.allocationType = allocation.allocationType;
      literal.typeInfo = allocation.typeInfo;
      (literal as any).javaType = (allocation as any).javaType;
      (literal as any).arrayLiteral = true;
      if (stmt instanceof AssignmentNode) stmt.value = literal;
      else (stmt as VariableDeclNode).initializer = literal;
      list.splice(start + 1, length);
    }
  }
}

function propertyName(method: JavaMethodDescriptor): string | undefined {
  const getter = method.name.match(/^get([A-Z].*)$/);
  if (
    getter && method.parameterDescriptors.length === 0 &&
    method.returnDescriptor !== "V"
  ) {
    if (method.name === "getClass") return "javaClass";
    return getter[1][0].toLowerCase() + getter[1].slice(1);
  }
  return /^is[A-Z]/.test(method.name) &&
      method.parameterDescriptors.length === 0 &&
      method.returnDescriptor === "Z"
    ? method.name
    : undefined;
}

/** Recover instance getter/setter calls as Kotlin property access. */
export function foldPropertyAccess(fn: FunctionNode): void {
  for (const list of statementLists(fn.body)) {
    for (let index = 0; index < list.length; index++) {
      const stmt = list[index];
      if (!(stmt instanceof ExprStmtNode) || !(stmt.expr instanceof CallExpr)) {
        continue;
      }
      const method = callMethod(stmt.expr);
      if (!method || isStaticCall(stmt.expr, method)) continue;
      const setter = method.name.match(/^set([A-Z].*)$/);
      if (!setter || method.parameterDescriptors.length !== 1) continue;
      const { receiver, args } = logicalArgs(stmt.expr, method);
      if (!receiver || args.length !== 1) continue;
      const name = setter[1][0].toLowerCase() + setter[1].slice(1);
      const target = new MemberAccessExpr(stmt.addrRange, receiver, name);
      annotateType(target, method.parameterDescriptors[0]);
      (target as any).propertyAccess = true;
      list[index] = new AssignmentNode(stmt.addrRange, target, args[0]);
    }
  }
  rewriteExpressions(fn.body, (expr) => {
    if (!(expr instanceof CallExpr)) return expr;
    const method = callMethod(expr);
    if (!method || isStaticCall(expr, method)) return expr;
    const name = propertyName(method);
    if (!name) return expr;
    const { receiver, args } = logicalArgs(expr, method);
    if (!receiver || args.length) return expr;
    const access = new MemberAccessExpr(expr.addrRange, receiver, name);
    annotateType(access, method.returnDescriptor);
    (access as any).propertyAccess = true;
    return access;
  });
}
