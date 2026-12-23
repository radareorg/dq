// Final simplification of scalar C leaves. At this point register aliases
// have one name and the widths of spilled values are known.
import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  cloneAst,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  LoopNode,
  ReturnNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  rewriteExpressions,
  someAst,
  variableReadNames,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
import type { ScalarSlot } from "./ScalarSROA.ts";
import { isAutoNamedSlot } from "../structurer/AstFixup.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import { TypeInfo } from "../ir/IR.ts";
import { isBooleanShaped } from "../ast/Condition.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import { typeShape } from "../types/CTypeParser.ts";
import { recoverBitCount } from "./BitCount.ts";
import { recoverPermutation } from "./BitPermutation.ts";
import { recoverConstantDivision } from "./ReverseStrengthReduction.ts";
import { deduplicateIntegerExpressions } from "./ExpressionDeduplication.ts";

function scalar(type?: TypeInfo) {
  if (type && /\bvolatile\b/.test(type.name)) return;
  const shape = typeShape(type);
  if (
    !shape || shape.pointerDepth || shape.arraySuffix ||
    !["boolean", "integer"].includes(shape.scalar?.category ?? "")
  ) return;
  return shape.scalar;
}

function literal(expr: ExprNode): bigint | undefined {
  return expr instanceof ConstExpr && typeof expr.value !== "string"
    ? exactInteger(expr.value)
    : undefined;
}

// Only skip conversions and masks that retain every bit being observed.
function low(expr: ExprNode, bits: number): ExprNode {
  while (true) {
    if (expr instanceof CastExpr) {
      const type = scalar(expr.toType);
      if (!type || type.category === "boolean" || type.bits < bits) break;
      expr = expr.expr;
      continue;
    }
    if (
      !(expr instanceof BinaryExpr) || !expr.integer || expr.integer.bits < bits
    ) break;
    if (expr.op === "signext") {
      const width = literal(expr.right);
      if (width === undefined || width < bits || width > expr.integer.bits) {
        break;
      }
      expr = expr.left;
    } else if (expr.op === "&") {
      if (allOnes(expr.left, bits)) expr = expr.right;
      else if (allOnes(expr.right, bits)) expr = expr.left;
      else break;
    } else break;
  }
  return expr;
}

function allOnes(expr: ExprNode, bits: number): boolean {
  const mask = literal(expr);
  return mask !== undefined && BigInt.asIntN(bits, mask) === -1n;
}

function sameInput(a: ExprNode, b: ExprNode, bits: number): boolean {
  a = low(a, bits);
  b = low(b, bits);
  if (
    a instanceof CastExpr && b instanceof CastExpr &&
    a.toType.name === b.toType.name
  ) {
    const type = scalar(a.toType);
    return !!type && type.category !== "boolean" &&
      sameInput(a.expr, b.expr, type.bits);
  }
  if (a instanceof VarRefExpr && b instanceof VarRefExpr) {
    return a.name === b.name && (a.integer?.bits ?? bits) >= bits &&
      (b.integer?.bits ?? bits) >= bits;
  }
  const x = literal(a), y = literal(b);
  return x !== undefined && y !== undefined &&
    BigInt.asUintN(bits, x) === BigInt.asUintN(bits, y);
}

// x and x +/- odd have opposite parity, as do x and its complement.
// This proof uses only bit zero, so it also holds after register wrap.
function evenProduct(expr: ExprNode): boolean {
  const product = low(expr, 1);
  if (!(product instanceof BinaryExpr) || product.op !== "*") return false;
  const opposite = (a: ExprNode, b: ExprNode) => {
    b = low(b, 1);
    if (b instanceof UnaryExpr && b.op === "~") {
      return sameInput(a, b.operand, 1);
    }
    if (!(b instanceof BinaryExpr) || !["+", "-", "^"].includes(b.op)) {
      return false;
    }
    const odd = (v: ExprNode) => ((literal(low(v, 1)) ?? 0n) & 1n) !== 0n;
    return sameInput(a, b.left, 1) && odd(b.right) ||
      sameInput(a, b.right, 1) && odd(b.left);
  };
  return opposite(product.left, product.right) ||
    opposite(product.right, product.left);
}

