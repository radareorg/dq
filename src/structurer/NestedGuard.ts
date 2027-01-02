import { sameAstValue } from "../ast/ValueEquality.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  CastExpr,
  cloneAst,
  ConstExpr,
  ContinueNode,
  ExprNode,
  ExprStmtNode,
  type FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  hasLoopContinue,
  localFacts,
  someAst,
  variableNames,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  booleanValue,
  isComparisonOperator,
  negateExpression,
} from "../ast/Condition.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { TestAssignment } from "./TestAssignment.ts";

function single(block?: BlockNode) {
  if (block?.statements.length === 1) return block.statements[0];
}

// These exits have the same enclosing scope. Never equate a synthetic
// return or an unresolved value with a concrete return.
function sameExit(a: AstNode | undefined, b: AstNode | undefined) {
  if (a instanceof ContinueNode) return b instanceof ContinueNode;
  if (a instanceof BreakNode) {
    return b instanceof BreakNode && a.loopLabel === b.loopLabel;
  }
  if (
    !(a instanceof ReturnNode && b instanceof ReturnNode) ||
    a.synthetic || b.synthetic || a.flowNull || b.flowNull ||
    a.flowUnreachable || b.flowUnreachable || a.flowZero !== b.flowZero
  ) return false;
  if (!a.expr || !b.expr) return !a.expr && !b.expr;
  return (a.expr instanceof ConstExpr || a.expr instanceof VarRefExpr) &&
    sameAstValue(a.expr, b.expr, "storage");
}

function sameArm(a?: BlockNode, b?: BlockNode): boolean {
  if (!a || !b) return !a && !b;
  const l = single(a), r = single(b);
  return sameExit(l, r) ||
    l instanceof AssignmentNode && r instanceof AssignmentNode &&
      !l.indirectStore && !r.indirectStore &&
      l.target instanceof VarRefExpr && r.target instanceof VarRefExpr &&
      sameAstValue(l.target, r.target, "storage") &&
      (l.value instanceof ConstExpr || l.value instanceof VarRefExpr) &&
      sameAstValue(l.value, r.value, "storage");
}

function guard(node?: AstNode): node is IfNode & { condition: ExprNode } {
  return node instanceof IfNode && !node.swiftPattern &&
    node.condition instanceof ExprNode;
}

// Adjacent tests can share an exit only if the first taken arm cannot
// reach the second test. Keep calls and loads in their original order.
function mergeExits(list: AstNode[]) {
  let end = 0;
  for (const next of list) {
    const prev = list[end - 1];
    if (next instanceof LoopNode) foldLoopHeader(next, prev);
    if (
      guard(prev) && !prev.elseBlock && guard(next) &&
      sameExit(single(prev.thenBlock), single(next.thenBlock))
    ) {
      prev.addrRange = [
        prev.addrRange[0],
        Math.max(prev.addrRange[1], next.addrRange[1]),
      ];
      prev.condition = new BinaryExpr(
        prev.addrRange,
        BinaryOperator.LogOr,
        prev.condition,
        next.condition,
      );
      prev.elseBlock = next.elseBlock;
    } else list[end++] = next;
  }
  list.length = end;
}

