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
import { isFunctionExit, someAst, walkAst } from "../ast/AstTraversal.ts";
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
function validCases(sw: SwitchNode, tags: string[]) {
  const seen = new Set<number | string>();
  for (const item of sw.cases) {
    const key = item.label;
    if (
      seen.has(key) || key !== "default" && (
          typeof key !== "number" || !Number.isInteger(key) || !tags[key]
        )
    ) return;
    seen.add(key);
  }
  return seen.size >= 3 && (seen.has("default") || seen.size === tags.length);
}

interface EnumInput {
  name: string;
  tags: string[];
  type: TypeInfo;
}

export function recoverSwiftEnumSwitch(
  fn: FunctionNode,
  info: SwiftSymbolInfo,
  facts: readonly CPlusPlusClassFact[],
): boolean {
  const params = fn.signature.parameters.filter((p) =>
    !fn.receiver || p.storage !== fn.receiver.storage
  );
  const types = info.paramNominals;
  // A nonmutating plain enum method passes its value after the positional
  // arguments. An indirect or class receiver cannot supply a tag this way.
  // Some method records still suggest x20. Supersede that hint only if
  // the register is unused and the trailing argument proves the selector.
  const self = info.ownerKind === "Enum" && !info.isStatic &&
      info.owner && fn.signature.memberOf === info.owner &&
      (!fn.receiver || fn.receiver.owner === info.owner &&
          fn.receiver.storage === "x20" && !someAst(fn.body, (n) =>
            n instanceof VarRefExpr && /^(?:self|[xw]20)$/.test(n.name)))
    ? info.owner
    : undefined;

  if (
    info.kind !== "function" || info.path.length !== (info.owner ? 3 : 2) ||
    info.isAsync || info.throws || info.wrappers.length ||
    !types || types.length !== info.params.length ||
    params.length !== types.length + Number(!!self) || params.length > 8 ||
    info.abiParams.length !== types.length ||
    !info.abiParams.every((p, i) => p === i) ||
    !params.every((p, i) => p.storage === "x" + i || p.storage === "w" + i) ||
    new Set(params.map((p) => p.name)).size !== params.length
  ) return false;
  const inputs = new Map<string, EnumInput>();
  for (const [i, arg] of params.entries()) {
    const type = types[i];
    if (type?.kind === "Structure" && /^Swift\.U?Int(?:64)?$/.test(type.name)) {
      continue;
    }
    const receiver = i === types.length;
    const name = receiver ? self : type?.kind === "Enum" &&
        type.name === info.path[0] + "." + info.params[i]
      ? type.name
      : undefined;
    const tags = name && swiftEnumCases(facts, name);
    if (!tags || tags.length < 3) return false;
    inputs.set(arg.name, {
      name: receiver ? "self" : arg.name,
      tags,
      type: new TypeInfo(receiver ? info.path[1] : info.params[i], 8),
    });
  }
  if (
    !inputs.size ||
    someAst(
      fn.body,
      (n) =>
        n.kind === AstKind.Goto || n.kind === AstKind.Label ||
        n instanceof CallExpr && !!n.branchTargets,
    )
  ) return false;

  function source(node: AstNode): VarRefExpr | undefined {
    if (
      node instanceof CastExpr && /^u?int(8|16|32|64)_t$/.test(node.toType.name)
    ) return source(node.expr);
    if (
      node instanceof BinaryExpr && node.op === "&" &&
      node.right instanceof ConstExpr && typeof node.right.value !== "string" &&
      Number(node.right.value) === 255
    ) return source(node.left);
    return node instanceof VarRefExpr && inputs.has(node.name)
      ? node
      : undefined;
  }
  const body = fn.body.statements;
  let start = 0;
  for (const stmt of body) {
    if (!(stmt instanceof VariableDeclNode) || !stmt.initializer) break;
    const alias = source(stmt.initializer);
    if (!alias) break;
    if (inputs.has(stmt.name) || params.some((p) => p.name === stmt.name)) {
      return false;
    }
    inputs.set(stmt.name, inputs.get(alias.name)!);
    start++;
  }
  const rest = body.slice(start);
  const receiver = self && inputs.get(params.at(-1)!.name);
  if (
    receiver && !someAst(rest, (node) =>
      node instanceof VarRefExpr &&
      inputs.get(node.name) === receiver)
  ) return false;
  const first = rest[0];

  const selector = (input: EnumInput, node: AstNode) =>
    new VarRefExpr(node.addrRange, input.name, input.type);
  if (first instanceof IfNode && first.condition instanceof BinaryExpr) {
    const read = source(first.condition.left);
    const input = read && inputs.get(read.name);
    if (!input || input.tags.length > 64) return false;
    const cases = enumTree(rest, input.tags, (n) => {
      const arg = source(n);
      return !!arg && inputs.get(arg.name) === input;
    }, new Set(inputs.keys()));

    if (!cases) return false;
    const sw = new SwitchNode(fn.body.addrRange, selector(input, first), cases);
    sw.exhaustive = true;
    fn.body.statements = [sw];
  } else {
    // Bind each structured selector independently, even inside another
    // arm. Validate the entire rewrite before changing any labels. A tag
    // that is also written or used numerically still needs its storage.
    const uses = new Set<VarRefExpr>();
    const switches = new Map<SwitchNode, EnumInput>();
    walkAst(rest, (node) => {
      if (!(node instanceof SwitchNode)) return;
      const read = source(node.expr);
      if (!read) return;
      const input = inputs.get(read.name)!;
      if (!validCases(node, input.tags)) return;
      uses.add(read);
      switches.set(node, input);
    });
    if (
      !switches.size ||
      someAst(
        rest,
        (node) =>
          node instanceof VarRefExpr && inputs.has(node.name) &&
            !uses.has(node) ||
          node instanceof VariableDeclNode && inputs.has(node.name),
      )
    ) return false;
    for (const [sw, input] of switches) {
      sw.expr = selector(input, sw.expr);
      for (const item of sw.cases) {
        if (typeof item.label !== "number") continue;
        item.tagValue = item.label;
        item.label = "." + input.tags[item.tagValue];
      }
      sw.exhaustive = sw.cases.filter((c) =>
        c.tagValue !== undefined
      ).length === input.tags.length;
    }
    fn.body.statements = rest;
  }
  for (const [i, p] of params.entries()) {
    p.type =
      (inputs.get(p.name)?.type ?? new TypeInfo(info.params[i], 64)) as any;
    p.weakType = false;
  }
  if (self) {
    const param = params.at(-1)!;
    fn.receiver = { name: "self", owner: self, storage: String(param.storage) };
    fn.signature.parameters = params.slice(0, -1);
  }
  return true;
}
