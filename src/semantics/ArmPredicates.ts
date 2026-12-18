import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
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
import { integerSemantics } from "../ir/IntegerSemantics.ts";

// CMN sets the flags for a sum. For a small positive immediate, signed
// ordering and equality are the same as comparing against its negation.
export function cmnThreshold(
  inst: IRInstruction,
  code: string,
): IRConstant | undefined {
  const [lhs, rhs] = inst.operands;
  if (
    inst.mnemonic !== "cmn" || !inst.setsFlags || inst.operands.length !== 2 ||
    !(lhs instanceof IRRegister) || !(rhs instanceof IRConstant) ||
    !/^(?:eq|ne|lt|ge|gt|le)$/.test(code)
  ) return;
  const n = Number(rhs.value);
  if (!Number.isSafeInteger(n) || n < 0 || n >= 2 ** (lhs.size - 1)) return;
  return new IRConstant(-n, lhs.size);
}

// This models the CPU's V bit. A binary may also call a real function
// named __overflow, so identify the synthetic operation at its producer.
export function overflowExpression(
  range: [number, number],
  arithmetic: ExprNode,
): CallExpr {
  const expr = new CallExpr(
    range,
    "__overflow",
    [arithmetic],
    TypeInfo.boolean(),
  );
  expr.callKind = "pure-intrinsic";
  return expr;
}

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
  const name = "overflow_" + producer.addr.toString(16);
  const saved = new VariableDeclNode(
    r,
    name,
    bool,
    overflowExpression(r, cloneAst(result.value)),
  );
  saved.immutable = true;
  result.value.wrapsInteger = true;
  branch.sourceCondition = new BinaryExpr(
    [branch.addr, branch.endAddr],
    branch.mnemonic === "bvs" ? BinaryOperator.Ne : BinaryOperator.Eq,
    new VarRefExpr(r, name, bool),
    new ConstExpr(r, 0),
  );
  producer.sourceStatement = new BlockNode(r, [saved, ...stmts]);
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

// ARM leaves NZCV intact during ordinary moves and loads. Sample a
// comparison before such a write destroys an operand used by a select.
// Operate within a block only and require a known non-flag-setting gap.
export function captureArmComparisons(
  block: IRBasicBlock,
  consumed?: ReadonlySet<number>,
): void {
  const insts = block.instructions;
  for (const [i, cmp] of insts.entries()) {
    if (
      !["cmp", "cmn", "tst"].includes(cmp.mnemonic ?? "") ||
      cmp.sourceStatement ||
      consumed?.has(cmp.addr) || cmp.unlifted?.length ||
      instructionHasStateBarrier(cmp) || cmp.operands.length !== 2
    ) continue;
    const [reg, rhs] = cmp.operands;
    if (
      !(reg instanceof IRRegister) || !/^[wx]\d+$/.test(reg.name) ||
      !(rhs instanceof IRConstant || rhs instanceof IRRegister &&
          /^[wx]\d+$/.test(rhs.name) && rhs.name[0] === reg.name[0])
    ) continue;
    const bits = reg.name.startsWith("w") ? 32 : 64;
    let overwritten = false;
    for (const use of insts.slice(i + 1, i + 6)) {
      if (
        use.setsFlags || use.unlifted?.length || instructionHasStateBarrier(use)
      ) break;
      if (use.opcode === IROpcode.Cmov) {
        if (!overwritten || use.sourceCondition || consumed?.has(use.addr)) {
          break;
        }
        const code = use.condCode?.toLowerCase() ?? "";
        const range: [number, number] = [cmp.addr, cmp.endAddr];
        const right = rhs instanceof IRRegister
          ? new VarRefExpr(range, rhs.name)
          : new ConstExpr(range, rhs.value as any);
        let op: BinaryOperator;
        const unsigned = /^(lo|cc|hs|cs)$/.test(code);
        if (cmp.mnemonic !== "cmn" && /^(eq|ne)$/.test(code)) {
          op = code === "eq" ? BinaryOperator.Eq : BinaryOperator.Ne;
        } else if (unsigned && cmp.mnemonic !== "tst") {
          op = /^(lo|cc)$/.test(code) ? BinaryOperator.Lt : BinaryOperator.Ge;
          if (cmp.mnemonic === "cmn") {
            if (!(right instanceof ConstExpr)) break;
            const value = Number(right.value);
            if (
              bits !== 32 || !Number.isSafeInteger(value) || value <= 0 ||
              value >= 2 ** bits
            ) break;
            right.value = 2 ** bits - value;
          }
        } else break;
        const view = (v: VarRefExpr) => {
          if (!unsigned) return v;
          const cast = new CastExpr(
            range,
            TypeInfo.integer(bits, false) as any,
            v,
          );
          cast.registerTruncation = true;
          return cast;
        };
        const lhs = view(new VarRefExpr(range, reg.name));
        const other = right instanceof VarRefExpr ? view(right) : right;
        const test = new BinaryExpr(range, op, lhs, other);
        if (cmp.mnemonic === "tst") {
          test.left = new BinaryExpr(range, BinaryOperator.And, lhs, other);
          test.left.integer = integerSemantics(bits);
          test.right = new ConstExpr(range, 0);
        }
        const name = "predicate_" + cmp.addr.toString(16);
        cmp.sourceStatement = new VariableDeclNode(
          range,
          name,
          TypeInfo.boolean() as any,
          test,
        );
        use.sourceCondition = new VarRefExpr(range, name, TypeInfo.boolean());
        break;
      }
      if (!/^(mov|adrp|ldr)$/.test(use.mnemonic ?? "")) break;
      const dst = use.operands[0];
      if (
        dst instanceof IRRegister && /^[wx]\d+$/.test(dst.name) &&
        (dst.name.slice(1) === reg.name.slice(1) ||
          rhs instanceof IRRegister && dst.name.slice(1) === rhs.name.slice(1))
      ) overwritten = true;
    }
  }
}
