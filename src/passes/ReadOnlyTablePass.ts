import { parseCTypeShape } from "../types/CTypeParser.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CastExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { forEachStatementList } from "../ast/AstTraversal.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";

const uncast = (e: ExprNode): ExprNode =>
  e instanceof CastExpr ? uncast(e.expr) : e;
const unsignedType = (type: any) =>
  type?.signed === false ||
  parseCTypeShape(type?.name ?? "")?.scalar?.unsigned === true;
const same = (a: ExprNode, b: ExprNode) =>
  uncast(a) instanceof VarRefExpr && uncast(b) instanceof VarRefExpr &&
  (uncast(a) as VarRefExpr).name === (uncast(b) as VarRefExpr).name;
/** A compiler can replace a switch returning constants with a bounded immutable lookup. */
export function recoverReadOnlyTables(
  fn: FunctionNode,
  r2: Radare2Interface,
): void {
  const order = r2.getByteOrder?.();
  if (!order || !r2.readReadOnlyBytes) return;
  forEachStatementList(fn.body.statements, (list) => {
    for (let i = 0; i < list.length; i++) {
      const guard = list[i];
      if (
        !(guard instanceof IfNode) || guard.elseBlock ||
        !(guard.condition instanceof BinaryExpr) || guard.condition.op !== "<="
      ) continue;
      const index = guard.condition.left, upper = uncast(guard.condition.right);
      if (
        !(upper instanceof ConstExpr) || typeof upper.value !== "number" ||
        !Number.isInteger(upper.value) || upper.value < 1 || upper.value > 255
      ) continue;
      // Unsigned bounds prove both ends: negative signed indices take the default.
      const comparison = guard.condition.integer;
      if (comparison) {
        // An x86 JA/JBE specifies the ordering independently of the source type.
        // A comparison of the low word alone cannot bound the full table index.
        if (comparison.signed || comparison.bits !== index.typeInfo?.size) {
          continue;
        }
      } else if (
        !unsignedType(index.typeInfo) &&
        !(index instanceof CastExpr && /^uint\d+_t$/.test(index.toType.name))
      ) continue;
      if (
        index instanceof CastExpr &&
        (index.toType as any).size !== index.expr.typeInfo?.size
      ) continue;
      const [base, result] = guard.thenBlock.statements;
      if (
        guard.thenBlock.statements.length !== 2 ||
        !(base instanceof AssignmentNode) ||
        !(base.target instanceof VarRefExpr) ||
        !(base.value instanceof ExprNode) ||
        !(result instanceof ReturnNode) || !(result.expr instanceof MemExpr)
      ) continue;
      const baseAddress =
        base.value instanceof ConstExpr && typeof base.value.value === "number"
          ? base.value.value
          : base.value.address?.absolute;
      if (baseAddress === undefined) continue;
      const address = result.expr.expr;
      if (
        !(address instanceof BinaryExpr) || address.op !== "+" ||
        !(address.left instanceof VarRefExpr) ||
        address.left.name !== base.target.name ||
        !(address.right instanceof BinaryExpr) || address.right.op !== "*" ||
        !(address.right.left instanceof VarRefExpr) ||
        !same(index, address.right.left) ||
        !(address.right.right instanceof ConstExpr)
      ) continue;
      const stride = address.right.right.value,
        bits = result.expr.typeInfo?.size;
      if (
        typeof stride !== "number" || ![1, 2, 4, 8].includes(stride) ||
        bits !== stride * 8
      ) continue;
      const count = upper.value + 1,
        bytes = r2.readReadOnlyBytes?.(baseAddress, count * stride);
      if (bytes?.length !== count * stride) continue;
      const cases: SwitchCase[] = [];
      for (let j = 0; j < count; j++) {
        let value = 0n;
        const word = bytes.slice(j * stride, (j + 1) * stride);
        for (const b of order === "little" ? word.reverse() : word) {
          value = value * 256n + BigInt(b);
        }
        if (!unsignedType(result.expr.typeInfo)) {
          value = BigInt.asIntN(bits, value);
        }
        const literal = value >= BigInt(Number.MIN_SAFE_INTEGER) &&
            value <= BigInt(Number.MAX_SAFE_INTEGER)
          ? Number(value)
          : value;
        cases.push(
          new SwitchCase(
            result.addrRange,
            j,
            new BlockNode(result.addrRange, [
              new ReturnNode(
                result.addrRange,
                new ConstExpr(
                  result.addrRange,
                  literal as any,
                  result.expr.typeInfo,
                ),
              ),
            ]),
          ),
        );
      }
      cases.push(
        new SwitchCase(
          guard.addrRange,
          "default",
          new BlockNode(guard.addrRange, [new BreakNode(guard.addrRange)]),
        ),
      );
      list[i] = new SwitchNode(guard.addrRange, uncast(index), cases);
    }
  });
}
