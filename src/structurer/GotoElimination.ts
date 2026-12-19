import {
  type AddrRange,
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConstExpr,
  ContinueNode,
  ExprNode,
  FunctionNode,
  GotoNode,
  IfNode,
  labelNameForAddr,
  LabelNode,
  LoopNode,
  LoopType,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  isFunctionExit,
  someAst,
  walkAst,
} from "../ast/AstTraversal.ts";
import { isBooleanShaped, negateExpression } from "../ast/Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";

const jumpsTo = (node: AstNode | undefined, target: string) =>
  node instanceof GotoNode && node.label === target;

// The next statement after this list is the target. A taken arm can
// skip the rest of the list, including any subsequent skips to that exit.
function foldSkips(list: AstNode[], target: string): void {
  if (jumpsTo(list.at(-1), target)) list.pop();
  for (let i = list.length - 1; i >= 0; i--) {
    const node = list[i];
    if (!(node instanceof IfNode)) continue;
    const yes = node.thenBlock.statements;
    if (i === list.length - 1) {
      foldSkips(yes, target);
      if (node.elseBlock) foldSkips(node.elseBlock.statements, target);
    } else if (!node.elseBlock && jumpsTo(yes.at(-1), target)) {
      yes.pop();
      foldSkips(yes, target);
      const rest = list.splice(i + 1);
      const range: AddrRange = [
        rest[0].addrRange[0],
        rest.at(-1)!.addrRange[1],
      ];
      // Only negate Boolean expressions. Backends may need to convert a
      // scalar test themselves (e.g. Swift's "if value != 0").
      if (yes.length || node.swiftPattern || !isBooleanShaped(node.condition)) {
        node.elseBlock = new BlockNode(range, rest);
      } else {
        node.condition = negateExpression(node.condition as ExprNode);
        node.thenBlock = new BlockNode(range, rest);
      }
    }
  }
}

// When a new scope would hide a binding, keep the declaration outside.
// Its initializer must still run at the original point on each visit.
function liftDeclarations(list: AstNode[], outside?: AstNode[]): AstNode[] {
  const declarations: AstNode[] = [];
  for (let i = 0; i < list.length; i++) {
    const decl = list[i];
    if (!(decl instanceof VariableDeclNode)) continue;
    if (
      outside &&
      !someAst(outside, (n) => n instanceof VarRefExpr && n.name === decl.name)
    ) continue;
    const { addrRange, name, typeDesc, initializer } = decl;
    declarations.push(new VariableDeclNode(addrRange, name, typeDesc));
    if (initializer) {
      list[i] = new AssignmentNode(
        addrRange,
        new VarRefExpr(addrRange, name, typeDesc),
        initializer,
      );
    } else list.splice(i--, 1);
  }
  return declarations;
}

