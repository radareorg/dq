import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LabelNode,
  LoopNode,
  ReturnNode,
  SwitchNode,
  TryNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  childStatementLists,
  countAst,
  forEachStatementList,
  rewriteExpressions,
  someAst,
  variableReadNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";

export interface InlineBody {
  ast: FunctionNode;
  locals: readonly string[];
  /** afv arguments that signature recovery did not bind to source parameters. */
  unboundArguments?: readonly string[];
}

/**
 * Expand recovered calls, after each frame has been structured independently.
 * Never substitute argument expressions into the body: writable parameters and
 * repeated reads must use a private, once-evaluated copy of each argument.
 */
export class CallInlining {
  private expanded = 0;
  private serial = 0;
  private names = new Set<string>();
  private generated = new Set<string>();
  private root!: FunctionNode;

  constructor(
    private load: (address: number) => InlineBody | undefined,
    private isRegister: (name: string) => boolean,
    private language: string,
  ) {}

  apply(fn: FunctionNode): void {
    this.root = fn;
    this.expanded = this.serial = 0;
    this.generated.clear();
    this.names = new Set(fn.signature.parameters.map((p) => p.name));
    walkAst(fn.body, (node) => {
      if (
        node instanceof VarRefExpr || node instanceof VariableDeclNode ||
        node instanceof LabelNode
      ) this.names.add(node.name);
      else if (node instanceof CallExpr) this.names.add(node.func);
    });
    this.expandList(fn.body.statements, [fn.addrRange[0]]);
  }

  private expandList(statements: AstNode[], active: number[]): void {
    for (let i = 0; i < statements.length; i++) {
      const statement = statements[i];
      // Loop headers stay in place: hoisting a call would change its frequency.
      for (const children of childStatementLists(statement)) {
        this.expandList(children, active);
      }
      const value = statement instanceof ReturnNode ||
          statement instanceof ExprStmtNode
        ? statement.expr
        : statement instanceof VariableDeclNode
        ? statement.initializer
        : statement instanceof AssignmentNode &&
            statement.target instanceof VarRefExpr
        ? statement.value
        : statement instanceof IfNode
        ? statement.condition
        : statement instanceof SwitchNode
        ? statement.expr
        : undefined;
      if (!value) continue;
      const call = this.eagerCall(value);
      if (!call) continue;
      const discarded = statement instanceof ExprStmtNode && value === call;
      const expansion = this.expand(call, active, discarded);
      if (!expansion) continue;
      const { before, replacement } = expansion;
      if (discarded) {
        statements.splice(i, 1, ...before);
        i += before.length - 1;
      } else {
        // Rewrite only this expression; nested statement lists were handled above.
        const replaced = rewriteExpressions(
          value,
          (expr) => expr === call ? replacement! : expr,
        );
        if (statement instanceof VariableDeclNode) {
          statement.initializer = replaced;
        } else if (statement instanceof AssignmentNode) {
          statement.value = replaced;
        } else if (statement instanceof IfNode) statement.condition = replaced;
        else if (statement instanceof SwitchNode) statement.expr = replaced;
        else (statement as ReturnNode | ExprStmtNode).expr = replaced;
        statements.splice(i, 0, ...before);
        i += before.length;
      }
    }
  }

  /** Only move a call past constants, never effects or lazy arms. */
  private eagerCall(value: AstNode): CallExpr | undefined {
    if (value instanceof CallExpr) return value;
    if (value instanceof CastExpr) return this.eagerCall(value.expr);
    if (
      value instanceof UnaryExpr &&
      [UnaryOperator.Neg, UnaryOperator.BitwiseNot, UnaryOperator.LogicalNot]
        .includes(value.op)
    ) return this.eagerCall(value.operand);
    if (
      value instanceof BinaryExpr &&
      value.op !== BinaryOperator.LogAnd && value.op !== BinaryOperator.LogOr
    ) {
      // A global read could be changed by the call; require a literal sibling.
      if (value.right instanceof ConstExpr) return this.eagerCall(value.left);
      if (value.left instanceof ConstExpr) return this.eagerCall(value.right);
    }
    return undefined;
  }

