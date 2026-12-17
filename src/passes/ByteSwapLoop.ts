import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CastExpr,
  ConstExpr,
  type FunctionNode,
  LoopNode,
  LoopType,
  MemExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { forEachStatementList, walkAst } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  type IRFunction,
  MemoryExpression,
  RegisterExpression,
  TypeInfo,
  walkIRExpression,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { constantByteAddress } from "../semantics/MemoryAddress.ts";

// Scratch values can be replaced by loop locals only when all are overwritten
// before their next read. Stop at an uncertain exit or an unmodelled effect.
function deadOnExit(
  block: IRBasicBlock,
  names: string[],
  arch: ArchModel,
): boolean {
  if (block.successors.size !== 2 || !block.successors.has(block)) return false;
  let next = [...block.successors].find((b) => b !== block);
  const seen = new Set([block]);
  while (next && !seen.has(next)) {
    seen.add(next);
    for (const inst of next.instructions) {
      const effects = instructionExprs(inst);
      if (
        inst.isCall() || inst.isJump() || inst.isReturn() ||
        inst.unlifted?.length ||
        instructionHasStateBarrier(inst) || !effects.length
      ) return false;
      for (const effect of effects) {
        if (
          !(effect instanceof AssignExpression &&
            effect.dst instanceof RegisterExpression)
        ) return false;
        const reads = (reg?: string) =>
          !!reg && names.some((n) => arch.sameRegister(n, reg));
        let used = false;
        walkIRExpression(effect.src, {
          visitExpression(expr) {
            if (expr instanceof RegisterExpression) {
              used ||= reads(expr.register.name);
            }
            if (expr instanceof MemoryExpression) {
              used ||= reads(expr.memref.base?.name) ||
                reads(expr.memref.index?.name);
            }
          },
        });
        if (used) return false;
        const dst = effect.dst.register.name;
        names = names.filter((name) => !arch.registerWriteDefines(dst, name));
        if (!names.length) return true;
      }
    }
    next = next.successors.size === 1 ? [...next.successors][0] : undefined;
  }
  return false;
}

function byteAt(n: AstNode, base: string, offset: number): boolean {
  if (
    !(n instanceof MemExpr) || n.hardwareRegister || n.symbol ||
    n.typeInfo?.name !== "uint8_t" || (n.integer?.bits ?? n.typeInfo.size) !== 8
  ) return false;
  const addr = constantByteAddress(n.expr);
  return addr?.base.name === base && addr.offset === offset;
}

function step(stmt: AssignmentNode, op: BinaryOperator): string | undefined {
  const { target, value } = stmt;
  if (
    target instanceof VarRefExpr && value instanceof BinaryExpr &&
    !value.floating &&
    value.op === op && value.left instanceof VarRefExpr &&
    value.left.name === target.name &&
    value.right instanceof ConstExpr && value.right.value === 2
  ) return target.name;
}

