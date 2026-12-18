import {
  AstKind,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  type FunctionNode,
  IfNode,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { isFunctionExit, someAst } from "../ast/AstTraversal.ts";
import { TypeInfo } from "../ir/IR.ts";
import type { CPlusPlusClassFact } from "./CPlusPlusTypes.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import { swiftEnumCases } from "./SwiftLayout.ts";

export function compareSwiftTag(op: string, tag: number, limit: number) {
  switch (op) {
    case "==":
      return tag === limit;
    case "!=":
      return tag !== limit;
    case "<":
      return tag < limit;
    case ">":
      return tag > limit;
    case "<=":
      return tag <= limit;
    case ">=":
      return tag >= limit;
  }
}

// Structuring can copy a terminal tail into multiple arms. Only combine
// copies at the same address with identical direct targets and inputs.
function sameArm(a: AstNode[], b: AstNode[]) {
  if (a[0] === b[0] && a.length === b.length && a.every((s, i) => s === b[i])) {
    return true;
  }
  if (
    a.length !== 1 || b.length !== 1 || !(a[0] instanceof ReturnNode) ||
    !(b[0] instanceof ReturnNode) || a[0].addrRange[0] !== b[0].addrRange[0]
  ) return false;
  const x = a[0].expr, y = b[0].expr;
  return x instanceof CallExpr && y instanceof CallExpr &&
    x.targetAddr !== undefined && x.targetAddr === y.targetAddr &&
    !x.callee && !y.callee && !x.receiver && !y.receiver && x.func === y.func &&
    x.args.length === y.args.length && x.args.every((arg, i) => {
      const other = y.args[i];
      return arg instanceof VarRefExpr && other instanceof VarRefExpr &&
        arg.name === other.name;
    });
}

// Interpret only pure comparisons of the same tag. Stop at real work
// and keep each terminal arm intact. Require both outcomes of every
// comparison to be reachable in the declared domain.
function enumTree(
  body: AstNode[],
  tags: string[],
  selector: (node: AstNode) => boolean,
  names: Set<string>,
) {
  const edges = new Map<IfNode, number>();
  const groups: { body: AstNode[]; keys: number[] }[] = [];
  for (let key = 0; key < tags.length; key++) {
    let list = body;
    while (list[0] instanceof IfNode) {
      const [branch, ...rest] = list;
      const test = branch.condition;
      if (
        !(test instanceof BinaryExpr && test.right instanceof ConstExpr) ||
        !selector(test.left) || test.floating
      ) return;
      if (typeof test.right.value === "string") return;
      const limit = Number(test.right.value);
      if (!Number.isSafeInteger(limit)) return;
      const taken = compareSwiftTag(test.op, key, limit);
      if (taken === undefined) return;
      edges.set(branch, (edges.get(branch) ?? 0) | (taken ? 1 : 2));
      if (edges.size > 64) return;
      list = [
        ...(taken
          ? branch.thenBlock.statements
          : branch.elseBlock?.statements ?? []),
        ...rest,
      ];
    }
    const end = list.findIndex(isFunctionExit);
    if (end < 0) return;
    const arm = list.slice(0, end + 1);
    if (
      someAst(arm, (n) =>
        n instanceof IfNode || n instanceof SwitchNode ||
        n.kind === AstKind.Break || n.kind === AstKind.Continue ||
        n.kind === AstKind.Loop ||
        n.kind === AstKind.Try || n instanceof VarRefExpr && names.has(n.name))
    ) return;
    const group = groups.find((g) => sameArm(g.body, arm));
    if (group) group.keys.push(key);
    else groups.push({ body: arm, keys: [key] });
  }
  if (edges.size < 2 || [...edges.values()].some((mask) => mask !== 3)) return;
  const cases: SwitchCase[] = [];
  for (const group of groups) {
    const range = group.body[0].addrRange;
    for (const key of group.keys) {
      const statements = key === group.keys.at(-1) ? group.body : [];
      const arm = new SwitchCase(
        range,
        "." + tags[key],
        new BlockNode(range, statements),
      );
      arm.entryAddr = range[0];
      arm.tagValue = key;
      cases.push(arm);
    }
  }
  return cases;
}

// Name an already structured numeric switch only when every tag is
// accounted for. A real default keeps its original body and position.
function namedCases(sw: SwitchNode, tags: string[], names: Set<string>) {
  const seen = new Set<number | string>();
  for (const item of sw.cases) {
    const key = item.label;
    if (
      seen.has(key) || key !== "default" && (
          typeof key !== "number" || !Number.isInteger(key) || !tags[key]
        ) ||
      someAst(item.body, (n) => n instanceof VarRefExpr && names.has(n.name))
    ) return;
    seen.add(key);
  }
  if (seen.size < 3 || (!seen.has("default") && seen.size !== tags.length)) {
    return;
  }
  for (const item of sw.cases) {
    if (typeof item.label !== "number") continue;
    item.tagValue = item.label;
    item.label = "." + tags[item.tagValue];
  }
  return sw.cases;
}

export function recoverSwiftEnumSwitch(
  fn: FunctionNode,
  info: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
): boolean {
  const params = fn.signature.parameters;
  const types = info.paramNominals;
  if (
    info.owner || info.kind !== "function" || info.path.length !== 2 ||
    info.isAsync || info.throws || info.wrappers.length ||
    !types || types.length !== params.length ||
    info.params.length !== params.length ||
    info.abiParams.length !== params.length ||
    !info.abiParams.every((p, i) => p === i) ||
    !params.every((p, i) => p.storage === "x" + i || p.storage === "w" + i)
  ) return false;
  const index = types.findIndex((t) => t?.kind === "Enum");
  const type = types[index];
  if (
    !type || type.name !== info.path[0] + "." + info.params[index] ||
    !types.every((t, i) =>
      i === index ||
      t?.kind === "Structure" && /^Swift\.U?Int(?:64)?$/.test(t.name)
    )
  ) return false;
  const tags = swiftEnumCases(facts, type.name);
  if (!tags || tags.length < 3 || tags.length > 64) return false;
  const arg = params[index];
  const names = new Set([arg.name]);
  function selector(node: AstNode): boolean {
    if (
      node instanceof CastExpr && /^u?int(8|16|32|64)_t$/.test(node.toType.name)
    ) return selector(node.expr);
    if (
      node instanceof BinaryExpr && node.op === "&" &&
      node.right instanceof ConstExpr && typeof node.right.value !== "string" &&
      Number(node.right.value) === 255
    ) return selector(node.left);
    return node instanceof VarRefExpr && names.has(node.name);
  }
  const body = fn.body.statements;
  let start = 0;
  for (const stmt of body) {
    if (
      !(stmt instanceof VariableDeclNode && stmt.initializer &&
        selector(stmt.initializer))
    ) break;
    names.add(stmt.name);
    start++;
  }
  const first = body[start];
  if (
    someAst(
      fn.body,
      (n) =>
        n.kind === AstKind.Goto || n.kind === AstKind.Label ||
        n instanceof CallExpr && !!n.branchTargets,
    )
  ) return false;
  const cases = first instanceof IfNode
    ? enumTree(body.slice(start), tags, selector, names)
    : first instanceof SwitchNode && selector(first.expr) &&
        body.length === start + 1
    ? namedCases(first, tags, names)
    : undefined;
  if (!cases) return false;
  for (const [i, p] of params.entries()) {
    p.type = new TypeInfo(info.params[i], i === index ? 8 : 64) as any;
    p.weakType = false;
  }
  const sw = new SwitchNode(
    fn.body.addrRange,
    new VarRefExpr(first.addrRange, arg.name, arg.type),
    cases,
  );
  sw.exhaustive =
    cases.filter((c) => c.tagValue !== undefined).length === tags.length;
  fn.body.statements = [sw];
  return true;
}