  private expand(
    call: CallExpr,
    active: number[],
    discarded: boolean,
  ): { before: AstNode[]; replacement?: ExprNode } | undefined {
    const address = call.targetAddr;
    if (
      address === undefined || call.callee || call.receiver || call.syscall ||
      call.constructorCall || call.doesNotReturn ||
      active.includes(address) || active.length >= 16 || this.expanded >= 128
    ) return;
    const loaded = this.load(address);
    if (!loaded) return;
    const fn = loaded.ast;
    if (
      fn.isAsync || fn.isGenerator || fn.hasCustomFrame ||
      fn.attributes.interrupt || fn.attributes.variadic ||
      fn.signature.parameters.some((p) => p.name === "...") ||
      fn.signature.returnTypes !== undefined ||
      fn.signature.parameters.length !== call.args.length ||
      !fn.body.statements.length ||
      someAst(fn.body, (n) => n instanceof TryNode) ||
      this.hasUnboundRegisters(fn)
    ) return;
    if (
      loaded.unboundArguments?.some((name) =>
        someAst(fn.body, (n) => n instanceof VarRefExpr && n.name === name)
      )
    ) return;
    const returns = countAst(fn.body, (n) => n instanceof ReturnNode);
    const tail = fn.body.statements.at(-1);
    const simpleReturn = returns === 1 && tail instanceof ReturnNode;
    const needsExit = returns > 0 && !simpleReturn;
    // These renderers support real goto statements. Other languages can still
    // expand bodies with a single final return without introducing any goto.
    const supportsGoto = ["c", "cpp", "objc", "json", "sexp"].includes(
      this.language,
    );
    if (
      !supportsGoto &&
      (needsExit || someAst(fn.body, (n) => n instanceof GotoNode))
    ) return;
    if (
      !discarded && (fn.signature.returnType.name === "void" || !returns ||
        someAst(fn.body, (n) => n instanceof ReturnNode && !n.expr) ||
        !this.endsInReturn(fn.body))
    ) return;

    const body = cloneAst(fn.body);
    const localNames = new Set([
      ...loaded.locals,
      ...fn.signature.parameters.map((p) => p.name),
    ]);
    walkAst(body, (node) => {
      if (
        node instanceof VariableDeclNode ||
        node instanceof VarRefExpr && this.isRegister(node.name)
      ) localNames.add(node.name);
    });
    // Callee globals and function symbols must not be shadowed by temporaries
    // introduced at earlier sites or by this expansion's private names.
    let shadowed = false;
    walkAst(body, (node) => {
      const name = node instanceof CallExpr
        ? node.func
        : node instanceof VarRefExpr && !localNames.has(node.name)
        ? node.name
        : undefined;
      if (name) {
        this.names.add(name);
        if (this.generated.has(name)) shadowed = true;
      }
    });
    if (shadowed) return;
    let prefix: string;
    do {
      prefix = `inline_${this.serial++}_`;
    } while ([...this.names].some((name) => name.startsWith(prefix)));
    this.expanded++;
    const renamed = new Map(
      [...localNames].map((name, i) => [
        name,
        `${prefix}${name.replace(/[^a-zA-Z0-9_]/g, "_")}_${i}`,
      ]),
    );
    walkAst(body, (node) => {
      if (node instanceof VarRefExpr || node instanceof VariableDeclNode) {
        node.name = renamed.get(node.name) ?? node.name;
      } else if (node instanceof LabelNode) node.name = prefix + node.name;
      else if (node instanceof GotoNode) node.label = prefix + node.label;
    });

    const parameters = fn.signature.parameters.map((parameter, i) =>
      new VariableDeclNode(
        call.addrRange,
        renamed.get(parameter.name)!,
        parameter.type,
        cloneAst(call.args[i]),
      )
    );
    const result = discarded ? undefined : new VarRefExpr(
      call.addrRange,
      prefix + "result",
      fn.signature.returnType,
    );
    const declarations: AstNode[] = result
      ? [
        new VariableDeclNode(
          call.addrRange,
          result.name,
          fn.signature.returnType,
        ),
      ]
      : [];
    const exit = prefix + "end";
    for (const name of [...renamed.values(), prefix + "result", exit]) {
      this.generated.add(name);
    }
    forEachStatementList(body, (list) => {
      for (let i = 0; i < list.length; i++) {
        const node = list[i];
        if (!(node instanceof ReturnNode)) continue;
        const replacement: AstNode[] = [];
        if (node.expr) {
          replacement.push(
            result
              ? new AssignmentNode(node.addrRange, cloneAst(result), node.expr)
              : new ExprStmtNode(node.addrRange, node.expr),
          );
        }
        if (needsExit) {
          replacement.push(new GotoNode(node.addrRange, address, exit));
        }
        list.splice(i, 1, ...replacement);
        i += replacement.length - 1;
      }
    });
    body.statements.unshift(...parameters);
    this.expandList(body.statements, [...active, address]);
    const continuation: AstNode[] = needsExit
      ? [
        new LabelNode(call.addrRange, exit),
        new ExprStmtNode(call.addrRange, new ConstExpr(call.addrRange, 0)),
      ]
      : [];
    if (fn.factNotes) {
      this.root.factNotes = [
        ...new Set([
          ...this.root.factNotes ?? [],
          ...fn.factNotes.map((note) => fn.name + " " + note),
        ]),
      ];
    }
    this.root.inlineOrigins ??= [];
    this.root.inlineOrigins.push(fn.addrRange);
    return {
      // Put the exit label outside the private scope, so C++ early returns do
      // not jump across local initializers and local lifetimes end at the call.
      before: [
        ...declarations,
        ...supportsGoto ? [body] : body.statements,
        ...continuation,
      ],
      replacement: result,
    };
  }