/** Lower named local transfers after language recovery and before diagnostics. */
export function eliminateGotos(fn: FunctionNode, namedScopes = false): void {
  if (!someAst(fn.body, (n) => n instanceof LabelNode)) return;
  const names = new Set(fn.signature.parameters.map((p) => p.name));
  const labels = new Set<string>();
  const pinned = new Set<string>();
  const incoming = new Map<string, number>();
  walkAst(fn.body, (node) => {
    if (node instanceof LabelNode) {
      if (labels.has(node.name)) pinned.add(node.name);
      labels.add(node.name);
    } else if (node instanceof GotoNode) {
      incoming.set(node.label, (incoming.get(node.label) ?? 0) + 1);
    } else if (node instanceof CallExpr) {
      for (const address of node.branchTargets ?? []) {
        pinned.add(labelNameForAddr(address));
      }
      names.add(node.func);
    } else if (node instanceof VariableDeclNode || node instanceof VarRefExpr) {
      names.add(node.name);
    } else if (node instanceof LoopNode && node.loopLabel) {
      names.add(node.loopLabel);
    } else if (node instanceof BlockNode && node.breakLabel) {
      names.add(node.breakLabel);
    }
  });
  const fresh = (base: string) => {
    let name = base, i = 1;
    while (names.has(name)) name = base + ++i;
    names.add(name);
    return name;
  };

  forEachStatementList(fn.body, (list) => {
    for (let i = 0; i < list.length; i++) {
      const label = list[i];
      if (!(label instanceof LabelNode) || pinned.has(label.name)) continue;
      const target = label.name;
      let count = incoming.get(target) ?? 0;
      if (!count) {
        list.splice(i--, 1);
        continue;
      }
      // Never pull an independently addressable entry into a new scope.
      let first = i;
      while (first && count) {
        const prev = list[first - 1];
        if (someAst(prev, (n) => n instanceof LabelNode)) break;
        walkAst(prev, (n) => {
          if (jumpsTo(n, target)) count--;
        });
        first--;
      }
      if (count) continue;
      const body = list.slice(first, i);
      const decls = liftDeclarations(body, list.slice(i + 1));
      foldSkips(body, target);
      let replacement = body;
      if (someAst(body, (n) => jumpsTo(n, target))) {
        if (namedScopes) {
          const scope = new BlockNode([
            body[0].addrRange[0],
            label.addrRange[0],
          ], body);
          scope.breakLabel = fresh("done");
          forEachStatementList(scope, (stmts) => {
            for (const [j, stmt] of stmts.entries()) {
              if (!jumpsTo(stmt, target)) continue;
              const exit = new BreakNode(stmt.addrRange);
              exit.loopLabel = scope.breakLabel;
              stmts[j] = exit;
            }
          });
          replacement = [scope];
        } else replacement.push(label);
      }
      list.splice(first, i - first + 1, ...decls, ...replacement);
      i = first + decls.length + replacement.length - 1;
    }
    // Keep a local cycle inside its arm or exception region. An incoming
    // edge from outside this list needs a common enclosing scope instead.
    if (list === fn.body.statements) dispatchJumps(list, pinned, fresh);
    else if (list.some((n) => n instanceof LabelNode)) {
      dispatchJumps(list, pinned, fresh, incoming);
    }
  }, "post");
}

const transfer = (n: AstNode) =>
  n instanceof LabelNode || n instanceof GotoNode;

// Find disjoint spans of transfers. Keep unrelated code, especially other
// loops and returns, outside the dispatcher. A pinned entry cannot move.
function dispatchJumps(
  list: AstNode[],
  pinned: Set<string>,
  fresh: (base: string) => string,
  incoming?: Map<string, number>,
) {
  const spans = new Map<
    string,
    { first: number; last: number; defined: boolean; jumps: number }
  >();
  for (const [i, stmt] of list.entries()) {
    walkAst(stmt, (n) => {
      if (!(n instanceof LabelNode || n instanceof GotoNode)) return;
      const name = n instanceof LabelNode ? n.name : n.label;
      const span = spans.get(name) ??
        { first: i, last: i, defined: false, jumps: 0 };
      span.last = i;
      if (n instanceof LabelNode) span.defined = true;
      else span.jumps++;
      spans.set(name, span);
    });
  }
  const groups: { first: number; last: number; blocked: boolean }[] = [];
  for (const [name, { first, last, defined, jumps }] of spans) {
    const prev = groups.at(-1);
    const blocked = !defined || pinned.has(name) ||
      (incoming !== undefined && incoming.get(name) !== jumps);
    if (prev && first <= prev.last) {
      prev.last = Math.max(prev.last, last);
      prev.blocked ||= blocked;
    } else groups.push({ first, last, blocked });
  }
  for (const { first, last, blocked } of groups.reverse()) {
    if (blocked) continue;
    const body = list.slice(first, last + 1);
    const [head] = body;
    const tail = body.at(-1)!;
    const range: AddrRange = [head.addrRange[0], tail.addrRange[1]];
    if (
      head instanceof LabelNode &&
      !someAst(
        body.slice(1, -1),
        (n) =>
          transfer(n) || n instanceof BreakNode || n instanceof ContinueNode,
      )
    ) {
      const test =
        tail instanceof IfNode && !tail.elseBlock && !tail.swiftPattern &&
          tail.thenBlock.statements.length === 1 &&
          jumpsTo(tail.thenBlock.statements[0], head.name)
          ? tail.condition
          : undefined;
      if (test || jumpsTo(tail, head.name)) {
        const inner = body.slice(1, -1);
        // A post-test also reads bindings outside the new body in e.g. JS.
        const declarations = liftDeclarations(inner, list.slice(last));
        const loop = new LoopNode(
          range,
          test ? LoopType.DoWhile : LoopType.While,
          undefined,
          test ?? new ConstExpr(range, 1),
          undefined,
          new BlockNode(range, inner),
        );
        list.splice(first, body.length, ...declarations, loop);
        continue;
      }
    }
    const result = dispatch(body, range, fresh("flowState"));
    if (result) list.splice(first, body.length, ...result);
  }
}