// Recover two adjacent byte loads followed by the crossed stores. Keep the
// post-test: entering with an odd byte count leaves the final byte alone.
export function recoverByteSwapLoops(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
): void {
  if (fn.hasCustomFrame) return;
  const bits = arch.stackSlotSize() * 8;
  const word = TypeInfo.integer(bits, false);
  const byte = TypeInfo.integer(8, false);
  const pointer = new TypeInfo("uint8_t *", bits, true, false, undefined, byte);
  let names: Set<string> | undefined;
  function fresh(base: string): string {
    if (!names) {
      names = new Set(fn.signature.parameters.map((p) => p.name));
      walkAst(fn.body, (n) => {
        if (n instanceof VariableDeclNode || n instanceof VarRefExpr) {
          names!.add(n.name);
        }
      });
    }
    let name = base;
    for (let i = 2; names.has(name); i++) name = base + i;
    names.add(name);
    return name;
  }
  forEachStatementList(fn.body, (list) => {
    for (const [i, loop] of list.entries()) {
      if (
        !(loop instanceof LoopNode) || loop.loopType !== LoopType.DoWhile ||
        loop.init || loop.iter ||
        !(loop.condition instanceof BinaryExpr) ||
        loop.condition.op !== BinaryOperator.Gt
      ) continue;
      const body = loop.body.statements;
      if (
        body.length !== 6 || !body.every((n) => n instanceof AssignmentNode)
      ) continue;
      const [a, b, first, second, advance, decrement] = body;
      const ptr = step(advance, BinaryOperator.Add);
      const count = step(decrement, BinaryOperator.Sub);
      const { left, right } = loop.condition;
      if (left.typeInfo?.name !== word.name || loop.condition.floating) {
        continue;
      }
      const strip = (n: AstNode) =>
        n instanceof CastExpr && n.toType.name === word.name ? n.expr : n;
      const lhs = strip(left), rhs = strip(right);
      if (
        !ptr || !count || !(lhs instanceof VarRefExpr && lhs.name === count) ||
        !(rhs instanceof ConstExpr && rhs.value === 1) ||
        !(a.target instanceof VarRefExpr && b.target instanceof VarRefExpr) ||
        !(first.value instanceof VarRefExpr &&
          first.value.name === b.target.name) ||
        !(second.value instanceof VarRefExpr &&
          second.value.name === a.target.name) ||
        !byteAt(a.value, ptr, 0) || !byteAt(b.value, ptr, 1) ||
        !byteAt(first.target, ptr, 0) || !byteAt(second.target, ptr, 1)
      ) continue;
      const regs = [ptr, count, a.target.name, b.target.name];
      const block = ir.basicBlocks.get(loop.addrRange[0]);
      if (
        !block || block.endAddr !== loop.addrRange[1] ||
        regs.some((n, k) =>
          !arch.isGeneralPurposeRegister(n) ||
          regs.slice(0, k).some((other) => arch.sameRegister(other, n))
        ) ||
        arch.registerBitWidth(ptr) !== bits ||
        arch.registerBitWidth(count) !== bits ||
        !deadOnExit(block, regs, arch)
      ) continue;
      const bytes = fresh("bytes"),
        remaining = fresh("remaining"),
        tmp = fresh("tmp");
      const at = (n: AstNode, index: number) =>
        new ArrayAccessExpr(
          n.addrRange,
          new VarRefExpr(n.addrRange, bytes, pointer),
          new ConstExpr(n.addrRange, index),
          byte,
        );
      const update = (
        stmt: AssignmentNode,
        name: string,
        type: TypeInfo,
        op: BinaryOperator,
      ) => {
        const r = stmt.addrRange;
        return new AssignmentNode(
          r,
          new VarRefExpr(r, name, type),
          new BinaryExpr(
            r,
            op,
            new VarRefExpr(r, name, type),
            new ConstExpr(r, 2),
            type,
          ),
        );
      };
      const start = loop.addrRange;
      list.splice(
        i,
        0,
        new VariableDeclNode(
          start,
          bytes,
          pointer,
          new CastExpr(start, pointer, new VarRefExpr(start, ptr)),
        ),
        new VariableDeclNode(
          start,
          remaining,
          word,
          new CastExpr(start, word, new VarRefExpr(start, count)),
        ),
      );
      loop.body.statements = [
        new VariableDeclNode(a.addrRange, tmp, byte, at(a, 0)),
        new AssignmentNode(first.addrRange, at(first, 0), at(b, 1)),
        new AssignmentNode(
          second.addrRange,
          at(second, 1),
          new VarRefExpr(second.addrRange, tmp, byte),
        ),
        update(advance, bytes, pointer, BinaryOperator.Add),
        update(decrement, remaining, word, BinaryOperator.Sub),
      ];
      loop.condition.left = new VarRefExpr(left.addrRange, remaining, word);
      loop.condition.right = rhs;
    }
  });
}