  private endsInReturn(node: AstNode): boolean {
    if (node instanceof ReturnNode) return !!node.expr;
    if (node instanceof BlockNode) {
      const tail = node.statements.at(-1);
      return !!tail && this.endsInReturn(tail);
    }
    return node instanceof IfNode && !!node.elseBlock &&
      this.endsInReturn(node.thenBlock) && this.endsInReturn(node.elseBlock);
  }

  /** Raw entry-register values cannot be invented as private frame locals. */
  private hasUnboundRegisters(fn: FunctionNode): boolean {
    let unbound = false;
    const read = (node: AstNode | undefined, defined: Set<string>) => {
      if (!node) return;
      for (const name of variableReadNames(node)) {
        if (this.isRegister(name) && !defined.has(name)) unbound = true;
      }
    };
    const intersect = (states: Set<string>[]): Set<string> =>
      new Set(
        [...states[0]].filter((name) => states.every((s) => s.has(name))),
      );
    const scan = (node: AstNode, defined: Set<string>): Set<string> => {
      if (node instanceof BlockNode) {
        for (const stmt of node.statements) defined = scan(stmt, defined);
      } else if (node instanceof VariableDeclNode) {
        read(node.initializer, defined);
        if (node.initializer) defined.add(node.name);
      } else if (node instanceof AssignmentNode) {
        read(node.value, defined);
        if (node.target instanceof VarRefExpr) defined.add(node.target.name);
        else read(node.target, defined);
      } else if (node instanceof IfNode) {
        read(node.condition, defined);
        return intersect([
          scan(node.thenBlock, new Set(defined)),
          node.elseBlock ? scan(node.elseBlock, new Set(defined)) : defined,
        ]);
      } else if (node instanceof LoopNode) {
        if (node.init) defined = scan(node.init, defined);
        read(node.condition, defined);
        read(node.iterable, defined);
        const body = new Set(defined);
        if (node.iterationVariable instanceof VarRefExpr) {
          body.add(node.iterationVariable.name);
        }
        const after = scan(node.body, body);
        if (node.iter) scan(node.iter, after);
      } else if (node instanceof SwitchNode) {
        read(node.expr, defined);
        const states = node.cases.map((c) => scan(c.body, new Set(defined)));
        if (!node.cases.some((c) => c.label === "default")) {
          states.push(defined);
        }
        return states.length ? intersect(states) : defined;
      } else read(node, defined);
      return defined;
    };
    scan(fn.body, new Set(fn.signature.parameters.map((p) => p.name)));
    // Unstructured edges can bypass definitions in the physical statement order.
    return unbound || someAst(fn.body, (n) => n instanceof GotoNode) &&
        someAst(
          fn.body,
          (n) => n instanceof VarRefExpr && this.isRegister(n.name),
        );
  }
}
