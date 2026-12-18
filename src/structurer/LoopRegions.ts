import { negateExpression } from "../ast/Condition.ts";
import {
  AstNode,
  BlockNode,
  BreakNode,
  cloneAst,
  ConstExpr,
  ContinueNode,
  ExprNode,
  GotoNode,
  IfNode,
  LoopNode,
  LoopType,
  VariableDeclNode,
} from "../ast/HighLevelAST.ts";
import { type IRBasicBlock, IROpcode } from "../ir/IR.ts";
import { isFunctionExit, someAst, walkAst } from "../ast/AstTraversal.ts";

// Only after propagating the header temporaries do we know whether the
// guard can become a while condition without skipping work on each visit.
export function simplifyRegionLoops(statements: AstNode[]): void {
  const justBreak = (block: BlockNode) =>
    block.statements.length === 1 && block.statements[0] instanceof BreakNode;
  walkAst(statements, (loop) => {
    if (
      !(loop instanceof LoopNode) || loop.loopType !== LoopType.While ||
      !(loop.condition instanceof ConstExpr) || loop.condition.value !== 1
    ) return;
    const [guard] = loop.body.statements;
    if (
      loop.body.statements.length === 1 && guard instanceof IfNode &&
      guard.elseBlock
    ) {
      if (justBreak(guard.thenBlock)) {
        loop.condition = negateExpression(guard.condition as ExprNode);
        loop.body = guard.elseBlock;
      } else if (justBreak(guard.elseBlock)) {
        loop.condition = guard.condition;
        loop.body = guard.thenBlock;
      }
    }
    const body = loop.body.statements;
    const tail = body.at(-1);
    // Keep an early return in its arm and let the next iteration follow
    // naturally. Avoid moving declarations out of a nested scope.
    if (tail instanceof IfNode && tail.elseBlock) {
      const yes = tail.thenBlock, no = tail.elseBlock;
      const invert = yes.statements.at(-1) instanceof ContinueNode &&
        isFunctionExit(no.statements.at(-1));
      const step = invert ? yes : no;
      const stop = invert ? no : yes;
      if (
        step.statements.at(-1) instanceof ContinueNode &&
        isFunctionExit(stop.statements.at(-1)) &&
        !step.statements.some((s) => s instanceof VariableDeclNode)
      ) {
        if (invert) {
          tail.condition = negateExpression(tail.condition as ExprNode);
        }
        tail.thenBlock = stop;
        tail.elseBlock = undefined;
        body.push(...step.statements);
      }
    }
    if (body.at(-1) instanceof ContinueNode) body.pop();
  }, "post");
}

interface Region {
  body: AstNode[];
  // A conditional has its taken edge first. A terminal has no edges.
  edges: number[];
  test?: ExprNode;
}

function readRegion(
  block: IRBasicBlock,
  statements: AstNode[],
): Region | undefined {
  if (block.switchOp) return;
  const body = statements.slice();
  const edges = Array.from(block.successors, (b) => b.addr);
  const last = body.at(-1);
  let test: ExprNode | undefined;
  if (edges.length === 2) {
    if (
      !(last instanceof IfNode) || last.elseBlock ||
      last.thenBlock.statements.length !== 1
    ) return;
    const jump = last.thenBlock.statements[0];
    if (!(jump instanceof GotoNode) || !edges.includes(jump.target)) return;
    if (edges[0] !== jump.target) edges.reverse();
    test = last.condition as ExprNode;
    body.pop();
  } else if (edges.length === 1) {
    if (last instanceof GotoNode) {
      if (last.target !== edges[0]) return;
      body.pop();
    }
  } else if (edges.length || !isFunctionExit(last)) return;
  if (
    body.some((s) =>
      someAst(s, (n) =>
        n instanceof GotoNode ||
        (isFunctionExit(n) && (edges.length !== 0 || n !== last)))
    )
  ) return;
  return { body, edges, test };
}

type Graph = Map<number, Region>;

// Emit a DAG after cutting the back edges. The first common postdominator
// belongs after the if, even when it is at a lower address than either arm.
function emit(graph: Graph, entry: number): AstNode[] | undefined {
  const post = new Map<number, number[]>();
  const active = new Set<number>();
  function visit(id: number): number[] | undefined {
    if (post.has(id)) return post.get(id);
    const r = graph.get(id);
    if (!r || active.has(id)) return;
    active.add(id);
    let common: number[] | undefined;
    for (const edge of r.edges) {
      const path = visit(edge);
      if (!path) return;
      common = common?.filter((x) => path.includes(x)) ?? path;
    }
    active.delete(id);
    const path = [id, ...(common ?? [])];
    post.set(id, path);
    return path;
  }
  if (!visit(entry)) return;
  // Bound duplication when early returns split a shared tail.
  let budget = post.size * 2;
  function sequence(
    id: number | undefined,
    stop?: number,
  ): AstNode[] | undefined {
    const out: AstNode[] = [];
    while (id !== undefined && id !== stop) {
      if (--budget < 0) return;
      const r = graph.get(id)!;
      out.push(...cloneAst(r.body));
      if (!r.test) {
        id = r.edges[0];
        continue;
      }
      const join = post.get(id)![1];
      const yes = sequence(r.edges[0], join);
      const no = sequence(r.edges[1], join);
      if (!yes || !no) return;
      const range = r.test.addrRange;
      const test = cloneAst(r.test);
      if (!yes.length) {
        out.push(
          new IfNode(range, negateExpression(test), new BlockNode(range, no)),
        );
      } else {out.push(
          new IfNode(
            range,
            test,
            new BlockNode(range, yes),
            no.length ? new BlockNode(range, no) : undefined,
          ),
        );}
      id = join;
    }
    return out;
  }
  return sequence(entry);
}