// Two complementary masks partition a word: (x & y) | (x & ~y) == x.
function partition(expr: BinaryExpr, bits: number): ExprNode | undefined {
  if (expr.op !== "|") return;
  const a = low(expr.left, bits), b = low(expr.right, bits);
  if (
    !(a instanceof BinaryExpr && a.op === "&" && a.integer &&
      a.integer.bits >= bits &&
      b instanceof BinaryExpr && b.op === "&" && b.integer &&
      b.integer.bits >= bits)
  ) return;
  const complement = (x: ExprNode, y: ExprNode) => {
    const negated = low(y, bits);
    if (!negated.integer || negated.integer.bits < bits) return false;
    if (negated instanceof UnaryExpr && negated.op === "~") {
      return sameInput(x, negated.operand, bits);
    }
    return negated instanceof BinaryExpr && negated.op === "^" &&
      (allOnes(negated.right, bits) && sameInput(x, negated.left, bits) ||
        allOnes(negated.left, bits) && sameInput(x, negated.right, bits));
  };
  for (const [x, y] of [[a.left, a.right], [a.right, a.left]]) {
    for (const [u, v] of [[b.left, b.right], [b.right, b.left]]) {
      if (sameInput(x, u, bits) && (complement(y, v) || complement(v, y))) {
        return x;
      }
    }
  }
}

function simplify(expr: ExprNode): ExprNode {
  if (expr instanceof ConditionalExpr) {
    const test = literal(expr.condition);
    if (test !== undefined) return test ? expr.whenTrue : expr.whenFalse;
  }
  if (expr instanceof UnaryExpr && expr.op === "!") {
    const n = literal(expr.operand);
    if (n !== undefined) return new ConstExpr(expr.addrRange, Number(!n));
  }
  if (expr instanceof CastExpr) {
    const type = scalar(expr.toType);
    if (!type || type.category === "boolean") return expr;
    const bits = type.bits;
    const inner = low(expr.expr, bits);
    // Two integral conversions to the same or a narrower width retain
    // exactly the low bits selected by the outer conversion.
    expr.expr = inner;
    if (
      inner instanceof BinaryExpr && inner.integer && inner.integer.bits >= bits
    ) {
      // Cancel inverse operations modulo the *outer* write width. Keep
      // that write, including its signedness, on the surviving input.
      const first = low(inner.left, bits);
      if (
        first instanceof BinaryExpr && first.integer &&
        first.integer.bits >= bits &&
        (first.op === "^" && inner.op === "^" ||
          first.op === "+" && inner.op === "-" ||
          first.op === "-" && inner.op === "+") &&
        sameInput(first.right, inner.right, bits)
      ) {
        expr.expr = low(first.left, bits);
      } else {
        expr.expr = partition(inner, bits) ?? inner;
      }
    }
    const value = literal(expr.expr);
    if (value !== undefined) {
      const n = type.unsigned
        ? BigInt.asUintN(bits, value)
        : BigInt.asIntN(bits, value);
      if (Number.isSafeInteger(Number(n))) {
        return new ConstExpr(expr.addrRange, Number(n), expr.toType);
      }
    }
    return expr;
  }
  if (!(expr instanceof BinaryExpr)) return expr;
  const { left, right, op } = expr;
  const a = literal(left), b = literal(right);
  if (op === "!=" && b === 0n && isBooleanShaped(left)) return left;
  const zero = () => new ConstExpr(expr.addrRange, 0, expr.typeInfo);
  if (
    op === "&" && (a === 0n || b === 0n ||
      a === 1n && evenProduct(right) || b === 1n && evenProduct(left))
  ) return zero();
  if (op === "^" && sameInput(left, right, expr.integer?.bits ?? 64)) {
    return zero();
  }
  if (expr.integer && [8, 16, 32, 64].includes(expr.integer.bits)) {
    const type = TypeInfo.integer(expr.integer.bits, expr.integer.signed);
    if (["^", "|", "+", "-"].includes(op) && b === 0n) {
      return stored(left, type);
    }
    if (["^", "|", "+"].includes(op) && a === 0n) return stored(right, type);
  }
  if ((op === "==" || op === "!=") && b === 0n && a === 0n) {
    return new ConstExpr(expr.addrRange, Number(op === "=="));
  }
  return expr;
}

function stored(value: ExprNode, type: TypeInfo): ExprNode {
  const shape = scalar(type)!;
  if (shape.category === "boolean") {
    if (
      literal(value) === 0n || literal(value) === 1n || isBooleanShaped(value)
    ) return value;
    return new CastExpr(value.addrRange, type, value);
  }
  if (value instanceof CastExpr && value.toType.name === type.name) {
    return value;
  }
  const cast = new CastExpr(value.addrRange, type, value);
  cast.integer = integerSemantics(shape.bits, !shape.unsigned);
  return simplify(cast);
}

