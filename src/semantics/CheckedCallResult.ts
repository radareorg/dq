import {
  conditionCodeToOperator,
  flagComparison,
  zeroBranchOperator,
} from "../arch/Instructions.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { forEachStatementList, walkAst } from "../ast/AstTraversal.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  isPlainValue,
  RegisterExpression,
} from "../ir/IR.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";

/** A narrower write may zero-extend, but it cannot supply a wider pointer. */
function coversView(
  arch: ArchModel,
  storage: string | undefined,
  view: IRRegister,
): boolean {
  return arch.sameRegister(storage, view.name) &&
    arch.registerBitWidth(storage) >= view.size;
}

/** Match a call followed by a direct register test or by a flag-only
 * comparison and its branch. Do not search past another flag writer. */
export function checkedCallResult(block: IRBasicBlock, arch: ArchModel) {
  const branch = block.instructions.at(-1),
    previous = block.instructions.at(-2);
  if (
    !branch || !previous || branch.opcode !== IROpcode.CJmp ||
    previous.endAddr !== branch.addr ||
    branch.fail !== branch.endAddr || branch.jump === branch.fail ||
    branch.unlifted?.length || branch.branchPredicate ||
    branch.sourceCondition ||
    instructionHasStateBarrier(branch)
  ) return;
  let producer = previous;
  let op = zeroBranchOperator(branch.mnemonic);
  let reg = branch.operands[0];
  if (!op) {
    const call = block.instructions.at(-3);
    if (
      !call || call.endAddr !== previous.addr ||
      previous.unlifted?.length || previous.sourceStatement !== undefined ||
      branch.operands.length > 1 || reg instanceof IRRegister
    ) return;
    op = conditionCodeToOperator(branch.mnemonic || branch.condCode || "");
    if (op !== BinaryOperator.Eq && op !== BinaryOperator.Ne) return;
    const pair = flagComparison(previous);
    if (
      !pair || !(pair[1] instanceof IRConstant) ||
      Number(pair[1].value) !== 0 ||
      !instructionExprs(previous).every((e) =>
        e instanceof AssignExpression &&
        e.dst instanceof RegisterExpression &&
        arch.isFlagRegister(e.dst.register.name) &&
        isPlainValue(e.src, false)
      )
    ) return;
    producer = call;
    reg = pair[0];
  }
  if (
    !producer.isCall() || producer.conditionalCall ||
    producer.unlifted?.length ||
    producer.sourceStatement !== undefined ||
    instructionHasStateBarrier(producer)
  ) return;
  const result = producer.callStorage?.returnRegister ??
    producer.callStorage?.returnRegisters?.[0] ??
    arch.primaryReturnRegisterName();
  if (
    !(reg instanceof IRRegister) || reg.entry || reg.temporary ||
    reg.readAt !== undefined ||
    reg.size !== arch.registerBitWidth(reg.name) ||
    !coversView(arch, result, reg)
  ) return;
  return { producer, branch, op, reg };
}

// A branch on a call result can separate it from a second call that
// receives it in the same ABI slot. Recover only a unique fallthrough
// path with a known one-argument prototype and no intervening clobber.
export function recoverCheckedCallResults(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
): void {
  if (fn.hasCustomFrame) return;
  const uses = new Map<number, {
    target: number;
    branch: IRInstruction;
    op: BinaryOperator;
    reg: IRRegister;
  }>();
  for (const block of ir.basicBlocks.values()) {
    const test = checkedCallResult(block, arch);
    if (!test) continue;
    const overlaps = arch.overlappingRegisters(test.reg.name);
    const next = ir.basicBlocks.get(test.branch.endAddr);
    if (
      !next || next.predecessors.size !== 1 || !next.predecessors.has(block)
    ) continue;
    for (const inst of next.instructions) {
      if (inst.unlifted?.length || instructionHasStateBarrier(inst)) break;
      if (inst.isCall()) {
        const arg = inst.callStorage?.argumentRegisters[0];
        if (
          !inst.conditionalCall && (!inst.callStorage ||
            coversView(arch, arg, test.reg))
        ) {
          uses.set(test.producer.addr, { target: inst.addr, ...test });
        }
        break;
      }
      const effects = instructionExprs(inst);
      if (
        !effects.length || inst.isJump() || inst.isReturn() ||
        !effects.every((e) =>
          e instanceof AssignExpression &&
          e.dst instanceof RegisterExpression &&
          !overlaps.has(e.dst.register.name)
        )
      ) break;
    }
  }
  if (!uses.size) return;
  const names = new Set(fn.signature.parameters.map((p) => p.name));
  walkAst(fn.body, (node) => {
    if (node instanceof VariableDeclNode || node instanceof VarRefExpr) {
      names.add(node.name);
    }
  });
  const callOf = (s?: AstNode) =>
    s instanceof ExprStmtNode && s.expr instanceof CallExpr
      ? s.expr
      : undefined;
  forEachStatementList(fn.body, (list) => {
    for (let i = 0; i < list.length; i++) {
      const stmt = list[i];
      if (!(stmt instanceof IfNode && stmt.condition instanceof BinaryExpr)) {
        continue;
      }
      const test = stmt.condition;
      if (
        !(test.left instanceof CallExpr && test.right instanceof ConstExpr &&
          test.right.value === 0) ||
        (test.op !== BinaryOperator.Eq && test.op !== BinaryOperator.Ne)
      ) continue;
      const call = test.left;
      const address = call.addrRange[0];
      const use = uses.get(address);
      if (!use || call.callee || call.typeInfo?.name === "void") continue;
      const { target, branch, op, reg } = use;
      const previous = callOf(list[i - 1]);
      // The standalone call and the condition represent one instruction.
      if (
        previous && previous.addrRange[0] === address &&
        previous.func === call.func
      ) {
        list.splice(--i, 1);
      }
      // The branch can be inverted by the structurer. Verify the actual
      // register view and the transfer before substituting the value.
      if (stmt.elseBlock || test.addrRange[0] !== branch.addr) continue;
      const fallthrough = test.op === op ? list : stmt.thenBlock.statements;
      let j = fallthrough === list ? i + 1 : 0;
      while (
        fallthrough[j] instanceof AssignmentNode &&
        fallthrough[j].addrRange[0] < target
      ) j++;
      const user = callOf(fallthrough[j]);
      if (
        !user || user.addrRange[0] !== target || user.callee ||
        user.args.length || user.parameterTypes?.length !== 1 ||
        !coversView(arch, user.argumentStorage?.[0], reg)
      ) continue;
      const type = user.parameterTypes[0];
      const shape = parseCTypeShape(type?.name);
      if (
        !type || !shape ||
        (shape.pointerDepth ? arch.stackSlotSize() * 8 : shape.scalar?.bits) !==
          reg.size ||
        (!shape.pointerDepth && shape.scalar?.category !== "integer")
      ) continue;
      if (op === BinaryOperator.Ne) {
        user.args.push(new ConstExpr([branch.addr, branch.endAddr], 0));
        continue;
      }
      const name = "result_" + address.toString(16);
      if (names.has(name)) continue;
      names.add(name);
      list.splice(
        i++,
        0,
        new VariableDeclNode(call.addrRange, name, type, call),
      );
      test.left = new VarRefExpr(call.addrRange, name, type);
      user.args.push(new VarRefExpr(call.addrRange, name, type));
    }
  });
}
