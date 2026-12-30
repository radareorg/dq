import { literal, low } from "../passes/IntegerViews.ts";
import {
  countAst,
  localFacts,
  rewriteExpressions,
  someAst,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  type FunctionNode,
  LoopNode,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRVariableFact, TypeInfo } from "../ir/IR.ts";

// An argument stored immediately in a byte or halfword and subsequently
// read only with zero extension never supplies any high bits. Require the
// physical stack width as well as a unique incoming copy.
export function recoverParameterSpills(
  fn: FunctionNode,
  slots: readonly IRVariableFact[],
  pointerBits: number,
) {
  if (!slots.length) return;
  const facts = localFacts(fn.body);
  for (const decl of fn.body.statements) {
    if (
      !(decl instanceof VariableDeclNode) || !decl.weakType ||
      !(decl.initializer instanceof VarRefExpr) ||
      !/^u?int(8|16|32|64)_t$/.test(decl.typeInfo.name) ||
      facts.assigned.has(decl.name)
    ) continue;
    const bits = decl.typeInfo.size;
    const source = decl.initializer;
    const param = fn.signature.parameters.find((p) => p.name === source.name);
    if (
      !param?.weakType || !/^u?int(32|64)_t$/.test(param.type.name) ||
      facts.declarations.has(param.name)
    ) continue;
    const slot = slots.filter((s) => s.name === decl.name);
    if (
      slot.length !== 1 || slot[0].kind !== "local" ||
      slot[0].confidence !== "high" ||
      slot[0].storage.kind !== "stack" || slot[0].storage.width !== bits
    ) continue;
    if (bits === pointerBits && param.type.size === bits) {
      const array = indexedByteBuffer(fn, decl, source, bits);
      if (array) param.type = decl.typeInfo = source.typeInfo = array;
      continue;
    }
    if (![8, 16].includes(bits)) continue;
    const reads: VarRefExpr[] = [];
    let invalid = false;
    walkAst(fn.body, (n, parent) => {
      if (n instanceof VariableDeclNode && n !== decl && n.name === decl.name) {
        invalid = true;
      }
      if (!(n instanceof VarRefExpr)) return;
      if (n.name === param.name && parent !== decl) invalid = true;
      if (n.name !== decl.name) return;
      if (
        !(parent instanceof BinaryExpr) || parent.op !== "&" || parent.floating
      ) {
        invalid = true;
        return;
      }
      const mask = parent.left === n ? parent.right : parent.left;
      if (!(mask instanceof ConstExpr) || mask.value !== 2 ** bits - 1) {
        invalid = true;
      }
      reads.push(n);
    });
    if (invalid || !reads.length) continue;
    const type = TypeInfo.integer(bits, false);
    param.type = decl.typeInfo = source.typeInfo = type;
    for (const read of reads) read.typeInfo = type;
  }
}

// An address sum is commutative. Identify the index by its loop test
// and unit stride, never by the order of its operands.
function indexedByteBuffer(
  fn: FunctionNode,
  decl: VariableDeclNode,
  source: VarRefExpr,
  bits: number,
) {
  const refs = (n: AstNode) => n instanceof VarRefExpr && n.name === decl.name;
  if (
    countAst(fn.body, refs) !== 1 ||
    countAst(
        fn.body,
        (n) => n instanceof VarRefExpr && n.name === source.name,
      ) !== 1 ||
    countAst(
        fn.body,
        (n) => n instanceof VariableDeclNode && n.name === decl.name,
      ) !== 1
  ) return;
  let access: ArrayAccessExpr | undefined, memory: MemExpr | undefined;
  walkAst(fn.body, (n) => {
    if (
      !(n instanceof LoopNode) || !(n.condition instanceof BinaryExpr) ||
      !["<", "<="].includes(n.condition.op) || n.condition.floating
    ) return;
    const index = low(n.condition.left, bits);
    if (!(index instanceof VarRefExpr) || index.name === decl.name) return;
    const counter = (e: ExprNode) => {
      const x = low(e, bits);
      return x instanceof VarRefExpr && x.name === index.name;
    };
    if (
      !someAst(n.body, (update) => {
        if (
          !(update instanceof AssignmentNode) || update.indirectStore ||
          !(update.target instanceof VarRefExpr) ||
          update.target.name !== index.name ||
          !(update.value instanceof ExprNode)
        ) return false;
        const step = low(update.value, bits);
        return step instanceof BinaryExpr && step.op === "+" &&
          !step.floating &&
          counter(step.left) && literal(step.right) === 1n;
      })
    ) return;
    walkAst(n.body, (m) => {
      if (
        !(m instanceof MemExpr) || m.typeInfo?.name !== "uint8_t" ||
        m.hardwareRegister || m.symbol
      ) return;
      const addr = low(m.expr, bits);
      if (
        !(addr instanceof BinaryExpr) || addr.op !== "+" || addr.floating ||
        (addr.integer && addr.integer.bits < bits)
      ) return;
      const base = counter(addr.left)
        ? low(addr.right, bits)
        : counter(addr.right)
        ? low(addr.left, bits)
        : undefined;
      if (!(base instanceof VarRefExpr) || base.name !== decl.name) return;
      const subscript = counter(addr.left) ? addr.left : addr.right;
      const idx = low(subscript, bits);
      memory = m;
      access = new ArrayAccessExpr(
        m.addrRange,
        base,
        new CastExpr(idx.addrRange, TypeInfo.integer(bits, false), idx),
        m.typeInfo,
      );
    });
  });
  if (!access || !memory) return;
  const type = TypeInfo.pointer(TypeInfo.integer(8, false), bits, "uint8_t *");
  access.array.typeInfo = type;
  const replacement = access;
  rewriteExpressions(fn.body, (n) => n === memory ? replacement : n);
  return type;
}