// Build basic blocks backwards. The continuation of each arm is known
// even when a branch enters the middle of it. Zero leaves the region.
// A case/loop with no transfers of its own can stay structured.
function dispatch(
  body: AstNode[],
  range: AddrRange,
  name: string,
): AstNode[] | undefined {
  const type = TypeInfo.integer(32);
  const ref = (at: AddrRange) => new VarRefExpr(at, name, type);
  const literal = (at: AddrRange, value: number) => {
    const number = new ConstExpr(at, value, type);
    number.integerFormat = { base: 10, bits: 32, literal: true };
    return number;
  };
  const states: AstNode[][] = [];
  const labels = new Map<string, number>();
  const exits = new Map<string, number>();
  const pending: [ConstExpr, string][] = [];
  const declarations: AstNode[] = [];
  const declared = new Set<string>();
  let valid = true;
  const go = (at: AddrRange, target: number | string) => {
    const value = literal(at, typeof target === "number" ? target : -1);
    if (typeof target === "string") pending.push([value, target]);
    return new AssignmentNode(at, ref(at), value);
  };
  const save = (statements: AstNode[]) => {
    const [only] = statements;
    if (
      statements.length === 1 && only instanceof AssignmentNode &&
      only.target instanceof VarRefExpr && only.target.name === name &&
      only.value instanceof ConstExpr && typeof only.value.value === "number" &&
      only.value.value >= 0
    ) return only.value.value;
    return states.push(statements);
  };

  function compile(
    list: AstNode[],
    next: number,
    stop?: number,
    step?: number,
  ): AstNode[] {
    let code: AstNode[] = [go(list.at(-1)?.addrRange ?? range, next)];
    const continuation = () => {
      const id = save(code.reverse());
      code = [];
      return id;
    };
    for (let i = list.length - 1; i >= 0; i--) {
      const node = list[i];
      const at = node.addrRange;
      if (node instanceof LabelNode) {
        const id = continuation();
        labels.set(node.name, id);
        code.push(go(at, id));
      } else if (
        node instanceof GotoNode || node instanceof BreakNode ||
        node instanceof ContinueNode || isFunctionExit(node)
      ) {
        code = [];
        if (node instanceof GotoNode) code.push(go(at, node.label));
        else if (node instanceof BreakNode || node instanceof ContinueNode) {
          const destination = node instanceof ContinueNode
            ? step
            : node.loopLabel
            ? exits.get(node.loopLabel)
            : stop;
          if (destination === undefined) valid = false;
          code.push(go(at, destination ?? 0));
        } else code.push(node);
      } else if (node instanceof VariableDeclNode) {
        if (declared.has(node.name)) valid = false;
        declared.add(node.name);
        const line: AstNode[] = [node];
        declarations.push(...liftDeclarations(line));
        code.push(...line);
      } else if (
        !someAst(
          node,
          (n) =>
            transfer(n) || n instanceof BreakNode || n instanceof ContinueNode,
        )
      ) {
        code.push(node);
      } else if (node instanceof IfNode && !node.swiftPattern) {
        const join = continuation();
        code.push(
          new IfNode(
            at,
            node.condition,
            new BlockNode(
              at,
              compile(node.thenBlock.statements, join, stop, step),
            ),
            new BlockNode(
              at,
              compile(node.elseBlock?.statements ?? [], join, stop, step),
            ),
          ),
        );
      } else if (
        node instanceof LoopNode && node.loopType !== LoopType.ForIn
      ) {
        const after = continuation();
        const header: AstNode[] = [];
        const test = save(header);
        const iter = node.iter ? save(compile([node.iter], test)) : test;
        if (node.loopLabel) exits.set(node.loopLabel, after);
        const enter = save(compile(node.body.statements, iter, after, iter));
        if (node.loopLabel) exits.delete(node.loopLabel);
        header.push(
          node.condition
            ? new IfNode(
              at,
              node.condition,
              new BlockNode(at, [go(at, enter)]),
              new BlockNode(at, [go(at, after)]),
            )
            : go(at, enter),
        );
        const start = node.loopType === LoopType.DoWhile ? enter : test;
        code.push(
          ...(node.init
            ? compile([node.init], start).reverse()
            : [go(at, start)]),
        );
      } else if (
        node instanceof SwitchNode && !node.cases.some((c) => c.swiftPattern)
      ) {
        const after = continuation();
        let following = after;
        const cases = node.cases.slice();
        for (let j = cases.length - 1; j >= 0; j--) {
          const arm = cases[j];
          if (arm.body.statements.length) {
            following = save(
              compile(arm.body.statements, following, after, step),
            );
          }
          cases[j] = Object.assign(
            new SwitchCase(arm.addrRange, arm.label, arm.body),
            arm,
            {
              body: new BlockNode(arm.addrRange, [
                go(arm.addrRange, following),
                new BreakNode(arm.addrRange),
              ]),
            },
          );
        }
        const selection = new SwitchNode(at, node.expr, cases);
        selection.exhaustive = node.exhaustive;
        code.push(selection);
        if (!node.exhaustive && !cases.some((arm) => arm.label === "default")) {
          // This list is reversed. Set the unmatched path before selection
          // so an arm can overwrite it with its own destination.
          code.push(go(at, after));
        }
      } else if (node instanceof BlockNode) {
        const after = continuation();
        if (node.breakLabel) exits.set(node.breakLabel, after);
        code.push(...compile(node.statements, after, stop, step).reverse());
        if (node.breakLabel) exits.delete(node.breakLabel);
      } else {
        // Do not jump across a catch/finally or pattern binding.
        valid = false;
      }
    }
    return code.reverse();
  }

  const entry = save(compile(body, 0));
  if (!valid) return;
  for (const [value, label] of pending) {
    const id = labels.get(label);
    if (id === undefined) return;
    value.value = id;
  }
  const compare = (op: BinaryOperator, id: number) =>
    new BinaryExpr(
      range,
      op,
      ref(range),
      literal(range, id),
      TypeInfo.boolean(),
    );
  // The states were built in reverse execution order. Forward-only
  // transfers need a single sweep through the guards.
  const repeats = states.some((statements, i) =>
    someAst(
      statements,
      (n) =>
        n instanceof AssignmentNode && n.target instanceof VarRefExpr &&
        n.target.name === name && n.value instanceof ConstExpr &&
        typeof n.value.value === "number" && n.value.value >= i + 1,
    )
  );
  const arms = states.map((statements, i) =>
    new IfNode(
      range,
      compare(BinaryOperator.Eq, i + 1),
      new BlockNode(range, statements),
    )
  ).reverse();
  const result = [
    ...declarations.reverse(),
    new VariableDeclNode(range, name, type, literal(range, entry)),
  ];
  if (!repeats) return [...result, ...arms];
  result.push(
    new LoopNode(
      range,
      LoopType.While,
      undefined,
      compare(BinaryOperator.Ne, 0),
      undefined,
      new BlockNode(range, arms),
    ),
  );
  return result;
}
