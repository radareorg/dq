import {
  AssignmentNode,
  AstKind,
  AstNode,
  BlockNode,
  GotoNode,
  IfNode,
  LoopNode,
  SwitchCase,
  SwitchNode,
  ThrowNode,
  TryNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { IRExceptionHandler, IRInstruction } from "../ir/IR.ts";
import { Logger } from "../utils/Logger.ts";

/** Reconstruct structured catch regions from standard r2 bin metadata. */
export class ExceptionSynthesizer {
  private log = new Logger("ExceptionSynthesizer");
  synthesize(
    statements: AstNode[],
    handlers: readonly IRExceptionHandler[],
    instructions: readonly IRInstruction[],
    groupSharedTargets = true,
  ): void {
    // Hermes can assign several protected ranges to one catch target. It also
    // emits an enclosing catch/rethrow frame for a source-level try/catch, so
    // the same protected range can legitimately name more than one target.
    // Group by target instead of discarding those repeated ranges.
    const grouped = new Map<string, IRExceptionHandler>();
    for (const handler of handlers) {
      const key = groupSharedTargets
        ? String(handler.handler)
        : `${handler.handler}:${handler.from}:${handler.to}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.from = Math.min(existing.from, handler.from);
        existing.to = Math.max(existing.to, handler.to);
        const clauses = ((existing as any).clauses ||= [
          this.clauseFromHandler(existing),
        ]);
        clauses.push(this.clauseFromHandler(handler));
      } else {
        grouped.set(key, { ...handler });
      }
    }

    // Inner regions first. An outer region can then retain the nested TryNode
    // as one protected statement without flattening it again.
    const regions = Array.from(grouped.values())
      .sort((left, right) =>
        (left.to - left.from) - (right.to - right.from) ||
        right.from - left.from || left.index - right.index
      );
    for (const handler of regions) {
      this.synthesizeRegion(statements, handler, instructions);
    }
  }

  private synthesizeRegion(
    statements: AstNode[],
    handler: IRExceptionHandler,
    instructions: readonly IRInstruction[],
  ): boolean {
    for (const statement of statements) {
      for (const child of this.childStatementLists(statement)) {
        if (this.synthesizeRegion(child, handler, instructions)) return true;
      }
    }

    // A compiler may reuse one landing pad for several protected ranges,
    // including ranges AFTER the pad. Such a region cannot be spliced into
    // one contiguous try/catch: the pad's statements belong to an earlier
    // region. Emit the protected range with its clauses and the shared pad
    // address; the C++ selector-dispatch split attaches the bodies later.
    if (handler.handler < handler.from) {
      return this.synthesizeSharedPadRegion(statements, handler);
    }
    const join = this.handlerJoin(statements, handler, instructions);
    if (join === undefined || join <= handler.handler) return false;
    const tryIndexes = this.indexesInRange(
      statements,
      handler.from,
      handler.to,
    );
    const catchIndexes = this.indexesInRange(
      statements,
      handler.handler,
      join,
    );
    if (tryIndexes.length > 0 || catchIndexes.length > 0) {
      this.log.debug(
        `region 0x${handler.from.toString(16)}..0x${
          handler.to.toString(16)
        } handler 0x${handler.handler.toString(16)}..0x${
          join.toString(16)
        }: protected=${tryIndexes.length} catch=${catchIndexes.length}`,
      );
    }
    if (tryIndexes.length === 0 || catchIndexes.length === 0) return false;

    const start = tryIndexes[0];
    const end = catchIndexes[catchIndexes.length - 1];
    if (start >= end) return false;
    const normalPathIndexes: number[] = [];
    for (let index = start; index <= end; index++) {
      const addr = statements[index].addrRange[0];
      const protectedStatement = addr >= handler.from && addr < handler.to;
      const catchStatement = addr >= handler.handler && addr < join;
      const inExitGap = addr >= handler.to && addr < handler.handler;
      const skippedControl = inExitGap &&
        (statements[index].kind === AstKind.Goto ||
          statements[index].kind === AstKind.Label);
      if (inExitGap && !skippedControl) normalPathIndexes.push(index);
      if (
        !protectedStatement && !catchStatement && !inExitGap &&
        !skippedControl
      ) {
        return false;
      }
    }

    const tryStatements = [...tryIndexes, ...normalPathIndexes]
      .sort((left, right) => left - right)
      .map((index) => statements[index]);
    const catchStatements = catchIndexes.map((index) => statements[index]);
    const catchVariable = this.consumeCatchBinding(
      catchStatements,
      handler.handler,
    );
    // Hermes surrounds a source try/catch with an implementation frame whose
    // handler is exactly `catch (e) { throw e; }`. Once its protected region
    // has become one nested TryNode, the wrapper has no source-level effect.
    // Consume its disconnected handler while retaining the source TryNode.
    if (
      tryStatements.length === 1 &&
      tryStatements[0].kind === AstKind.Try &&
      this.isIdentityRethrow(catchStatements, catchVariable)
    ) {
      statements.splice(start, end - start + 1, tryStatements[0]);
      return true;
    }
    const node = new TryNode(
      [handler.from, join],
      new BlockNode(
        [handler.from, normalPathIndexes.length ? handler.handler : handler.to],
        tryStatements,
      ),
      catchVariable,
      new BlockNode([handler.handler, join], catchStatements),
      undefined,
      (handler as any).clauses || [this.clauseFromHandler(handler)],
    );
    (node as any).handlerAddr = handler.handler;
    statements.splice(start, end - start + 1, node);
    return true;
  }

  /**
   * A protected range whose landing pad lies BEFORE it in the function. The
   * pad statements are owned by the earlier region that introduced them, so
   * this try gets an empty catch block carrying only the clause metadata and
   * the shared pad address for the language-specific dispatch split.
   */
  private synthesizeSharedPadRegion(
    statements: AstNode[],
    handler: IRExceptionHandler,
  ): boolean {
    const tryIndexes = this.indexesInRange(
      statements,
      handler.from,
      handler.to,
    );
    if (tryIndexes.length === 0) return false;
    const start = tryIndexes[0];
    const end = tryIndexes[tryIndexes.length - 1];
    for (let index = start; index <= end; index++) {
      const addr = statements[index].addrRange[0];
      if (addr < handler.from || addr >= handler.to) return false;
    }
    const tryStatements = statements.slice(start, end + 1);
    const node = new TryNode(
      [handler.from, handler.to],
      new BlockNode([handler.from, handler.to], tryStatements),
      undefined,
      new BlockNode([handler.handler, handler.handler], []),
      undefined,
      (handler as any).clauses || [this.clauseFromHandler(handler)],
    );
    (node as any).handlerAddr = handler.handler;
    (node as any).sharedPad = true;
    statements.splice(start, end - start + 1, node);
    return true;
  }

  private clauseFromHandler(handler: IRExceptionHandler): {
    kind?: "catch" | "cleanup" | "filter";
    type?: string;
    typeFilter?: number;
    catchAll?: boolean;
  } {
    return {
      kind: handler.kind,
      type: handler.type,
      typeFilter: handler.typeFilter,
      catchAll: handler.catchAll,
    };
  }

  private isIdentityRethrow(
    statements: readonly AstNode[],
    catchVariable: string,
  ): boolean {
    if (statements.length !== 1 || statements[0].kind !== AstKind.Throw) {
      return false;
    }
    const expr = (statements[0] as ThrowNode).expr;
    return expr instanceof VarRefExpr && expr.name === catchVariable;
  }

  private handlerJoin(
    statements: readonly AstNode[],
    handler: IRExceptionHandler,
    instructions: readonly IRInstruction[],
  ): number | undefined {
    const skip = statements.find((statement) =>
      statement.kind === AstKind.Goto &&
      statement.addrRange[0] >= handler.to &&
      statement.addrRange[0] < handler.handler &&
      (statement as GotoNode).target > handler.handler
    ) as GotoNode | undefined;
    if (skip) return skip.target;

    const instruction = instructions.find((candidate) =>
      candidate.addr >= handler.to && candidate.addr < handler.handler &&
      typeof (candidate as any).jump === "number" &&
      (candidate as any).jump > handler.handler
    );
    if (instruction) return (instruction as any).jump;

    // A protected region may return while its catch path throws. There is no
    // jump around the handler in that shape; the terminal handler instruction
    // supplies the exclusive range end directly.
    const terminal = instructions.find((candidate) => {
      if (candidate.addr < handler.handler) return false;
      const mnemonic = String((candidate as any).mnemonic || "")
        .toLowerCase();
      return candidate.isReturn() || mnemonic === "throw";
    });
    return terminal?.endAddr;
  }

  private consumeCatchBinding(
    statements: AstNode[],
    handlerAddress: number,
  ): string {
    const first = statements[0];
    if (
      first?.addrRange[0] === handlerAddress &&
      first.kind === AstKind.Assignment
    ) {
      const assignment = first as AssignmentNode;
      if (
        assignment.target instanceof VarRefExpr &&
        assignment.value instanceof VarRefExpr &&
        assignment.value.name === "__exception"
      ) {
        statements.shift();
        return assignment.target.name;
      }
    }
    return "error";
  }

  private indexesInRange(
    statements: readonly AstNode[],
    start: number,
    end: number,
  ): number[] {
    const result: number[] = [];
    for (let index = 0; index < statements.length; index++) {
      const addr = statements[index].addrRange[0];
      if (addr >= start && addr < end) result.push(index);
    }
    return result;
  }

  private childStatementLists(node: AstNode): AstNode[][] {
    switch (node.kind) {
      case AstKind.Block:
        return [(node as BlockNode).statements];
      case AstKind.If: {
        const conditional = node as IfNode;
        return conditional.elseBlock
          ? [
            conditional.thenBlock.statements,
            conditional.elseBlock.statements,
          ]
          : [conditional.thenBlock.statements];
      }
      case AstKind.Loop:
        return [(node as LoopNode).body.statements];
      case AstKind.Switch:
        return (node as SwitchNode).cases.map((item) => item.body.statements);
      case AstKind.SwitchCase:
        return [(node as SwitchCase).body.statements];
      case AstKind.Try: {
        const protectedRegion = node as TryNode;
        return [
          protectedRegion.tryBlock.statements,
          ...(protectedRegion.catchBlock
            ? [protectedRegion.catchBlock.statements]
            : []),
          ...(protectedRegion.finallyBlock
            ? [protectedRegion.finallyBlock.statements]
            : []),
        ];
      }
      default:
        return [];
    }
  }
}