function foldLoopHeader(loop: LoopNode, previous?: AstNode) {
  if (
    loop.loopType !== LoopType.While || !(loop.condition instanceof ExprNode)
  ) return;
  const first = loop.body.statements[0];
  if (!guard(first) || first.elseBlock) return;
  const exit = single(first.thenBlock);
  if (!(exit instanceof BreakNode) || exit.loopLabel) return;
  // Keep independently sampled memory tests on separate lines. Combining
  // both can make two reads look like a single range check of one value.
  const loads = (test: ExprNode) =>
    someAst(test, (n) =>
      n instanceof MemExpr ||
      n instanceof ArrayAccessExpr || n instanceof MemberAccessExpr);
  if (loads(loop.condition) && loads(first.condition)) return;
  const keep = negateExpression(first.condition);
  loop.condition = booleanValue(loop.condition) === true
    ? keep
    : new BinaryExpr(
      loop.addrRange,
      BinaryOperator.LogAnd,
      loop.condition,
      keep,
    );
  loop.body.statements.shift();

  // A new header can expose a counted loop. Keep the declaration in
  // its original scope. A continue would newly execute the moved step.
  const step = loop.body.statements.at(-1);
  if (
    loop.init || loop.iter ||
    !(previous instanceof VariableDeclNode) || previous.immutable ||
    !(previous.initializer instanceof ConstExpr) ||
    !/^(?:u?int(?:8|16|32|64)_t|int)$/.test(previous.typeInfo.name) ||
    !(loop.condition instanceof BinaryExpr) ||
    !isComparisonOperator(loop.condition.op) ||
    !(loop.condition.left instanceof VarRefExpr) ||
    loop.condition.left.name !== previous.name ||
    !(step instanceof AssignmentNode) || step.indirectStore ||
    !(step.target instanceof VarRefExpr) ||
    step.target.name !== previous.name ||
    !(step.value instanceof BinaryExpr) ||
    step.value.op !== "+" && step.value.op !== "-" ||
    !(step.value.left instanceof VarRefExpr) ||
    step.value.left.name !== previous.name ||
    !(step.value.right instanceof ConstExpr) ||
    hasLoopContinue(loop.body) ||
    someAst(
      loop.body,
      (n) =>
        n instanceof VariableDeclNode && n.name === previous.name ||
        n instanceof AssignmentNode && n !== step &&
          n.target instanceof VarRefExpr &&
          n.target.name === previous.name,
    )
  ) return;
  loop.loopType = LoopType.For;
  loop.init = new AssignmentNode(
    previous.addrRange,
    cloneAst(step.target),
    previous.initializer,
  );
  previous.initializer = undefined;
  loop.iter = loop.body.statements.pop();
}

// if (a) { tmp = value; if (tmp op k) work; }
// Keep the write and its conversion on the taken path, including when
// the second test fails and a later statement reads tmp.
export function recoverNestedGuards(fn: FunctionNode) {
  let facts: ReturnType<typeof localFacts> | undefined;
  walkAst(fn.body, (outer) => {
    if (outer instanceof BlockNode) return mergeExits(outer.statements);
    if (!guard(outer)) return;
    const arm = outer.thenBlock.statements;
    // Factoring the same alternative out of a diamond leaves exactly
    // one short-circuit evaluation of the two conditions.
    const yes = single(outer.thenBlock), no = single(outer.elseBlock);
    if (guard(yes) && sameArm(outer.elseBlock, yes.elseBlock)) {
      outer.condition = new BinaryExpr(
        outer.addrRange,
        BinaryOperator.LogAnd,
        outer.condition,
        yes.condition,
      );
      outer.thenBlock = yes.thenBlock;
      return;
    }
    if (guard(no) && sameArm(outer.thenBlock, no.thenBlock)) {
      outer.condition = new BinaryExpr(
        outer.addrRange,
        BinaryOperator.LogOr,
        outer.condition,
        no.condition,
      );
      outer.elseBlock = no.elseBlock;
      return;
    }
    if (arm.length !== 2) return;
    const [set, inner] = arm;
    if (
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) || !(set.value instanceof ExprNode) ||
      !guard(inner) || !sameArm(outer.elseBlock, inner.elseBlock)
    ) return;
    const test = inner.condition;
    if (
      !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
      test.floating || test.floatCompareBits ||
      !(test.right instanceof ConstExpr)
    ) return;
    const read = test.left instanceof CastExpr ? test.left.expr : test.left;
    if (!(read instanceof VarRefExpr) || read.name !== set.target.name) return;
    facts ??= localFacts(fn.body.statements);
    const type = facts.declarations.get(read.name)?.typeInfo;
    if (
      !type || type.isArray || /\bvolatile\b/.test(type.name) ||
      facts.addressTaken.has(read.name)
    ) return;

    const value = new TestAssignment(set.addrRange, set.target, set.value);
    value.typeInfo = type;
    const rhs = cloneAst(test);
    if (rhs.left instanceof CastExpr) rhs.left.expr = value;
    else rhs.left = value;
    outer.condition = new BinaryExpr(
      outer.addrRange,
      BinaryOperator.LogAnd,
      outer.condition,
      rhs,
    );
    outer.thenBlock = inner.thenBlock;
  }, "post");
}