// Only duplicate a straight-line return path. A path leading into a
// different loop, or a conditional continuation, must remain outside.
function returnPath(
  graph: Graph,
  id: number,
  members: Set<number>,
): AstNode[] | undefined {
  const path: AstNode[] = [];
  const seen = new Set<number>();
  while (!members.has(id) && !seen.has(id)) {
    const r = graph.get(id);
    if (!r || r.test || r.body.some((s) => s instanceof LoopNode)) return;
    seen.add(id);
    path.push(...r.body);
    if (!r.edges.length) return path;
    id = r.edges[0];
  }
}

function collapse(graph: Graph, header: number, members: Set<number>): boolean {
  const inner: Graph = new Map();
  const exits = new Set<number>();
  const latches: Region[] = [];
  for (const [id, r] of graph) {
    if (!members.has(id)) {
      if (r.edges.some((t) => members.has(t) && t !== header)) return false;
      continue;
    }
    inner.set(id, { ...r, edges: r.edges.slice() });
    if (r.edges.includes(header)) latches.push(inner.get(id)!);
    for (const edge of r.edges) if (!members.has(edge)) exits.add(edge);
  }
  if (!latches.length || !exits.size) return false;
  const latch = latches.length === 1 ? latches[0] : undefined;
  const normal = [...exits].find((e) => !returnPath(graph, e, members)) ??
    latch?.edges.find((e) => exits.has(e)) ?? [...exits][0];
  for (const id of exits) {
    if (id === normal) continue;
    const body = returnPath(graph, id, members);
    if (!body) return false;
    inner.set(id, { body, edges: [] });
  }

  const range: [number, number] = [header, Math.max(...members)];
  const postTest = latch?.test && latch.edges.includes(normal) &&
    ![...inner.values()].some((r) => r !== latch && r.edges.includes(normal));
  let condition: ExprNode;
  if (postTest && latch?.test) {
    condition = latch.edges[0] === header
      ? latch.test
      : negateExpression(latch.test);
    latch.edges = [];
    latch.test = undefined;
  } else {
    // All non-local transfers are represented explicitly in the body.
    condition = new ConstExpr(range, 1);
    inner.set(normal, { body: [new BreakNode(range)], edges: [] });
    inner.set(-1, { body: [new ContinueNode(range)], edges: [] });
    for (const r of latches) {
      r.edges = r.edges.map((t) => t === header ? -1 : t);
    }
  }
  const body = emit(inner, header);
  if (!body) return false;
  if (body.at(-1) instanceof ContinueNode) body.pop();
  const loop = new LoopNode(
    range,
    postTest ? LoopType.DoWhile : LoopType.While,
    undefined,
    condition,
    undefined,
    new BlockNode(range, body),
  );
  for (const id of members) graph.delete(id);
  graph.set(header, { body: [loop], edges: [normal] });
  return true;
}

export function structureLoopRegions(
  entry: number,
  blocks: Map<IRBasicBlock, AstNode[]>,
  loops: readonly { header: number; blocks: Set<number> }[],
): AstNode[] | undefined {
  if (blocks.size > 64 || loops.length > 8) return;
  const graph: Graph = new Map();
  for (const [b, stmts] of blocks) {
    const region = readRegion(b, stmts);
    if (!region) return;
    graph.set(b.addr, region);
  }
  // A trap-only side exit cannot rejoin. Emit its guard in the predecessor
  // before computing postdominators so both normal paths can still share a
  // continuation (in particular, the induction step of a rotated loop).
  const traps = new Set<number>();
  for (const [b] of blocks) {
    if (
      b.instructions.length === 1 &&
      b.instructions[0].opcode === IROpcode.Trap &&
      !b.successors.size
    ) traps.add(b.addr);
  }
  for (const region of graph.values()) {
    if (!region.test) continue;
    const [yes, no] = region.edges;
    if (traps.has(yes) === traps.has(no)) continue;
    const taken = traps.has(yes);
    const test = taken ? region.test : negateExpression(region.test);
    const exit = graph.get(taken ? yes : no)!;
    region.body.push(
      new IfNode(
        test.addrRange,
        test,
        new BlockNode(test.addrRange, exit.body),
      ),
    );
    region.test = undefined;
    region.edges = [taken ? no : yes];
  }
  const groups = new Map<number, Set<number>>();
  for (const { header, blocks } of loops) {
    groups.set(header, new Set([...(groups.get(header) ?? []), ...blocks]));
  }
  for (
    const [header, members] of [...groups].sort((a, b) => a[1].size - b[1].size)
  ) {
    if (!collapse(graph, header, members)) return;
  }
  return emit(graph, entry);
}
