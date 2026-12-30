import { BinaryOperator } from "../ir/IRTypes.ts";
import type { SwitchFact } from "../analysis/FunctionFacts.ts";
import type { SwiftDecisionTree } from "../analysis/SwiftDecisionTree.ts";
import {
  switchCases,
  switchGroups,
  switchSelector,
  type SwitchSynthContext,
} from "./SwitchSynthesizer.ts";
import { dagPostdominators } from "../analysis/Postdominators.ts";
import { negateExpression } from "../ast/Condition.ts";
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  cloneAst,
  ConstExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  GotoNode,
  IfNode,
  LoopNode,
  LoopType,
  SwitchCase,
  SwitchNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRBasicBlock, IROpcode } from "../ir/IR.ts";
import {
  isFunctionExit,
  someAst,
  statementTerminates,
  variableReadNames,
  walkAst,
} from "../ast/AstTraversal.ts";

// Only after propagating the header temporaries do we know whether the
// guard can become a while condition without skipping work on each visit.
export function simplifyRegionLoops(statements: AstNode[]): void {
  const justBreak = (block: BlockNode) =>
    block.statements.length === 1 && block.statements[0] instanceof BreakNode &&
    !block.statements[0].loopLabel;
  walkAst(statements, (loop) => {
    if (
      !(loop instanceof LoopNode) || loop.loopType !== LoopType.While ||
      !(loop.condition instanceof ConstExpr) || loop.condition.value !== 1
    ) return;
    const [guard] = loop.body.statements;
    // A previous pass may have flattened the alternative and removed
    // preceding setup, leaving a standalone exit at the loop header.
    if (
      guard instanceof IfNode && !guard.elseBlock && justBreak(guard.thenBlock)
    ) {
      loop.condition = negateExpression(guard.condition as ExprNode);
      loop.body.statements.shift();
    } else if (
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
    // Expose successive exits as guards. Only the arm staying in the loop
    // can fall through, and its declarations must keep their original scope.
    while (true) {
      const tail = body.at(-1);
      if (!(tail instanceof IfNode) || !tail.elseBlock) break;
      const yes = tail.thenBlock, no = tail.elseBlock;
      const stops = (arm: BlockNode, other: BlockNode) =>
        justBreak(arm) || ((isFunctionExit(arm.statements.at(-1)) ||
          arm.statements.at(-1) instanceof BreakNode) &&
          other.statements.at(-1) instanceof ContinueNode);
      const invert = stops(no, yes);
      if (!invert && !stops(yes, no)) break;
      const step = invert ? yes : no;
      if (
        !step.statements.length ||
        step.statements.some((s) => s instanceof VariableDeclNode)
      ) break;
      if (invert) {
        tail.condition = negateExpression(tail.condition as ExprNode);
        tail.thenBlock = no;
      }
      tail.elseBlock = undefined;
      body.push(...step.statements);
    }
    if (body.at(-1) instanceof ContinueNode) body.pop();
  }, "post");
}

// An endless loop whose final statements all test for exit is a
// post-tested loop. Preserve evaluation order with short-circuit AND.
// A continue would start evaluating tests it previously skipped, and
// declarations in the body go out of scope before the latch.
export function recoverLoopLatch(statements: AstNode[]): void {
  walkAst(statements, (loop) => {
    if (
      !(loop instanceof LoopNode) || loop.loopType !== LoopType.While ||
      loop.init || loop.iter ||
      !(loop.condition instanceof ConstExpr) || loop.condition.value !== 1
    ) return;
    const body = loop.body.statements;
    let keep: ExprNode | undefined;
    let end = body.length;
    while (end > 1) {
      const guard = body[end - 1];
      if (
        !(guard instanceof IfNode) || guard.elseBlock || guard.swiftPattern ||
        !(guard.condition instanceof ExprNode) ||
        guard.thenBlock.statements.length !== 1
      ) break;
      const exit = guard.thenBlock.statements[0];
      if (!(exit instanceof BreakNode) || exit.loopLabel) break;
      const test = negateExpression(guard.condition);
      keep = keep
        ? new BinaryExpr(guard.addrRange, BinaryOperator.LogAnd, test, keep)
        : test;
      end--;
    }
    if (
      !keep ||
      someAst(body, (n) =>
        n instanceof ContinueNode || n instanceof GotoNode ||
        n instanceof VariableDeclNode)
    ) return;
    loop.loopType = LoopType.DoWhile;
    loop.condition = keep;
    body.length = end;
  }, "post");
}

interface Region {
  body: AstNode[];
  // A conditional has its taken edge first. A terminal has no edges.
  edges: number[];
  test?: ExprNode;
  // Labels stay in edge order when loop collapse redirects a back edge.
  dispatch?: {
    addr: number;
    selector: ExprNode;
    labels: (number | "default")[][];
  };
}

function readRegion(
  block: IRBasicBlock,
  statements: AstNode[],
  fact?: SwitchFact,
  ctx?: SwitchSynthContext,
): Region | undefined {
  let body = statements.slice();
  let edges = Array.from(block.successors, (b) => b.addr);
  let dispatch: Region["dispatch"];
  const last = body.at(-1);
  let test: ExprNode | undefined;
  if (block.switchOp) {
    const { addr, defaultAddr } = block.switchOp;
    if (
      !fact || !ctx || defaultAddr === undefined ||
      fact.defaultBlock?.addr !== defaultAddr ||
      !(last instanceof ExprStmtNode && last.expr instanceof CallExpr &&
        last.addrRange[0] === addr && last.expr.branchTargets)
    ) return;
    const selector = switchSelector(fact, ctx);
    if (!selector) return;
    const groups = switchGroups(fact);
    const labels: (number | "default")[][] = [];
    // If a case also handles default, place it last and share its body.
    const aliases = groups.get(defaultAddr) ?? [];
    groups.delete(defaultAddr);
    labels.push(...groups.values(), [...aliases, "default"]);
    const targets = [...groups.keys(), defaultAddr];
    if (
      targets.length !== edges.length || edges.some((e) => !targets.includes(e))
    ) return;
    edges = targets;
    dispatch = { addr, selector, labels };
    body.pop();
    const setup = fact.expression.dispatchAddrs;
    if (setup) body = body.filter((s) => !setup.has(s.addrRange[0]));
  } else if (edges.length === 2) {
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
  return { body, edges, test, dispatch };
}

type Graph = Map<number, Region>;

// Emit a DAG after cutting the back edges. The first common postdominator
// belongs after the if, even when it is at a lower address than either arm.
function emit(
  graph: Graph,
  entry: number,
  portable = false,
): AstNode[] | undefined {
  const post = dagPostdominators(entry, (id) => graph.get(id)?.edges);
  if (!post) return;
  // Bound duplication when early returns split a shared tail.
  let budget = graph.size * 2;
  function sequence(
    id: number | undefined,
    stop?: number,
    inCase = false,
    depth = 0,
  ): AstNode[] | undefined {
    if (depth > 64) return;
    const out: AstNode[] = [];
    while (id !== undefined && id !== stop) {
      const r = graph.get(id)!;
      // Cutting back edges adds one shared continue sentinel. Each latch
      // needs its own transfer, but none of them duplicates a basic block.
      if (id !== -1 && --budget < 0) return;
      const body = cloneAst(r.body);
      // The loop exit sentinel may also be reached outside a switch.
      // Label only the copy whose break crosses a case boundary.
      if (inCase && body[0] instanceof BreakNode) {
        body[0].loopLabel = "loop_" + entry.toString(16);
      }
      out.push(...body);
      let join = post?.parent.get(id);
      if (r.dispatch) {
        const { addr, selector, labels } = r.dispatch;
        // An early return cannot reach the continuation. Avoid copying
        // the next dispatch into every arm that does reach it.
        if (join === undefined) {
          const continuing = r.edges.filter((edge) => {
            const arm = graph.get(edge)!;
            return arm.edges.length || !isFunctionExit(arm.body.at(-1));
          });
          if (continuing.length >= 2) join = post?.common(continuing);
        }
        const cases: SwitchCase[] = [];
        for (const [i, edge] of r.edges.entries()) {
          // A real edge to the following case enters its body. Stop
          // there and let the renderer spell out the fallthrough. A
          // direct edge to the common join still needs a break.
          const next = r.edges[i + 1];
          const target = graph.get(edge)!;
          const fallsThrough = !portable && next !== undefined &&
            edge !== join &&
            next !== join && target.edges.length === 1 &&
            target.edges[0] === next;
          const arm = sequence(
            edge,
            fallsThrough ? next : join,
            true,
            depth + 1,
          );
          if (!arm) return;
          const tail = arm.at(-1);
          if (
            !fallsThrough && !statementTerminates(tail) &&
            !(tail instanceof ContinueNode) &&
            !(tail instanceof BreakNode)
          ) {
            const at = tail?.addrRange[1] ?? edge;
            arm.push(new BreakNode([at, at]));
          }
          cases.push(...switchCases(edge, labels[i], arm));
        }
        const end = cases.reduce(
          (max, c) => Math.max(max, c.addrRange[1]),
          addr,
        );
        const dispatch = new SwitchNode([addr, end], cloneAst(selector), cases);
        out.push(dispatch);
        // With no continuation, every path returns, retries or exits the
        // loop. A renderer without labeled breaks can leave the switch
        // first, then break the loop. Never skip a real continuation.
        if (portable && join === undefined && !inCase) {
          let exit = false;
          for (const arm of cases) {
            const last = arm.body.statements.at(-1);
            if (
              last instanceof BreakNode &&
              last.loopLabel === "loop_" + entry.toString(16)
            ) {
              last.loopLabel = undefined;
              exit = true;
            }
          }
          if (exit) out.push(new BreakNode(dispatch.addrRange));
        }
        id = join;
        continue;
      }
      if (!r.test) {
        id = r.edges[0];
        continue;
      }
      const yes = sequence(r.edges[0], join, inCase, depth + 1);
      if (!yes) return;
      const no = sequence(r.edges[1], join, inCase, depth + 1);
      if (!no) return;
      const range = r.test.addrRange;
      const test = cloneAst(r.test);
      if (!yes.length) {
        out.push(
          new IfNode(range, negateExpression(test), new BlockNode(range, no)),
        );
      } else if (
        yes.at(-1) instanceof ContinueNode &&
        no.some((n) => n instanceof IfNode) &&
        !no.some((n) => n instanceof VariableDeclNode)
      ) {
        // A successful match retries the loop. Keep long chains of tests
        // at one indentation level instead of nesting every failed match.
        out.push(new IfNode(range, test, new BlockNode(range, yes)), ...no);
      } else {
        out.push(
          new IfNode(
            range,
            test,
            new BlockNode(range, yes),
            no.length ? new BlockNode(range, no) : undefined,
          ),
        );
      }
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
    if (
      !r || r.test || r.dispatch || r.body.some((s) => s instanceof LoopNode)
    ) return;
    seen.add(id);
    path.push(...r.body);
    if (!r.edges.length) return path;
    id = r.edges[0];
  }
}

function collapse(
  graph: Graph,
  header: number,
  members: Set<number>,
  portable: boolean,
): boolean {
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
  if (!latches.length) return false;
  // A break and a failed loop test can each go through a different
  // jump-only block. Keep their common continuation outside the loop.
  let commonExit: number | undefined;
  if (exits.size > 1) {
    const targets = new Map<number, number>();
    for (const exit of exits) {
      let target = exit;
      const seen = new Set<number>();
      while (!seen.has(target) && !members.has(target)) {
        const r = graph.get(target);
        if (
          !r || r.body.length || r.test || r.dispatch || r.edges.length !== 1
        ) break;
        seen.add(target);
        target = r.edges[0];
      }
      if (members.has(target) || seen.has(target)) return false;
      targets.set(exit, target);
    }
    // Merge each group even if a separate early return leaves the loop.
    // Prefer the common continuation to the unrelated return below.
    const joins = new Set(targets.values());
    if (joins.size < exits.size) {
      exits.clear();
      for (const r of inner.values()) {
        r.edges = r.edges.map((t) => targets.get(t) ?? t);
      }
      for (const target of targets.values()) {
        if (exits.has(target)) commonExit ??= target;
        exits.add(target);
      }
    }
  }
  const latch = latches.length === 1 ? latches[0] : undefined;
  // If the header exits directly to the common continuation, keep
  // straight-line side-exit work inside the loop before a break. Copying
  // the epilogue into the header instead can split a single return.
  const out = inner.get(header)?.edges.find((e) => exits.has(e));
  const shared = out !== undefined && exits.size > 1 &&
    [...exits].every((e) => {
      if (e === out) return true;
      const r = graph.get(e);
      return r && !r.test && !r.dispatch && r.edges.length === 1 &&
        r.edges[0] === out &&
        !r.body.some((n) => n instanceof LoopNode);
    });
  const normal = shared
    ? out
    : [...exits].find((e) => !returnPath(graph, e, members)) ??
      commonExit ?? latch?.edges.find((e) => exits.has(e)) ?? [...exits][0];
  for (const id of exits) {
    if (id === normal) continue;
    if (shared) {
      const region = graph.get(id)!;
      inner.set(id, { body: region.body.slice(), edges: [normal] });
      continue;
    }
    const body = returnPath(graph, id, members);
    if (!body) return false;
    inner.set(id, { body, edges: [] });
  }

  const range: [number, number] = [header, Math.max(...members)];
  // If a side exit goes straight to the normal continuation, emit its
  // break before computing postdominators. Otherwise each early exit
  // duplicates the remaining iterations of an unrolled loop.
  if (
    latch?.test && latch.edges.includes(normal) &&
    ![...inner.values()].some((r) => r.dispatch)
  ) {
    for (const [id, r] of inner) {
      if (r === latch || !r.test || !r.edges.includes(normal)) continue;
      const test = r.edges[0] === normal ? r.test : negateExpression(r.test);
      inner.set(id, {
        body: [
          ...r.body,
          new IfNode(
            test.addrRange,
            test,
            new BlockNode(test.addrRange, [new BreakNode(test.addrRange)]),
          ),
        ],
        edges: r.edges.filter((e) => e !== normal),
      });
    }
  }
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
    // A closed loop can have several latches but no lexical successor.
    if (exits.size) {
      inner.set(normal, { body: [new BreakNode(range)], edges: [] });
    }
    inner.set(-1, { body: [new ContinueNode(range)], edges: [] });
    for (const r of latches) {
      r.edges = r.edges.map((t) => t === header ? -1 : t);
    }
  }
  const body = emit(inner, header, portable);
  if (!body) return false;
  const label = "loop_" + header.toString(16);
  if (body.at(-1) instanceof ContinueNode) body.pop();
  const loop = new LoopNode(
    range,
    postTest ? LoopType.DoWhile : LoopType.While,
    undefined,
    condition,
    undefined,
    new BlockNode(range, body),
  );
  if (someAst(body, (n) => n instanceof BreakNode && n.loopLabel === label)) {
    if (portable) return false;
    loop.loopLabel = label;
  }
  for (const id of members) graph.delete(id);
  graph.set(header, { body: [loop], edges: exits.size ? [normal] : [] });
  return true;
}

// Stop at the boundary of the single-entry acyclic prefix. A cycle after
// the join must not invalidate postdominance inside the switch. Treat each
// external entry as a distinct exit, so paths to different entries stay apart.
function localJoin(root: IRBasicBlock) {
  const owned = new Set([root]);
  const incoming = new Map<IRBasicBlock, number>();
  for (const block of owned) {
    if (owned.size > 4096) return;
    for (const next of block.successors) {
      if (next === root) return;
      const count = (incoming.get(next) ?? 0) + 1;
      incoming.set(next, count);
      if (count === next.predecessors.size) owned.add(next);
    }
  }
  return dagPostdominators(root, (b) => owned.has(b) ? [...b.successors] : [])
    ?.parent.get(root);
}

const flag = /^(?:vf|nf|cf|zf)$/;

// An unsigned guard after SUB index, key, min accepts exactly
// min...min+count-1, including when the subtraction wraps. Only remove the
// normalization if neither the index nor its flags escape the dispatch.
function restoreTableKeys(
  graph: Graph,
  pred: IRBasicBlock,
  guard: Region,
  dispatch: NonNullable<Region["dispatch"]>,
) {
  const normalize = pred.instructions.at(-3), cmp = pred.instructions.at(-2);
  const selector = dispatch.selector;
  if (
    !normalize || !cmp || cmp.mnemonic !== "cmp" ||
    !(selector instanceof VarRefExpr) || !/^[wx]\d+$/.test(selector.name) ||
    normalize.unlifted?.length || normalize.setsFlags ||
    normalize.endAddr !== cmp.addr
  ) return;
  const pos = guard.body.findIndex((n) => n.addrRange[0] === normalize.addr);
  const write = guard.body[pos];
  if (
    !(write instanceof AssignmentNode) ||
    !(write.target instanceof VarRefExpr) ||
    write.target.name !== selector.name || !(write.value instanceof BinaryExpr)
  ) return;
  const value = write.value;
  if (
    !(value.left instanceof VarRefExpr) ||
    !/^[wx]\d+$/.test(value.left.name) ||
    value.left.name[0] !== selector.name[0] ||
    !(value.right instanceof ConstExpr) ||
    typeof value.right.value !== "number" ||
    !Number.isSafeInteger(value.right.value) || value.right.value <= 0
  ) return;
  const mask = normalize.mnemonic === "and" && value.op === "&";
  if (!mask) {
    if (
      value.right.value > 4095 ||
      !(normalize.mnemonic === "sub" && value.op === "-" ||
        normalize.mnemonic === "add" && value.op === "+")
    ) return;
    value.wrapsInteger = true;
  }
  const flags = guard.body.slice(pos + 1);
  if (
    flags.some((s) =>
      !(s instanceof AssignmentNode &&
        s.addrRange[0] === cmp.addr && s.target instanceof VarRefExpr &&
        flag.test(s.target.name) &&
        !someAst(s.value, (n) => n instanceof CallExpr))
    )
  ) return;
  const index = selector.name.slice(1);
  for (const region of graph.values()) {
    const uses = region === guard
      ? guard.body.slice(0, pos)
      : region.body.slice();
    if (region.test && region !== guard) uses.push(region.test);
    if (region.dispatch && region.dispatch !== dispatch) {
      uses.push(region.dispatch.selector);
    }
    for (const name of variableReadNames(uses)) {
      if (flag.test(name) || name === "w" + index || name === "x" + index) {
        return;
      }
    }
  }
  guard.body.length = pos;
  if (mask) {
    // Bits discarded by AND cannot be recovered as unique source keys.
    // The guard still determines the table size and the default edge.
    dispatch.selector = value;
    return;
  }
  const min = value.op === "-" ? value.right.value : -value.right.value;
  dispatch.labels = dispatch.labels.map((labels) =>
    labels.map((n) => n === "default" ? n : n + min)
  );
  dispatch.selector = value.left;
}

function readsFlags(blocks: Map<IRBasicBlock, AstNode[]>) {
  return [...blocks.values()].some((stmts) =>
    [...variableReadNames(stmts)].some((name) => flag.test(name))
  );
}

function useDecision(
  graph: Graph,
  { root, register, tests, cases, fallback }: SwiftDecisionTree,
) {
  // Redirect only the root. A shared subtree can still have other entries.
  for (const block of tests) {
    const region = graph.get(block.addr);
    if (
      !region ||
      region.body.some((s) =>
        !(s instanceof AssignmentNode && s.target instanceof VarRefExpr &&
          flag.test(s.target.name) && !someAst(s.value, (n) =>
            n instanceof CallExpr))
      )
    ) return false;
  }
  graph.set(root.addr, {
    body: [],
    edges: [...cases.keys(), fallback],
    dispatch: {
      addr: root.addr,
      selector: new VarRefExpr([root.addr, root.endAddr], register),
      labels: [...cases.values(), ["default"]],
    },
  });
  return true;
}

// A large function or an unresolved branch elsewhere can rule out a
// whole-function graph. Recover closed switch regions independently.
// Leave every external entry, including the continuation, in the layout.
export function localSwitchRegions(
  entry: number,
  blocks: Map<IRBasicBlock, AstNode[]>,
  switches: readonly SwitchFact[],
  ctx: SwitchSynthContext,
  decisions: readonly SwiftDecisionTree[] = [],
): Map<IRBasicBlock, AstNode[]> {
  const facts = new Map(switches.map((fact) => [fact.block, fact]));
  const trees = new Map(
    (decisions.length && !readsFlags(blocks) ? decisions : []).map((
      tree,
    ) => [tree.root, tree]),
  );
  const replacements = new Map<IRBasicBlock, AstNode[]>();
  const layout = [...blocks.keys()];
  for (const [index, root] of layout.entries()) {
    const fact = facts.get(root);
    const tree = trees.get(root);
    if ((!fact && !tree) || replacements.has(root)) continue;
    const stop = fact?.joinBlock ?? localJoin(root);
    if (stop === root) continue;
    const members = new Set([root]);
    const graph: Graph = new Map();
    for (const block of members) {
      if (members.size > 4096 || replacements.has(block)) break;
      const body = blocks.get(block);
      const region = body && readRegion(block, body, facts.get(block), ctx);
      if (!region) break;
      graph.set(block.addr, region);
      for (const next of block.successors) {
        if (next !== stop) members.add(next);
      }
    }
    if (graph.size !== members.size) continue;
    if (
      [...members].some((b) =>
        b !== root &&
        (b.addr === entry || [...b.predecessors].some((p) => !members.has(p)))
      )
    ) continue;

    if (tree && !useDecision(graph, tree)) continue;
    // A sentinel ends each path without copying the continuation into it.
    if (stop) graph.set(stop.addr, { body: [], edges: [] });
    const statements = emit(graph, root.addr);
    if (!statements) continue;
    if (stop) {
      let next = index + 1;
      while (members.has(layout[next])) next++;
      if (layout[next] !== stop) {
        statements.push(new GotoNode([root.endAddr, root.endAddr], stop.addr));
      }
    }
    for (const block of members) replacements.set(block, []);
    replacements.set(root, statements);
  }
  return replacements;
}

export function structureLoopRegions(
  entry: number,
  blocks: Map<IRBasicBlock, AstNode[]>,
  loops: readonly { header: number; blocks: Set<number> }[],
  switches: readonly SwitchFact[] = [],
  ctx?: SwitchSynthContext,
  decisions: readonly SwiftDecisionTree[] = [],
  transfers?: "swift" | "portable",
): AstNode[] | undefined {
  if (blocks.size > 4096 || loops.length > 64) return;
  const graph: Graph = new Map();
  const facts = new Map(switches.map((fact) => [fact.block, fact]));
  for (const [b, stmts] of blocks) {
    const region = readRegion(b, stmts, facts.get(b), ctx);
    if (!region) return;
    graph.set(b.addr, region);
  }
  // The range check and table have the same default. Only skip the
  // check if every operation on the in-range edge belongs to the table.
  for (const fact of switches) {
    const checked = fact.switchOp.checkedIndex;
    const table = graph.get(fact.block.addr);
    if (
      !checked || !table?.dispatch || table.body.length ||
      !fact.expression.dispatchAddrs?.has(checked.guard)
    ) continue;
    const [pred] = fact.block.predecessors;
    const guard = pred && graph.get(pred.addr);
    if (
      !guard?.test || someAst(guard.test, (n) => n instanceof CallExpr) ||
      !guard.edges.includes(fact.block.addr) ||
      !guard.edges.includes(fact.switchOp.defaultAddr!)
    ) continue;
    restoreTableKeys(graph, pred, guard, table.dispatch);
    guard.test = undefined;
    guard.edges = [fact.block.addr];
  }
  if (decisions.length && !readsFlags(blocks)) {
    for (const tree of decisions) useDecision(graph, tree);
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
    if (!collapse(graph, header, members, transfers === "portable")) return;
  }
  // A scalar remainder may have two entries. One path goes directly
  // to the body and another checks the count first. Neither dominates
  // the other. Keep the external test and repeat it after the body.
  const joins = new Set(
    Array.from(blocks.keys()).filter((b) => b.predecessors.size > 1).map((b) =>
      b.addr
    ),
  );
  for (const [id, guard] of graph) {
    if (
      !joins.has(id) || !guard.test || guard.body.length ||
      guard.edges.length !== 2
    ) continue;
    for (const [side, target] of guard.edges.entries()) {
      const body = graph.get(target);
      if (
        !joins.has(target) || !body || body.edges.length !== 1 ||
        body.edges[0] !== id || body.dispatch ||
        body.body.some((s) => s instanceof VariableDeclNode) ||
        guard.edges[1 - side] === id
      ) continue;
      const test = cloneAst(side ? negateExpression(guard.test) : guard.test);
      const range: [number, number] = [
        Math.min(target, id),
        Math.max(test.addrRange[1], body.body.at(-1)?.addrRange[1] ?? target),
      ];
      body.body = [
        new LoopNode(
          range,
          LoopType.DoWhile,
          undefined,
          test,
          undefined,
          new BlockNode(range, body.body),
        ),
      ];
      body.edges = [guard.edges[1 - side]];
      break;
    }
  }
  const structured = emit(graph, entry);
  if (structured || !transfers || !groups.size) return structured;

  // A tangled join outside a loop can exceed the tail duplication budget.
  // Retain the proven loops and let the ordinary branch passes handle the
  // remaining edges. Side exits copied into a loop may now be unreachable.
  const live = new Set([entry]);
  for (const id of live) {
    const region = graph.get(id);
    if (!region || region.dispatch) return;
    for (const next of region.edges) live.add(next);
  }
  const layout = Array.from(blocks.keys(), (b) => b.addr).filter((addr) =>
    live.has(addr)
  );
  if (layout[0] !== entry) return;
  const result: AstNode[] = [];
  for (const [index, id] of layout.entries()) {
    const { body, edges, test } = graph.get(id)!;
    result.push(...body);
    if (test) {
      const range = test.addrRange;
      result.push(
        new IfNode(
          test.addrRange,
          test,
          new BlockNode(range, [
            new GotoNode(range, edges[0]),
          ]),
        ),
      );
    }
    const next = edges.at(-1);
    if (next !== undefined && next !== layout[index + 1]) {
      const at = test?.addrRange[0] ?? body.at(-1)?.addrRange[0] ?? id;
      result.push(new GotoNode([at, at], next));
    }
  }
  return result;
}