// On signed overflow the wrapped result has the opposite sign from
// the exact result. Its arithmetic sign mask XOR (or plus) the sign bit
// selects MIN or MAX. Require the very same operation on all three paths.
function saturatingReturn(fn: FunctionNode): boolean {
  const list = fn.body.statements, ret = list.at(-1);
  const type = scalar(fn.signature.returnType);
  if (
    !type || type.unsigned || ![8, 16, 32, 64].includes(type.bits) ||
    list.length > 2 || !(ret instanceof ReturnNode) ||
    !(ret.expr instanceof ConditionalExpr)
  ) return false;
  const bits = type.bits;
  const { condition, whenTrue, whenFalse } = ret.expr;
  if (
    !(condition instanceof BinaryExpr) ||
    condition.op !== "==" && condition.op !== "!=" ||
    literal(condition.right) !== 0n
  ) return false;
  let test: AstNode | undefined = condition.left;
  if (list.length === 2) {
    const saved = list[0];
    if (
      !(saved instanceof VariableDeclNode) || !(test instanceof VarRefExpr) ||
      test.name !== saved.name || saved.typeInfo.name !== "bool"
    ) return false;
    test = saved.initializer;
  }
  if (
    !(test instanceof CallExpr) || test.callKind !== "pure-intrinsic" ||
    test.func !== "__overflow" || test.args.length !== 1
  ) return false;
  const [op] = test.args;
  if (
    !(op instanceof BinaryExpr) || op.floating ||
    op.op !== "+" && op.op !== "-" ||
    (op.integer
      ? op.integer.bits !== bits
      : op.left.integer?.bits !== bits || op.right.integer?.bits !== bits) ||
    ![op.left, op.right].every((e) =>
      e instanceof VarRefExpr &&
      fn.signature.parameters.some((p) =>
        p.name === e.name && (scalar(p.type)?.bits ?? 0) >= bits
      )
    )
  ) return false;
  const same = (e: ExprNode) => {
    const value = low(e, bits);
    return value instanceof BinaryExpr && value.op === op.op &&
      !value.floating &&
      (value.integer?.bits ?? 0) >= bits &&
      sameInput(value.left, op.left, bits) &&
      sameInput(value.right, op.right, bits);
  };
  const overflow = condition.op === "!=";
  const limit = low(overflow ? whenTrue : whenFalse, bits);
  if (
    !same(overflow ? whenFalse : whenTrue) || !(limit instanceof BinaryExpr) ||
    limit.floating || (limit.integer?.bits ?? 0) < bits ||
    limit.op !== "^" && limit.op !== "+" ||
    literal(limit.right) !== (1n << BigInt(bits - 1))
  ) return false;
  const mask = low(limit.left, bits);
  if (
    !(mask instanceof BinaryExpr) || mask.op !== "asr" || mask.floating ||
    literal(mask.right) !== BigInt(bits - 1) || !same(mask.left)
  ) return false;
  const width = mask.integer?.operandBits ?? mask.integer?.bits;
  if (
    width !== bits &&
    !(width && width > bits && mask.left instanceof BinaryExpr &&
      mask.left.op === "signext" && literal(mask.left.right) === BigInt(bits))
  ) return false;
  const call = new CallExpr(
    ret.expr.addrRange,
    op.op === "+" ? "__sat_add" : "__sat_sub",
    [op.left, op.right],
    fn.signature.returnType,
  );
  call.integer = integerSemantics(bits, true);
  call.callKind = "pure-intrinsic";
  ret.expr = call;
  fn.body.statements = [ret];
  return true;
}