// Two error checks may select different status values before the
// same cleanup and return. Keep both stores at their original widths.
function sameCleanup(left: AstNode[], right: AstNode[]) {
  if (left.length < 3 || left.length !== right.length) return false;
  let call = false;
  for (let i = 1; i < left.length; i++) {
    const a = left[i], b = right[i];
    if (i === left.length - 1) {
      return call && a instanceof ReturnNode && b instanceof ReturnNode &&
        !a.synthetic && !b.synthetic && !a.flowNull && !b.flowNull &&
        !a.flowUnreachable && !b.flowUnreachable &&
        a.expr instanceof VarRefExpr && b.expr instanceof VarRefExpr &&
        sameAstValue(a.expr, b.expr, "copy");
    }
    if (
      a instanceof ExprStmtNode && b instanceof ExprStmtNode &&
      a.expr instanceof CallExpr && b.expr instanceof CallExpr &&
      a.expr.targetAddr !== undefined && sameAstValue(a.expr, b.expr, "copy")
    ) {
      call = true;
      continue;
    }
    if (
      !(a instanceof AssignmentNode && b instanceof AssignmentNode &&
        !a.indirectStore && !b.indirectStore &&
        a.target instanceof VarRefExpr && b.target instanceof VarRefExpr &&
        a.value instanceof VarRefExpr && b.value instanceof VarRefExpr &&
        sameAstValue(a.target, b.target, "copy") &&
        sameAstValue(a.value, b.value, "copy"))
    ) return false;
  }
  return false;
}

