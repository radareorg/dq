import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  cloneAst,
  ConstExpr,
  type ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRInstruction,
  IROpcode,
  IRRegister,
  isPlainValue,
  RegisterExpression,
  SourceValueExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { BinaryOperator as Op } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import { directBranch } from "../analysis/DirectBranch.ts";
import { flagPolarity } from "../arch/Instructions.ts";

// Mark the synthetic operation at its producer. A real call with the same
// spelling can have effects.
export function overflowExpression(
  range: [number, number],
  arithmetic: ExprNode,
  kind: "__overflow" | "__carry" | "__borrow" = "__overflow",
): CallExpr {
  const expr = new CallExpr(range, kind, [arithmetic], TypeInfo.boolean());
  expr.callKind = "pure-intrinsic";
  return expr;
}

export function saveIntegerFlag(
  producer: IRInstruction,
  stmts: AstNode[],
  value: BinaryExpr,
  kind: "__overflow" | "__carry" | "__borrow",
  bits: number,
  chain = false,
) {
  const r = value.addrRange;
  const arithmetic = cloneAst(value);
  arithmetic.integer = integerSemantics(bits, kind === "__overflow");
  const name = kind.slice(2) + "_" + producer.addr.toString(16);
  let predicate: ExprNode = overflowExpression(r, arithmetic, kind);
  // a +/- (b + c) carries or borrows if either step does, including
  // b == UINT_MAX and c == 1. Truncating b + c first loses that case.
  if (chain && arithmetic.right instanceof BinaryExpr) {
    arithmetic.right.integer = arithmetic.integer;
    predicate = new BinaryExpr(
      r,
      Op.LogOr,
      overflowExpression(r, cloneAst(arithmetic.right), "__carry"),
      predicate,
    );
  }
  const saved = new VariableDeclNode(r, name, TypeInfo.boolean(), predicate);
  saved.immutable = true;
  value.wrapsInteger = true;
  producer.sourceStatement = new BlockNode(r, [saved, ...stmts]);
  return saved;
}

// Consume one flag only. Composite predicates such as CF || ZF must
// continue through comparison recovery. ADC/SBB read CF as an integer.
function flagRead(use: IRInstruction) {
  const effect = use.expr;
  const src = effect instanceof AssignExpression ? effect.src : undefined;
  const chain = src instanceof BinaryOpExpression &&
      (src.op === "+" || src.op === "-") &&
      src.right instanceof BinaryOpExpression &&
      src.right.op === "+" && src.right.right instanceof RegisterExpression &&
      src.right.right.register.name === "cf"
    ? src.right
    : undefined;
  const test = chain
    ? chain.right
    : use.opcode !== IROpcode.Cmov && use.opcode !== IROpcode.CJmp
    ? undefined
    : effect instanceof ConditionalEffectExpression
    ? effect.condition
    : src instanceof ConditionalExpression
    ? src.condition
    : src;
  const invert = test instanceof UnaryOpExpression && test.op === "!";
  const reg = invert ? test.operand : test;
  if (!(reg instanceof RegisterExpression)) return;
  return { flag: reg.register.name, invert, chain };
}

// A saved predicate can cross a join only if every incoming path carries
// the same producer. A missing predecessor fact (including a back edge)
// invalidates the proof. Only forward uses can see the saved declaration.
export function carryConsumers(
  blocks: readonly IRBasicBlock[],
  arch: ArchModel,
  consumed: ReadonlySet<number>,
  sources?: ReadonlyMap<IRInstruction, IRInstruction>,
) {
  const exits = new Map<IRBasicBlock, IRInstruction>();
  const pairs = new Map<IRInstruction, IRInstruction>();
  const multiple = new Set<IRInstruction>();
  const available = new Set<IRInstruction>();
  for (const block of blocks) {
    const incoming = [...block.predecessors];
    let flag = block === blocks[0] ? undefined : exits.get(incoming[0]);
    if (
      flag &&
      incoming.some((p) => exits.get(p) !== flag || !p.successors.has(block))
    ) flag = undefined;
    for (const inst of block.instructions) {
      if (
        consumed.has(inst.addr) || inst.unlifted?.length || inst.delaySlots ||
        inst.sourceStatement !== undefined || inst.foldedInto !== undefined ||
        instructionHasStateBarrier(inst)
      ) {
        flag = undefined;
        continue;
      }
      const decoded = sources && inst.opex?.flags_read?.includes("cf");
      const source = decoded ? sources.get(inst) : flag;
      const read = (flag || source) && flagRead(inst);
      if (
        flag && read && !read.chain && flag.endAddr === inst.addr &&
        flagPolarity(arch, flag, read.flag) !== undefined
      ) {
        // Leave an existing adjacent flag capture intact.
        available.delete(flag);
        flag = undefined;
      }
      if (source && available.has(source) && read?.chain) {
        if (pairs.has(source)) multiple.add(source);
        pairs.set(source, inst);
      }
      if (inst.setsFlags) {
        flag = flagPolarity(arch, inst, "cf") === undefined ? undefined : inst;
        if (flag) available.add(flag);
      } else if (flag) {
        const effect = inst.expr;
        const copy = !inst.flagResult && inst.opcode === IROpcode.Assign &&
          instructionExprs(inst).length === 1 &&
          effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression &&
          arch.isGeneralPurposeRegister(effect.dst.register.name) &&
          (effect.src instanceof RegisterExpression ||
            effect.src instanceof ConstantExpression);
        if (
          !copy &&
          !(inst === block.instructions.at(-1) && directBranch(block, arch))
        ) flag = undefined;
      }
    }
    const last = block.instructions.at(-1);
    if (
      flag && last && !block.switchOp && (last.isJump() ||
        block.successors.size === 1 &&
          [...block.successors][0].addr === last.endAddr)
    ) {
      exits.set(block, flag);
    }
  }
  for (const producer of multiple) pairs.delete(producer);
  return pairs;
}