export function simplifyIntegerLocals(
  fn: FunctionNode,
  isRegister: (name: string) => boolean,
  slots: readonly ScalarSlot[] = [],
): void {
  if (fn.hasCustomFrame || !scalar(fn.signature.returnType)) return;
  // No memory (including address-taking), unknown symbols, calls,
  // floating-point or unstructured entries. Only plain integers
  // with local storage can be substituted or discarded here.
  const types = new Map<string, TypeInfo>();
  for (const p of fn.signature.parameters) {
    if (!scalar(p.type)) return;
    types.set(p.name, p.type);
  }
  if (saturatingReturn(fn)) return;
  let loops = false;
  const modified = new Set<string>();
  if (
    someAst(fn.body, (node) => {
      if (node instanceof LoopNode) {
        loops = true;
        return !slots.length || !!node.iterationVariable;
      }
      if (node instanceof VariableDeclNode) {
        if (!scalar(node.typeInfo) || types.has(node.name)) return true;
        types.set(node.name, node.typeInfo);
        return false;
      }
      if (node instanceof AssignmentNode) {
        if (node.indirectStore || !(node.target instanceof VarRefExpr)) {
          return true;
        }
        modified.add(node.target.name);
        return false;
      }
      if (
        node instanceof ExprNode &&
        (node.address || node.typeInfo && !scalar(node.typeInfo))
      ) return true;
      if (node instanceof VarRefExpr) return !types.has(node.name);
      if (node instanceof ConstExpr) {
        return literal(node) === undefined ||
          !!node.integerFormat || !!node.asciiComment ||
          node.doubleValue !== undefined ||
          !!node.literalKind;
      }
      if (node instanceof BinaryExpr) {
        return !!node.floating ||
          (!node.integer && ["/", "%", "~/", "~%"].includes(node.op));
      }
      if (node instanceof UnaryExpr) {
        return !["!", "~", "-", "bitreverse", "popcnt"].includes(node.op);
      }
      return !(node instanceof CastExpr || node instanceof ConditionalExpr ||
        node instanceof IfNode || node instanceof BlockNode ||
        node instanceof ReturnNode);
    })
  ) return;

  // A byte or halfword load can read just part of a word spill. Keep
  // that view both when propagating an initializer and folding a return.
  const read = (ref: VarRefExpr, value: ExprNode, returning = false) => {
    const view = ref.integer, type = scalar(types.get(ref.name))!;
    if (
      view && type.category !== "boolean" && view.bits <= type.bits &&
      [8, 16, 32, 64].includes(view.bits)
    ) {
      // A load into a zero-extending register doesn't make a signed
      // return unsigned. At equal widths use the declared result type.
      const result = returning && scalar(fn.signature.returnType);
      if (
        result && result.category === "integer" && result.bits === view.bits
      ) {
        return stored(value, fn.signature.returnType);
      }
      return stored(value, TypeInfo.integer(view.bits, view.signed));
    }
    return value;
  };
  if (slots.length) promoteCopies(fn, slots, modified, read);
  // Only the entry copies above are proven invariant across back edges.
  if (loops) return;

  // A disappearing branch or masked term may leave a formerly shared
  // spill with one reader. Recount once to expose adjacent cancellations.
  if (propagate(fn, types, modified, isRegister, read)) {
    propagate(fn, types, modified, isRegister, read);
  }
  rewriteExpressions(fn.body, recoverConstantDivision);
  rewriteExpressions(fn.body, recoverPermutation);
  rewriteExpressions(fn.body, recoverBitCount);
  deduplicateIntegerExpressions(fn.body, types, modified);
}

type Read = (ref: VarRefExpr, value: ExprNode, returning?: boolean) => ExprNode;

// In the typed tree a spill can disappear if its entry value reaches
// every load and both ends of the copy have stable names. For a mutable
// slot, fuse only a first straight-line update into the declaration.
function promoteCopies(
  fn: FunctionNode,
  slots: readonly ScalarSlot[],
  modified: ReadonlySet<string>,
  read: Read,
) {
  const candidates = new Map(
    slots.filter((s) => s.copy && isAutoNamedSlot(s.name)).map(
      (s) => [s.name, s],
    ),
  );
  if (!candidates.size) return;
  const params = new Set(fn.signature.parameters.map((p) => p.name));
  const values = new Map<string, ExprNode>();
  const pending = new Map<
    string,
    { decl: VariableDeclNode; value: ExprNode }
  >();
  const remove = new Set<AstNode>();
  const list = fn.body.statements;
  for (let i = 0; i < list.length; i++) {
    let stmt = list[i];
    if (
      stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr &&
      stmt.value instanceof ExprNode
    ) {
      const name = stmt.target.name;
      const initial = pending.get(name);
      if (initial) {
        const { decl, value } = initial;
        // Keep the computation at its original point. Later reads,
        // including the loop back edge, still see the updated local.
        values.set(name, value);
        remove.add(decl);
        stmt = list[i] = new VariableDeclNode(
          stmt.addrRange,
          name,
          decl.typeInfo,
          cloneAst(stmt.value),
        );
      }
    }
    if (values.size) {
      rewriteExpressions(stmt, (expr, parent, key) => {
        if (
          !(expr instanceof VarRefExpr) ||
          parent instanceof AssignmentNode && key === "target"
        ) return expr;
        const value = values.get(expr.name);
        return value
          ? read(expr, cloneAst(value), parent instanceof ReturnNode)
          : expr;
      });
    }
    if (pending.size) {
      if (stmt instanceof VariableDeclNode || stmt instanceof AssignmentNode) {
        if (
          stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr
        ) pending.delete(stmt.target.name);
        for (const ref of variableReads(stmt)) pending.delete(ref.name);
      } else pending.clear();
    }
    if (!(stmt instanceof VariableDeclNode)) continue;
    if (values.delete(stmt.name)) {
      pending.delete(stmt.name);
      continue;
    }
    const slot = candidates.get(stmt.name);
    const value = stmt.initializer;
    if (
      !slot || scalar(stmt.typeInfo)?.bits !== slot.width ||
      !(value instanceof ConstExpr ||
        value instanceof VarRefExpr && params.has(value.name) &&
          !modified.has(value.name))
    ) continue;
    if (slot.copy === "invariant" && !modified.has(stmt.name)) {
      values.set(stmt.name, stored(value, stmt.typeInfo));
      remove.add(stmt);
    } else if (slot.copy === "initial" && modified.has(stmt.name)) {
      pending.set(stmt.name, {
        decl: stmt,
        value: stored(value, stmt.typeInfo),
      });
    }
  }
  fn.body.statements = list.filter((s) => !remove.has(s));
}