// When two checks branch to the same return, keep the second check's
// private computations on the right of ||. Preserve the assignments so
// the success path still observes the converted values.
export function recoverSharedReturnGuards(
  fn: FunctionNode,
  pointerBits?: number,
) {
  let facts: ReturnType<typeof localFacts> | undefined;
  function local(ref: VarRefExpr) {
    facts ??= localFacts(fn.body.statements);
    const type = facts.declarations.get(ref.name)?.typeInfo;
    if (
      type && !type.isArray && !/\bvolatile\b/.test(type.name) &&
      !facts.addressTaken.has(ref.name)
    ) return type;
  }
  function exit(node: AstNode) {
    if (
      !(node instanceof IfNode) || node.elseBlock || node.swiftPattern ||
      node.thenBlock.statements.length !== 1
    ) return;
    const ret = node.thenBlock.statements[0];
    if (
      ret instanceof ReturnNode && !ret.synthetic &&
      ret.expr instanceof ConstExpr &&
      !ret.expr.address && !ret.expr.literalKind
    ) return ret;
  }
  function bind(set: AstNode, read: ExprNode) {
    if (
      !(set instanceof AssignmentNode) || set.indirectStore ||
      !(set.target instanceof VarRefExpr) || !(set.value instanceof ExprNode) ||
      !(read instanceof VarRefExpr) || read.name !== set.target.name
    ) return;
    const type = local(read);
    if (!type) return;
    const write = new TestAssignment(set.addrRange, set.target, set.value);
    write.typeInfo = type;
    return write;
  }
  // The second test initializes a local only on the success edge of
  // the first. Leave the assignment on that edge. The first predicate
  // can be repeated because the only intervening write is to a fresh local.
  forEachStatementList(fn.body, (list) => {
    for (let i = 0; i + 2 < list.length; i++) {
      const first = list[i], temp = list[i + 1], second = list[i + 2];
      if (
        !(first instanceof IfNode && second instanceof IfNode &&
          temp instanceof VariableDeclNode &&
          temp.initializer instanceof VarRefExpr) ||
        first.elseBlock || second.elseBlock || first.swiftPattern ||
        second.swiftPattern ||
        temp.immutable || temp.initializer.name === temp.name
      ) continue;
      const test = first.condition, next = second.condition;
      if (
        !(test instanceof BinaryExpr && next instanceof BinaryExpr &&
          test.left instanceof VarRefExpr && next.left instanceof VarRefExpr &&
          test.right instanceof ConstExpr && next.right instanceof ConstExpr) ||
        !isComparisonOperator(test.op) || !isComparisonOperator(next.op) ||
        test.floating || next.floating || test.floatCompareBits ||
        next.floatCompareBits ||
        test.left.name === temp.name || next.left.name !== temp.name ||
        variableNames(first.thenBlock).has(temp.name)
      ) continue;
      const source = local(test.left), slot = local(next.left);
      const scalar = /^(?:u?int(?:32|64)_t|int)$/;
      if (
        !source || !slot || !scalar.test(source.name) || !scalar.test(slot.name)
      ) continue;
      const left = first.thenBlock.statements,
        right = second.thenBlock.statements;
      const copy = left[0], fallback = right[0];
      if (
        !(copy instanceof AssignmentNode &&
          fallback instanceof AssignmentNode &&
          copy.target instanceof VarRefExpr &&
          fallback.target instanceof VarRefExpr &&
          copy.value instanceof VarRefExpr &&
          fallback.value instanceof ConstExpr) ||
        copy.indirectStore || fallback.indirectStore ||
        copy.value.name !== test.left.name ||
        copy.target.name === test.left.name ||
        copy.target.name !== fallback.target.name
      ) continue;
      const saved = local(copy.target);
      if (
        !saved || !scalar.test(saved.name) || saved.size < source.size ||
        !sameCleanup(left, right)
      ) continue;
      const write = new TestAssignment(
        temp.addrRange,
        cloneAst(next.left),
        temp.initializer,
      );
      write.typeInfo = slot;
      temp.initializer = undefined;
      next.left = write;
      first.condition = new BinaryExpr(
        first.addrRange,
        BinaryOperator.LogOr,
        test,
        next,
      );
      left.splice(
        1,
        0,
        new IfNode(
          second.addrRange,
          negateExpression(cloneAst(test)),
          new BlockNode(fallback.addrRange, [fallback]),
        ),
      );
      list.splice(i, 3, temp, first);
    }
  }, "post");
  // If both tests jump to the same cleanup, emit its calls once.
  // Any work evaluating the second condition stays on the short-circuit path.
  walkAst(fn.body, (first) => {
    if (
      !(first instanceof IfNode) || first.swiftPattern ||
      !(first.condition instanceof ExprNode) || !first.elseBlock
    ) return;
    const branch = first.elseBlock.statements;
    const second = branch.at(-1);
    if (
      !(second instanceof IfNode) || second.swiftPattern || !second.elseBlock ||
      !(second.condition instanceof ExprNode) || branch.length > 3
    ) return;
    const a = first.thenBlock.statements, b = second.thenBlock.statements;
    if (
      a.length < 2 || a.length !== b.length || !a.every((x, i) => {
        const y = b[i];
        if (x.addrRange[0] !== y.addrRange[0]) return false;
        if (i === a.length - 1) {
          return x instanceof ReturnNode && y instanceof ReturnNode &&
            !x.synthetic && !y.synthetic && !x.flowNull && !y.flowNull &&
            !x.flowUnreachable && !y.flowUnreachable &&
            x.expr instanceof ConstExpr && y.expr instanceof ConstExpr &&
            sameAstValue(x.expr, y.expr);
        }
        return x instanceof ExprStmtNode && y instanceof ExprStmtNode &&
          x.expr instanceof CallExpr && y.expr instanceof CallExpr &&
          sameAstValue(x.expr, y.expr, "copy");
      })
    ) return;
    const test = cloneAst(second.condition);
    if (branch.length > 1) {
      if (
        !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
        test.floating || test.floatCompareBits ||
        !(test.right instanceof ConstExpr)
      ) return;
      const write = bind(branch[branch.length - 2], test.left);
      if (!write) return;
      if (branch.length === 3) {
        // A non-escaping pointer temporary may be overwritten by its own
        // load. Consume the producer once, before the final assignment.
        if (
          !(write.value instanceof MemExpr) || write.value.hardwareRegister ||
          write.value.symbol
        ) return;
        const ptr = bind(branch[0], write.value.expr);
        if (
          !ptr || !(ptr.value instanceof CallExpr) ||
          !(ptr.target instanceof VarRefExpr) ||
          !(write.target instanceof VarRefExpr) ||
          ptr.target.name !== write.target.name ||
          !pointerBits || ptr.typeInfo?.size !== pointerBits ||
          !/^(?:u?int(?:32|64)_t|uintptr_t)$/.test(ptr.typeInfo.name)
        ) return;
        const load = cloneAst(write.value);
        load.expr = ptr.value;
        write.value = load;
      }
      test.left = write;
    }
    first.condition = new BinaryExpr(
      first.addrRange,
      BinaryOperator.LogOr,
      first.condition,
      test,
    );
    first.elseBlock = second.elseBlock;
  }, "post");
  forEachStatementList(fn.body, (list) => {
    for (let i = 0; i + 1 < list.length; i++) {
      const first = list[i], a = exit(first);
      if (
        !a || !(first instanceof IfNode) ||
        !(first.condition instanceof ExprNode)
      ) continue;
      let j = i + 1;
      while (j < i + 3 && list[j] instanceof AssignmentNode) j++;
      const second = list[j], b = exit(second);
      if (
        !b || !(second instanceof IfNode) ||
        a.addrRange[0] !== b.addrRange[0] ||
        !a.expr || !b.expr || !sameAstValue(a.expr, b.expr)
      ) continue;
      const test = second.condition;
      if (
        !(test instanceof BinaryExpr) || !isComparisonOperator(test.op) ||
        test.floating || test.floatCompareBits ||
        !(test.right instanceof ConstExpr)
      ) continue;
      const rhs = cloneAst(test);
      if (j > i + 1) {
        const last = bind(list[j - 1], test.left);
        if (!last) continue;
        if (j === i + 3) {
          // C does not sequence arithmetic operands. The other input
          // must be an independent, non-escaping local or a literal.
          const op = last.value;
          if (
            !(op instanceof BinaryExpr) || op.floating ||
            ![
              BinaryOperator.Add,
              BinaryOperator.Sub,
              BinaryOperator.And,
              BinaryOperator.Or,
              BinaryOperator.Xor,
            ].includes(op.op)
          ) continue;
          const left = bind(list[i + 1], op.left);
          const input = left ?? bind(list[i + 1], op.right);
          const other = left ? op.right : op.left;
          if (
            !input || !(input.target instanceof VarRefExpr) ||
            !(last.target instanceof VarRefExpr) ||
            last.target.name === input.target.name ||
            !(other instanceof ConstExpr || other instanceof VarRefExpr &&
                other.name !== input.target.name && local(other) &&
                !variableNames(input.value).has(other.name))
          ) continue;
          const combined = cloneAst(op);
          if (left) combined.left = input;
          else combined.right = input;
          last.value = combined;
        }
        rhs.left = last;
      }
      first.condition = new BinaryExpr(
        first.addrRange,
        BinaryOperator.LogOr,
        first.condition,
        rhs,
      );
      list.splice(i + 1, j - i);
    }
  }, "post");
}
