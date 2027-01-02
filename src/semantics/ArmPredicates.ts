import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CastExpr,
  cloneAst,
  ConstExpr,
  type ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  instructionHasStateBarrier,
  IRBasicBlock,
  IRConstant,
  type IRInstruction,
  IROpcode,
  IRRegister,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { conditionCodeToOperator } from "../arch/Instructions.ts";
import { saveIntegerFlag } from "./IntegerPredicates.ts";

// A W-register can be renamed to a full-width Swift argument later. Keep
// its signed view explicit where the bit width determines the predicate.
export function signedArmWord(value: ExprNode): CastExpr {
  const view = new CastExpr(value.addrRange, TypeInfo.integer(32, true), value);
  view.registerTruncation = true;
  return view;
}

// A V-bit test must observe the operands before an in-place write. Reading
// vf later can pick up an earlier comparison, especially after lowering ESIL.
export function captureArmOverflow(
  block: IRBasicBlock,
  index: number,
  stmts: AstNode[],
): VariableDeclNode | undefined {
  const producer = block.instructions[index],
    branch = block.instructions[index + 1];
  if (
    !branch || producer.endAddr !== branch.addr ||
    branch.opcode !== IROpcode.CJmp ||
    branch.sourceCondition || branch.sourceStatement ||
    branch.branchPredicate ||
    branch.unlifted?.length || producer.unlifted?.length ||
    producer.sourceStatement ||
    !/^bv[sc]$/.test(branch.mnemonic ?? "") ||
    !/^(?:adds|subs|negs)$/.test(producer.mnemonic ?? "")
  ) return;
  const [dst, ...args] = producer.operands;
  if (!(dst instanceof IRRegister) || !/^[wx]\d+$/.test(dst.name)) return;
  const neg = producer.mnemonic === "negs";
  if (
    args.length !== (neg ? 1 : 2) ||
    !args.every((a) =>
      a instanceof IRConstant ||
      a instanceof IRRegister && a.size === dst.size
    )
  ) return;
  const result = stmts.find((s) =>
    s instanceof AssignmentNode &&
    s.target instanceof VarRefExpr && s.target.name === dst.name &&
    s.value instanceof BinaryExpr
  );
  if (
    !(result instanceof AssignmentNode) ||
    !(result.value instanceof BinaryExpr) ||
    result.value.op !==
      (producer.mnemonic === "adds"
        ? BinaryOperator.Add
        : BinaryOperator.Sub) ||
    ![result.value.left, result.value.right].every((v) =>
      v instanceof VarRefExpr || v instanceof ConstExpr
    )
  ) return;
  if (dst.size === 32) {
    result.value.left = signedArmWord(result.value.left);
    result.value.right = signedArmWord(result.value.right);
  }
  const r = result.addrRange;
  const bool = TypeInfo.boolean();
  const saved = saveIntegerFlag(
    producer,
    stmts,
    result.value,
    "__overflow",
    dst.size,
  );
  branch.sourceCondition = new BinaryExpr(
    [branch.addr, branch.endAddr],
    branch.mnemonic === "bvs" ? BinaryOperator.Ne : BinaryOperator.Eq,
    new VarRefExpr(r, saved.name, bool),
    new ConstExpr(r, 0),
  );
  return saved;
}

// SUBS can destroy an input before a branch or select reads NZCV. Capture
// the comparison at the write, keeping the difference for any other users.
// For ADDS with a positive immediate the signed threshold is its negation.
export function captureArmOrdering(
  block: IRBasicBlock,
  index: number,
  stmt: AstNode,
  needsCapture: (use: IRInstruction) => boolean,
): VariableDeclNode | undefined {
  const producer = block.instructions[index];
  if (
    !producer.setsFlags || producer.sourceStatement ||
    producer.unlifted?.length || instructionHasStateBarrier(producer) ||
    !(stmt instanceof AssignmentNode) || !(stmt.value instanceof BinaryExpr)
  ) return;
  const { left, right, op } = stmt.value;
  const add = producer.mnemonic === "adds" && op === BinaryOperator.Add;
  if (!add && !(producer.mnemonic === "subs" && op === BinaryOperator.Sub)) {
    return;
  }
  const [dst, a, b] = producer.operands;
  if (
    !(a instanceof IRRegister) || !/^[wx]\d+$/.test(a.name) ||
    a.size !== (a.name[0] === "w" ? 32 : 64) ||
    !(dst instanceof IRRegister) || dst.size !== a.size ||
    !(dst.name === a.name || b instanceof IRRegister && dst.name === b.name) ||
    producer.operands.length !== 3 ||
    !(left instanceof VarRefExpr) ||
    !(b instanceof IRRegister && /^[wx]\d+$/.test(b.name) &&
        b.size === a.size &&
        right instanceof VarRefExpr ||
      b instanceof IRConstant && right instanceof ConstExpr &&
        typeof right.value !== "string")
  ) return;
  // A spill of an unrelated value can separate the producer and branch.
  let use = block.instructions[index + 1];
  if (
    use?.mnemonic === "str" && !use.setsFlags && !use.unlifted?.length &&
    !instructionHasStateBarrier(use)
  ) use = block.instructions[index + 2];
  if (
    !use || use.sourceCondition || use.sourceStatement || use.branchPredicate ||
    use.unlifted?.length ||
    instructionHasStateBarrier(use)
  ) return;
  const code = use.opcode === IROpcode.CJmp
    ? /^b\.?([a-z]{2})$/.exec(use.mnemonic ?? "")?.[1]
    : use.opcode === IROpcode.Cmov && /^(?:cset|csel)$/.test(use.mnemonic ?? "")
    ? use.condCode
    : undefined;
  if (!code || !/^(?:ge|gt|le|lt|lo|ls|hi|hs|cs|cc)$/.test(code)) return;
  const relation = conditionCodeToOperator(code);
  if (!relation || !needsCapture(use)) return;
  const signed = /^(?:ge|gt|le|lt)$/.test(code);
  const range = stmt.addrRange;
  const type = TypeInfo.integer(a.size, signed);
  const lhs = new CastExpr(range, type, cloneAst(left));
  let rhs;
  if (right instanceof ConstExpr) {
    const n = Number(right.value);
    if (!Number.isSafeInteger(n) || n < 0 || n >= 2 ** 31 || (add && !signed)) {
      return;
    }
    rhs = new ConstExpr(range, add ? -n : n, type);
  } else {
    if (add) return;
    rhs = new CastExpr(range, type, cloneAst(right));
  }
  const test = new BinaryExpr(range, relation, lhs, rhs);
  const name = "predicate_" + producer.addr.toString(16);
  const bool = TypeInfo.boolean();
  use.sourceCondition = new BinaryExpr(
    range,
    BinaryOperator.Ne,
    new VarRefExpr(range, name, bool),
    new ConstExpr(range, 0),
  );
  const saved = new VariableDeclNode(range, name, bool, test);
  producer.sourceStatement = new BlockNode(range, [saved, stmt]);
  return saved;
}