function propagate(
  fn: FunctionNode,
  types: ReadonlyMap<string, TypeInfo>,
  modified: ReadonlySet<string>,
  isRegister: (name: string) => boolean,
  read: Read,
): boolean {
  let changed = false;
  const uses = new Map<string, number>();
  for (const ref of variableReads(fn.body)) {
    uses.set(ref.name, (uses.get(ref.name) ?? 0) + 1);
  }
  const values = new Map<string, ExprNode>();
  const fold = (node: AstNode) =>
    rewriteExpressions(node, (expr, parent, key) => {
      if (
        expr instanceof VarRefExpr &&
        !(parent instanceof AssignmentNode && key === "target")
      ) {
        const known = values.get(expr.name);
        if (known) {
          return read(expr, cloneAst(known), parent instanceof ReturnNode);
        }
      }
      return simplify(expr);
    });
  const process = (list: AstNode[]) => {
    for (let i = 0; i < list.length; i++) {
      const stmt = list[i];
      if (stmt instanceof IfNode) {
        stmt.condition = fold(stmt.condition);
        if (stmt.condition instanceof ConstExpr) {
          const chosen = stmt.condition.value ? stmt.thenBlock : stmt.elseBlock;
          changed = true;
          list.splice(i--, 1, ...chosen?.statements ?? []);
          continue;
        }
        process(stmt.thenBlock.statements);
        if (stmt.elseBlock) process(stmt.elseBlock.statements);
        continue;
      }
      fold(stmt);
      if (
        stmt instanceof VariableDeclNode &&
        stmt.initializer instanceof ExprNode &&
        !modified.has(stmt.name) &&
        (isRegister(stmt.name) ||
          /^(?:var_[\da-f]+h|predicate_[\da-f]+)$/.test(stmt.name))
      ) {
        const value = stmt.initializer;
        // Set a bound on expression growth. Never replay a read across
        // changes to its inputs or duplicate a nontrivial computation.
        if (
          someAst(
            value,
            (n) => n instanceof VarRefExpr && modified.has(n.name),
          ) ||
          countAst(value, () => true) > 24
        ) continue;
        if (
          (uses.get(stmt.name) ?? 0) <= 1 || value instanceof VarRefExpr ||
          value instanceof ConstExpr
        ) {
          values.set(stmt.name, stored(value, stmt.typeInfo));
        }
      }
      const prev = list[i - 1];
      if (
        stmt instanceof ReturnNode && stmt.expr instanceof VarRefExpr &&
        prev instanceof AssignmentNode && prev.target instanceof VarRefExpr &&
        prev.value instanceof ExprNode && prev.target.name === stmt.expr.name
      ) {
        stmt.expr = read(
          stmt.expr,
          stored(prev.value, types.get(stmt.expr.name)!),
          true,
        );
        changed = true;
        list.splice(--i, 1);
      }
    }
  };
  process(fn.body.statements);
  const live = variableReadNames(fn.body);
  walkAst(fn.body, (node) => {
    if (node instanceof AssignmentNode && node.target instanceof VarRefExpr) {
      live.add(node.target.name);
    }
  });
  walkAst(fn.body, (node) => {
    if (node instanceof BlockNode) {
      const before = node.statements.length;
      node.statements = node.statements.filter((s) =>
        !(s instanceof VariableDeclNode) || live.has(s.name)
      );
      if (before !== node.statements.length) changed = true;
    }
  });
  return changed;
}