/** Freeze the predicate before a destructive write. Nonadjacent uses
 * require a unique reaching producer and a verified carry input. */
export function captureIntegerFlag(
  arch: ArchModel,
  producer: IRInstruction,
  use: IRInstruction,
  stmts: AstNode[],
  chains?: ReadonlyMap<IRInstruction, IRInstruction>,
) {
  if (
    !producer.setsFlags ||
    (producer.endAddr !== use.addr && chains?.get(producer) !== use) ||
    use.sourceCondition || use.branchPredicate ||
    [producer, use].some((i) =>
      i.sourceStatement !== undefined || i.unlifted?.length ||
      i.foldedInto !== undefined || instructionHasStateBarrier(i) ||
      instructionExprs(i).slice(0, -1).some((e) =>
        !(e instanceof AssignExpression &&
          e.dst instanceof RegisterExpression && e.dst.register.temporary &&
          isPlainValue(e.src, false))
      )
    )
  ) return;
  const read = flagRead(use);
  if (!read) return;
  const inverse = flagPolarity(arch, producer, read.flag);
  if (inverse === undefined) return;
  const stmt = stmts.at(-1), [dst] = producer.operands;
  const effect = producer.expr;
  if (
    !(dst instanceof IRRegister) || ![8, 16, 32, 64].includes(dst.size) ||
    !(effect instanceof AssignExpression) ||
    !(effect.dst instanceof RegisterExpression) ||
    effect.dst.register.name !== dst.name ||
    effect.dst.register.size !== dst.size ||
    !(effect.src instanceof BinaryOpExpression) || effect.src.floating ||
    !(stmt instanceof AssignmentNode) || !(stmt.target instanceof VarRefExpr) ||
    stmt.target.name !== dst.name || !(stmt.value instanceof BinaryExpr) ||
    stmt.value.floating || stmt.value.op !== effect.src.op ||
    (stmt.value.op !== Op.Add && stmt.value.op !== Op.Sub)
  ) return;
  const { left, right } = effect.src;
  const chain = right instanceof BinaryOpExpression && right.op === "+" &&
    right.right instanceof SourceValueExpression &&
    right.right.integer?.bits === 1 && read.flag === "cf" &&
    stmt.value.right instanceof BinaryExpr && stmt.value.right.op === Op.Add;
  if (
    ![left, chain ? right.left : right].every((input) =>
      input instanceof ConstantExpression || input.integer?.bits === dst.size
    ) ||
    ![
      stmt.value.left,
      chain && stmt.value.right instanceof BinaryExpr
        ? stmt.value.right.left
        : stmt.value.right,
    ].every((input) =>
      input instanceof VarRefExpr &&
        !/\bvolatile\b/.test(input.typeInfo?.name ?? "") ||
      input instanceof ConstExpr && typeof input.value !== "string"
    )
  ) return;
  const kind = read.flag !== "cf"
    ? "__overflow"
    : stmt.value.op === Op.Add
    ? "__carry"
    : "__borrow";
  const saved = saveIntegerFlag(
    producer,
    stmts,
    stmt.value,
    kind,
    dst.size,
    chain,
  );
  const range: [number, number] = [use.addr, use.endAddr];
  const value = new VarRefExpr(range, saved.name, TypeInfo.boolean());
  const condition = new BinaryExpr(
    range,
    read.invert !== inverse ? Op.Eq : Op.Ne,
    value,
    new ConstExpr(range, 0),
  );
  if (read.chain) {
    // Return-value recovery may remap the consumer, so bind the actual IR
    // input as well as the statement emitted by the first mapping.
    const input = new SourceValueExpression(inverse ? condition : value, [
      saved.name,
    ]);
    input.integer = integerSemantics(1);
    read.chain.right = input;
  } else use.sourceCondition = condition;
  return saved;
}
