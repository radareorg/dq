import {
  replaceVariableReads,
  someAst,
  variableWrite,
} from "../ast/AstTraversal.ts";
import { sameAstValue } from "../ast/ValueEquality.ts";
// Dalvik try/catch/finally structuring.
//
// A DEX method carries a try table: protected ranges with typed handlers and
// an optional catch-all. kotlinc and javac lower `finally` by copying its
// statements onto every exit of the protected region and onto every catch
// body, plus one catch-all handler that runs the copy and rethrows. This
// module rebuilds TryNodes from those facts on the still-flat statement
// list: it resolves handler bodies (following the `move-exception; goto`
// trampolines the compiler emits), recognizes the rethrowing catch-all as a
// `finally`, and strips the duplicated copies.

import {
  AssignmentNode,
  AstKind,
  AstNode,
  BlockNode,
  cloneAst,
  ExprStmtNode,
  GotoNode,
  ThrowNode,
  TryNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { IRExceptionHandler } from "../ir/IR.ts";
import { javaSourceType } from "./JavaTypes.ts";

interface Clause {
  handler: number;
  type?: string;
  catchAll: boolean;
}

interface TryRange {
  from: number;
  to: number;
  clauses: Clause[];
}

interface HandlerBody {
  /** Indexes of the statements the handler occupies, in the flat list. */
  indexes: number[];
  /** Catch parameter register, from `v = __exception`. */
  variable?: string;
  /** Body statements without the exception binding and exit jump. */
  statements: AstNode[];
  /** True when the body ends by rethrowing its own exception. */
  rethrows: boolean;
}

/**
 * Structure every protected range of a function into TryNodes. Returns the
 * number of regions structured.
 */
export function structureDalvikExceptions(
  statements: AstNode[],
  handlers: readonly IRExceptionHandler[],
): number {
  const ranges = new Map<string, TryRange>();
  for (const handler of handlers) {
    const key = `${handler.from}:${handler.to}`;
    const range = ranges.get(key) ??
      { from: handler.from, to: handler.to, clauses: [] };
    range.clauses.push({
      handler: handler.handler,
      type: handler.type,
      catchAll: handler.catchAll === true ||
        (!handler.type && handler.filter === 0),
    });
    ranges.set(key, range);
  }
  const all = [...ranges.values()];
  // A range covered only by a catch-all shared with an earlier range is
  // that earlier range's catch body under the same `finally`.
  const primary = all.filter((range) => {
    if (range.clauses.length !== 1 || !range.clauses[0].catchAll) return true;
    const shared = all.some((other) =>
      other !== range && other.to <= range.from &&
      other.clauses.some((clause) =>
        clause.catchAll && clause.handler === range.clauses[0].handler
      )
    );
    return !shared;
  });
  primary.sort((a, b) => (a.to - a.from) - (b.to - b.from) || a.from - b.from);
  // Handlers end where another protected range or handler begins. Ranges
  // that only cover a catch body under a shared `finally` are part of that
  // catch and do not bound it.
  const boundaries = new Set<number>();
  for (const range of primary) boundaries.add(range.from);
  for (const range of all) {
    for (const clause of range.clauses) boundaries.add(clause.handler);
  }
  let structured = 0;
  for (const range of primary) {
    if (structureRange(statements, range, boundaries)) structured++;
  }
  return structured;
}

function indexesInRange(
  statements: AstNode[],
  from: number,
  to: number,
): number[] {
  const out: number[] = [];
  statements.forEach((stmt, index) => {
    const addr = stmt.addrRange?.[0];
    if (typeof addr === "number" && addr >= from && addr < to) out.push(index);
  });
  return out;
}

function isExit(stmt: AstNode | undefined): boolean {
  return stmt?.kind === AstKind.Return || stmt?.kind === AstKind.Throw ||
    stmt?.kind === AstKind.Goto;
}

function exceptionBinding(stmt: AstNode | undefined): string | undefined {
  if (stmt?.kind !== AstKind.Assignment) return undefined;
  const assignment = stmt as AssignmentNode;
  return assignment.target instanceof VarRefExpr &&
      assignment.value instanceof VarRefExpr &&
      assignment.value.name === "__exception"
    ? assignment.target.name
    : undefined;
}

/** Statements a handler occupies: from its address to its first exit. */
function resolveHandler(
  statements: AstNode[],
  handler: number,
  boundaries: Set<number>,
  depth = 0,
): HandlerBody | undefined {
  const start = statements.findIndex((stmt) => stmt.addrRange?.[0] === handler);
  if (start < 0 || depth > 2) return undefined;
  const indexes: number[] = [];
  let variable: string | undefined;
  const body: AstNode[] = [];
  for (let index = start; index < statements.length; index++) {
    const stmt = statements[index];
    if (index > start && stmt.kind === AstKind.Label) break;
    // Another protected range, handler, or the join starts here: the
    // handler fell through into code that is not its own.
    if (index > start && boundaries.has(stmt.addrRange?.[0] as number)) break;
    indexes.push(index);
    if (index === start) {
      const bound = exceptionBinding(stmt);
      if (bound) {
        variable = bound;
        continue;
      }
    }
    if (stmt.kind === AstKind.Goto) {
      // `move-exception v; goto X`: the handler continues at X.
      if (body.length === 0) {
        const continued = resolveHandler(
          statements,
          (stmt as GotoNode).target,
          boundaries,
          depth + 1,
        );
        if (!continued) return undefined;
        const merged = variable ?? continued.variable;
        return {
          indexes: [...indexes, ...continued.indexes],
          variable: merged,
          statements: continued.statements,
          rethrows: rethrowsOwn(continued.statements, merged),
        };
      }
      break;
    }
    body.push(stmt);
    if (isExit(stmt)) break;
  }
  return {
    indexes,
    variable,
    statements: body,
    rethrows: rethrowsOwn(body, variable),
  };
}

function rethrowsOwn(body: AstNode[], variable: string | undefined): boolean {
  const last = body[body.length - 1];
  return last?.kind === AstKind.Throw &&
    (last as ThrowNode).expr instanceof VarRefExpr &&
    ((last as ThrowNode).expr as VarRefExpr).name === variable;
}

function sameStatements(a: AstNode[], b: AstNode[]): boolean {
  return a.length === b.length &&
    a.every((stmt, index) => {
      const other = b[index];
      if (stmt instanceof ExprStmtNode && other instanceof ExprStmtNode) {
        return sameAstValue(stmt.expr, other.expr, "copy");
      }
      return stmt instanceof AssignmentNode &&
        other instanceof AssignmentNode &&
        sameAstValue(stmt.target, other.target, "storage") &&
        sameAstValue(stmt.value, other.value, "copy");
    });
}

function isPureAssignment(stmt: AstNode | undefined): boolean {
  if (stmt?.kind !== AstKind.Assignment) return false;
  const value = (stmt as AssignmentNode).value;
  return value.kind === AstKind.Const || value.kind === AstKind.VarRef;
}

/**
 * Remove the last copy of `copy` from `list`. The copy sits before the
 * exit; the compiler may materialize the block's result value (a constant
 * or register move) between the copy and the exit.
 */
function stripCopy(list: AstNode[], copy: AstNode[]): boolean {
  if (copy.length === 0) return false;
  let end = list.length;
  if (isExit(list[end - 1])) end--;
  while (end > copy.length && isPureAssignment(list[end - 1])) {
    if (sameStatements(list.slice(end - copy.length, end), copy)) break;
    end--;
  }
  if (end < copy.length) return false;
  const candidate = list.slice(end - copy.length, end);
  if (!sameStatements(candidate, copy)) return false;
  list.splice(end - copy.length, copy.length);
  return true;
}

function structureRange(
  statements: AstNode[],
  range: TryRange,
  boundaries: Set<number>,
): boolean {
  const tryIndexes = indexesInRange(statements, range.from, range.to);
  if (tryIndexes.length === 0) return false;
  const first = tryIndexes[0];
  const lastTry = tryIndexes[tryIndexes.length - 1];
  if (lastTry - first + 1 !== tryIndexes.length) return false;

  // Normal continuation right after the protected range, up to its exit.
  const tail: AstNode[] = [];
  const tailIndexes: number[] = [];
  for (let index = lastTry + 1; index < statements.length; index++) {
    const stmt = statements[index];
    if (stmt.kind === AstKind.Label) break;
    if (
      range.clauses.some((clause) => clause.handler === stmt.addrRange?.[0])
    ) break;
    tail.push(stmt);
    tailIndexes.push(index);
    if (isExit(stmt)) break;
  }

  // The join the normal path jumps to also bounds every handler.
  const exitStmt = tail[tail.length - 1];
  const joinBounds = new Set(boundaries);
  if (exitStmt?.kind === AstKind.Goto) {
    joinBounds.add((exitStmt as GotoNode).target);
  }
  const bodies = new Map<Clause, HandlerBody>();
  for (const clause of range.clauses) {
    const body = resolveHandler(statements, clause.handler, joinBounds);
    if (!body) return false;
    bodies.set(clause, body);
  }

  // A rethrowing catch-all is `finally`: its statements before the throw.
  const finallyClause = range.clauses.find((clause) =>
    clause.catchAll && bodies.get(clause)!.rethrows
  );
  const finallyStatements = finallyClause
    ? bodies.get(finallyClause)!.statements.slice(0, -1)
    : [];
  const catches = range.clauses.filter((clause) => clause !== finallyClause);

  const tryStatements = tryIndexes.map((index) => statements[index]);
  const normalTail = [...tail];
  if (finallyStatements.length > 0) stripCopy(normalTail, finallyStatements);
  // Everything in the normal tail that is not the exit belongs to the try
  // body: the region ends before its own last statements.
  const exit = isExit(normalTail[normalTail.length - 1])
    ? normalTail.pop()
    : undefined;
  tryStatements.push(...normalTail);

  const clauses = catches.map((clause) => {
    const body = bodies.get(clause)!;
    const body2 = [...body.statements];
    if (finallyStatements.length > 0) stripCopy(body2, finallyStatements);
    if (body2[body2.length - 1]?.kind === AstKind.Goto) body2.pop();
    return { clause, body: body2, variable: body.variable };
  });
  if (clauses.length === 0 && finallyStatements.length === 0) return false;

  const consumed = new Set<number>([...tryIndexes, ...tailIndexes]);
  for (const clause of range.clauses) {
    for (const index of bodies.get(clause)!.indexes) consumed.add(index);
  }
  // move-exception defines a scoped value, not a new name for every
  // subsequent use of its register. A write consumes the old value first.
  let catchVariable = "caught";
  while (
    someAst(
      statements,
      (n) =>
        n instanceof VarRefExpr && n.name === catchVariable ||
        n instanceof TryNode && n.catchVariable === catchVariable,
    )
  ) catchVariable += "_";
  for (const { body, variable } of clauses) {
    if (!variable) continue;
    for (let i = 0; i < body.length; i++) {
      const stmt = body[i];
      body[i] = replaceVariableReads(
        cloneAst(stmt),
        variable,
        (read) => Object.assign(cloneAst(read), { name: catchVariable }),
      );
      if (variableWrite(stmt)?.name === variable) break;
    }
  }
  const end = Math.max(range.to, ...clauses.map((c) => c.clause.handler));
  const node = new TryNode(
    [range.from, end],
    new BlockNode(
      [range.from, range.to],
      tryStatements.map((stmt) => cloneAst(stmt)),
    ),
    catchVariable,
    clauses.length > 0
      ? new BlockNode([clauses[0].clause.handler, end], clauses[0].body)
      : undefined,
    finallyStatements.length > 0
      ? new BlockNode(
        [finallyClause!.handler, end],
        finallyStatements.map((stmt) => cloneAst(stmt)),
      )
      : undefined,
    clauses.map(({ clause, body }) => ({
      kind: "catch" as const,
      type: clause.type ? javaSourceType(clause.type) : undefined,
      catchAll: clause.catchAll || undefined,
      body: new BlockNode([clause.handler, end], body),
    })),
  );

  // Splice: the TryNode replaces the protected range; the exit that
  // followed it (a return, or a goto to the join) stays behind it.
  const keep: AstNode[] = [node];
  if (exit && exit.kind !== AstKind.Goto) keep.push(exit);
  const rebuilt: AstNode[] = [];
  statements.forEach((stmt, index) => {
    if (index === first) rebuilt.push(...keep);
    if (!consumed.has(index)) rebuilt.push(stmt);
  });
  statements.splice(0, statements.length, ...rebuilt);
  return true;
}
