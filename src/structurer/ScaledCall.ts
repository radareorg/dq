import { forEachStatementList, localFacts } from "../ast/AstTraversal.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  IfNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { TypeInfo } from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

function write(n: AstNode) {
  return n instanceof AssignmentNode && !n.indirectStore &&
      n.target instanceof VarRefExpr
    ? n.target.name
    : undefined;
}

// A call followed by self-addition can use one unsigned shift. Keeping
// the call in the selected expression preserves its conditional evaluation.
export function recoverScaledCalls(fn: FunctionNode) {
  let facts: ReturnType<typeof localFacts> | undefined;
  forEachStatementList(fn.body, (list) => {
    for (const [i, n] of list.entries()) {
      if (
        !(n instanceof IfNode && n.elseBlock && n.condition instanceof ExprNode)
      ) continue;
      const a = n.thenBlock.statements, b = n.elseBlock.statements;
      const yes = a.length === 2;
      const work = yes ? a : b, other = yes ? b : a;
      if (work.length !== 2 || other.length !== 1) continue;
      const [first, second] = work, alt = other[0];
      const name = write(first);
      if (
        !name || write(second) !== name || write(alt) !== name ||
        !(first instanceof AssignmentNode && second instanceof AssignmentNode &&
          alt instanceof AssignmentNode)
      ) continue;
      const call = first.value, add = second.value, constant = alt.value;
      if (
        !(call instanceof CallExpr) || call.doesNotReturn ||
        call.callKind && call.callKind !== "call" ||
        !(add instanceof BinaryExpr) || add.op !== BinaryOperator.Add ||
        add.floating || add.address ||
        !(add.left instanceof VarRefExpr && add.right instanceof VarRefExpr &&
          add.left.name === name && add.right.name === name) ||
        !(constant instanceof ConstExpr) || constant.address ||
        constant.literalKind ||
        typeof constant.value === "string" ||
        typeof constant.value === "number" &&
          !Number.isSafeInteger(constant.value)
      ) continue;
      const bits = add.integer?.bits;
      if (
        bits !== 32 && bits !== 64 || constant.integer?.bits !== bits ||
        call.typeInfo &&
          (call.typeInfo.size !== bits ||
            !/^u?int(32|64)_t$/.test(call.typeInfo.name))
      ) continue;
      facts ??= localFacts(fn.body);
      const type = facts.declarations.get(name)?.typeInfo;
      if (
        !type || !/^u?int(32|64)_t$/.test(type.name) || type.size !== bits ||
        facts.addressTaken.has(name)
      ) continue;
      const word = TypeInfo.integer(bits, false);
      const twice = new BinaryExpr(
        add.addrRange,
        BinaryOperator.Shl,
        call,
        new ConstExpr(add.addrRange, 1),
        word,
      );
      twice.integer = add.integer;
      const literal = new ConstExpr(
        constant.addrRange,
        BigInt.asUintN(bits, BigInt(constant.value)),
        word,
      );
      literal.integer = constant.integer;
      const select = new ConditionalExpr(
        n.addrRange,
        n.condition,
        yes ? twice : literal,
        yes ? literal : twice,
        word,
      );
      list[i] = new AssignmentNode(n.addrRange, second.target, select);
    }
  });
}
