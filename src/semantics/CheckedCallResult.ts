import {
  conditionCodeToOperator,
  flagComparison,
  zeroBranchOperator,
} from "../arch/Instructions.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { integerSemantics } from "../ir/IntegerSemantics.ts";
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
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  countAst,
  forEachStatementList,
  replaceVariableReads,
  someAst,
  variableReads,
  walkAst,
} from "../ast/AstTraversal.ts";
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
  someRegisterWrite,
  TypeInfo,
} from "../ir/IR.ts";
import { sameRegisterRead } from "../ir/Storage.ts";
import { typeShape } from "../types/CTypeParser.ts";
import { returnsZeroExtended } from "../analysis/ResultExtension.ts";

/** A narrower write may zero-extend, but it cannot supply a wider pointer. */
function coversView(
  arch: ArchModel,
  storage: string | undefined,
  view: IRRegister,
): boolean {
  return arch.sameRegister(storage, view.name) &&
    arch.registerBitWidth(storage) >= view.size;
}

/** Identify a register zero test and the instruction just before it.
 * The comparison may be part of the branch or set only flags. */
export function checkedRegister(block: IRBasicBlock, arch: ArchModel) {
  const branch = block.instructions.at(-1),
    previous = block.instructions.at(-2);
  if (
    !branch || !previous || branch.opcode !== IROpcode.CJmp ||
    previous.endAddr !== branch.addr ||
    branch.fail !== branch.endAddr || branch.jump === undefined ||
    branch.jump === branch.fail ||
    branch.unlifted?.length || branch.branchPredicate ||
    branch.sourceCondition ||
    instructionHasStateBarrier(branch)
  ) return;
  let producer = previous;
  let op = zeroBranchOperator(branch.mnemonic);
  let reg = branch.operands[0];
  if (!op) {
    const before = block.instructions.at(-3);
    if (
      !before || before.endAddr !== previous.addr ||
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
    producer = before;
    reg = pair[0];
  }
  if (
    producer.unlifted?.length ||
    producer.sourceStatement !== undefined ||
    instructionHasStateBarrier(producer) ||
    !(reg instanceof IRRegister) || reg.entry || reg.temporary ||
    reg.readAt !== undefined || reg.size !== arch.registerBitWidth(reg.name)
  ) return;
  return { producer, branch, op, reg };
}

export function checkedCallResult(block: IRBasicBlock, arch: ArchModel) {
  const test = checkedRegister(block, arch);
  if (!test) return;
  const { producer, reg } = test;
  if (!producer.isCall() || producer.conditionalCall) return;
  const result = producer.callStorage?.returnRegister ??
    producer.callStorage?.returnRegisters?.[0] ??
    arch.primaryReturnRegisterName();
  if (coversView(arch, result, reg)) return test;
}

/** Follow the tested value to the first argument of the next call.
 * The copy may have disappeared from the AST during argument recovery.
 * Verify the full register read and write in IR before replacing it. */
function checkedArgument(
  block: IRBasicBlock,
  reg: IRRegister,
  user: CallExpr,
  arch: ArchModel,
): { copy?: number } | undefined {
  const arg = user.args[0];
  // Only an existing register read can corroborate an implicit ABI slot.
  const slots = user.argumentStorage ??
    (arg ? arch.getArgumentRegisters() : []);
  const slot = slots[0];
  if (!slot || arch.registerBitWidth(slot) < reg.size) return;
  if (
    arg && (!(arg instanceof VarRefExpr) ||
      arch.registerBitWidth(arg.name) < reg.size ||
      !arch.sameRegister(arg.name, reg.name) &&
        !arch.sameRegister(arg.name, slot))
  ) return;

  const inPlace = arch.sameRegister(slot, reg.name);
  let copy: number | undefined;
  const result = arch.overlappingRegisters(reg.name);
  const argument = inPlace ? result : arch.overlappingRegisters(slot);
  for (const inst of block.instructions) {
    if (inst.unlifted?.length || instructionHasStateBarrier(inst)) return;
    if (inst.isCall()) {
      const storage = inst.callStorage?.argumentRegisters[0];
      if (
        inst.addr !== user.addrRange[0] || inst.conditionalCall ||
        (!inPlace && copy === undefined) ||
        inst.callStorage && (!arch.sameRegister(storage, slot) ||
            arch.registerBitWidth(storage) < reg.size)
      ) return;
      return { copy };
    }
    const effects = instructionExprs(inst);
    if (!effects.length || inst.isJump() || inst.isReturn()) return;
    for (const effect of effects) {
      if (
        !(effect instanceof AssignExpression &&
          effect.dst instanceof RegisterExpression)
      ) return;
      const dst = effect.dst.register;
      if (result.has(dst.name)) return;
      if (!argument.has(dst.name)) continue;
      if (
        inPlace || copy !== undefined || effects.length !== 1 ||
        dst.temporary || dst.size !== reg.size ||
        dst.size !== arch.registerBitWidth(dst.name) ||
        !arch.sameRegister(dst.name, slot) ||
        !(effect.src instanceof RegisterExpression) ||
        !sameRegisterRead(effect.src.register, reg, arch)
      ) return;
      copy = inst.addr;
    }
  }
}

interface CheckedUse {
  next: IRBasicBlock;
  branch: IRInstruction;
  op: BinaryOperator;
  reg: IRRegister;
}

// A result tested before returning is still live on the successful edge.
// The other edge must end in a proven non-returning call. Keep all its
// effects inside the guard and bind the producer exactly once.
function recoverCheckedReturn(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
  index: number,
  call: CallExpr,
  use: CheckedUse,
  name: string,
): boolean {
  const { next, branch, op, reg } = use;
  const storage = ir.returnRegister ?? arch.primaryReturnRegisterName();
  const list = fn.body.statements;
  const stmt = list[index];
  if (
    !(stmt instanceof IfNode && stmt.condition instanceof BinaryExpr) ||
    op !== BinaryOperator.Eq || stmt.condition.op !== BinaryOperator.Ne ||
    ir.observableRegisters || ir.exceptionHandlers.length ||
    fn.signature.returnType.name === "void" ||
    fn.signature.indirectResultStorage ||
    fn.signature.returnTypes?.length || call.doesNotReturn ||
    !storage || !arch.sameRegister(reg.name, storage) ||
    reg.size !== arch.registerBitWidth(storage) ||
    next.successors.size || !next.instructions.at(-1)?.isReturn() ||
    next.instructions.slice(0, -1).some((i) =>
      i.isCall() || i.isJump() || i.unlifted?.length ||
      instructionHasStateBarrier(i) ||
      someRegisterWrite(i, (r) => arch.sameRegister(r, reg.name))
    )
  ) return false;
  const [head] = next.predecessors;
  const fail = ir.basicBlocks.get(branch.jump!);
  const terminal = fail?.instructions.at(-1);
  if (
    !fail || fail === next || fail.predecessors.size !== 1 ||
    !fail.predecessors.has(head) ||
    head.successors.size !== 2 || fail.successors.size || !terminal?.isCall() ||
    !terminal.callSummary?.doesNotReturn || terminal.conditionalCall ||
    terminal.unlifted?.length
  ) return false;
  const success = stmt.thenBlock.statements;
  const ret = success.at(-1);
  const last = list.at(-1);
  if (
    !(ret instanceof ReturnNode && ret.synthetic &&
      ret.addrRange[0] === next.instructions.at(-1)!.addr &&
      last instanceof ExprStmtNode && last.expr instanceof CallExpr &&
      last.expr.doesNotReturn &&
      last.expr.addrRange[0] === terminal.addr)
  ) return false;
  const failure = list.slice(index + 1);
  if (
    failure.some((s) =>
      !(s instanceof ExprStmtNode || s instanceof AssignmentNode ||
        s instanceof VariableDeclNode) ||
      s.addrRange[0] < fail.addr || s.addrRange[0] >= fail.endAddr
    ) ||
    success.slice(0, -1).some((s) =>
      !(s instanceof AssignmentNode) ||
      s.addrRange[0] < next.addr || s.addrRange[0] >= next.endAddr ||
      someAst(s, (n) => n instanceof CallExpr)
    ) ||
    variableReads(success).some((r) =>
      arch.sameRegister(r.name, reg.name) && r.name !== reg.name
    ) ||
    someAst(
      list.slice(0, index),
      (n) => n instanceof CallExpr && n.addrRange[0] === call.addrRange[0],
    )
  ) return false;
  const type = call.typeInfo?.size === reg.size
    ? call.typeInfo
    : TypeInfo.integer(reg.size, false);
  const value = () => new VarRefExpr(call.addrRange, name, type);
  const test = stmt.condition;
  test.left = value();
  test.op = BinaryOperator.Eq;
  stmt.thenBlock.statements = failure;
  stmt.thenBlock.addrRange = [fail.addr, fail.endAddr];
  stmt.addrRange = [branch.addr, fail.endAddr];
  for (const assignment of success.slice(0, -1)) {
    replaceVariableReads(assignment, reg.name, value);
  }
  list.splice(
    index,
    list.length - index,
    new VariableDeclNode(call.addrRange, name, type, call),
    stmt,
    ...success.slice(0, -1),
    new ReturnNode(ret.addrRange, value()),
  );
  if (
    !ir.returnType && fn.signature.returnTypeSource === "default" &&
    countAst(fn.body, (n) => n instanceof ReturnNode) === 1
  ) {
    fn.signature.returnType = type;
  }
  return true;
}

export function recoverCheckedCallResults(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
): void {
  if (fn.hasCustomFrame) return;
  const uses = new Map<number, CheckedUse>();
  for (const block of ir.basicBlocks.values()) {
    const test = checkedCallResult(block, arch);
    if (!test) continue;
    const next = ir.basicBlocks.get(test.branch.endAddr);
    if (next?.predecessors.size === 1 && next.predecessors.has(block)) {
      uses.set(test.producer.addr, { next, ...test });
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
      const { next, branch, op, reg } = use;
      // The branch can be inverted by the structurer. Verify the actual
      // register view and the transfer before substituting the value.
      if (stmt.elseBlock || test.addrRange[0] !== branch.addr) continue;
      const name = "result_" + address.toString(16);
      if (op === BinaryOperator.Eq && names.has(name)) continue;
      if (
        list === fn.body.statements &&
        recoverCheckedReturn(fn, ir, arch, i, call, use, name)
      ) {
        names.add(name);
        i++;
        continue;
      }
      const fallthrough = test.op === op ? list : stmt.thenBlock.statements;
      const start = fallthrough === list ? i + 1 : 0;
      let j = start;
      while (
        fallthrough[j] instanceof AssignmentNode &&
        fallthrough[j].addrRange[0] < next.endAddr
      ) j++;
      const user = callOf(fallthrough[j]);
      if (
        !user || user.callee ||
        user.parameterTypes?.length !== (user.args.length || 1)
      ) continue;
      const argument = checkedArgument(next, reg, user, arch);
      if (!argument) continue;
      const type = user.parameterTypes[0];
      const shape = typeShape(type);
      if (
        !type || !shape ||
        (shape.pointerDepth ? arch.stackSlotSize() * 8 : shape.scalar?.bits) !==
          reg.size ||
        (!shape.pointerDepth && shape.scalar?.category !== "integer")
      ) continue;
      const value = () =>
        op === BinaryOperator.Ne
          ? new ConstExpr([branch.addr, branch.endAddr], 0)
          : new VarRefExpr(call.addrRange, name, type);
      if (argument.copy !== undefined) {
        for (let k = start; k < j; k++) {
          const move = fallthrough[k];
          if (
            move instanceof AssignmentNode &&
            move.addrRange[0] === argument.copy &&
            move.value instanceof VarRefExpr &&
            coversView(arch, move.value.name, reg)
          ) {
            move.value = value();
          }
        }
      }
      user.args[0] = value();
      const previous = callOf(list[i - 1]);
      // The standalone call and the condition represent one instruction.
      if (
        previous && previous.addrRange[0] === address &&
        previous.func === call.func
      ) {
        list.splice(--i, 1);
      }
      if (op === BinaryOperator.Ne) continue;
      names.add(name);
      list.splice(
        i++,
        0,
        new VariableDeclNode(call.addrRange, name, type, call),
      );
      test.left = value();
    }
  });
}

// A zero test can consume the only expression for a call result. If the
// zero edge reaches a return without changing the result register, the
// same fact holds there, even across a diamond with multiple predecessors.
// Run before inferred return types pick up the physical register width.
export function recoverCheckedZeroReturns(
  fn: FunctionNode,
  ir: IRFunction,
  arch: ArchModel,
  callee?: (address: number) => IRFunction | undefined,
) {
  const sig = fn.signature,
    type = sig.returnType,
    storage = ir.returnRegister ?? arch.primaryReturnRegisterName();
  if (
    !storage || fn.hasCustomFrame || ir.observableRegisters ||
    ir.exceptionHandlers.length ||
    sig.indirectResultStorage || sig.returnTypes?.length || !type.size ||
    type.size > arch.registerBitWidth(storage) ||
    type.isPointer ||
    typeShape(type)?.scalar?.category !== "integer"
  ) return;
  const proven = new Map<
    number,
    { reg: IRRegister; producer: IRInstruction; branch: IRInstruction }
  >();
  const aliases = arch.registerViews(storage);
  for (const head of ir.basicBlocks.values()) {
    const test = checkedCallResult(head, arch);
    if (
      !test || !arch.sameRegister(storage, test.reg.name) ||
      !arch.sameRegister(test.reg.name, arch.primaryReturnRegisterName()) ||
      head.successors.size !== 2 || test.branch.delaySlots
    ) continue;
    const addr = test.op === BinaryOperator.Eq
      ? test.branch.jump
      : test.branch.fail;
    const first = ir.basicBlocks.get(addr!);
    if (
      !first || first === head || first.predecessors.size !== 1 ||
      !first.predecessors.has(head) || !head.successors.has(first)
    ) continue;
    const returns = new Set<number>();
    const ready = new Set<IRBasicBlock>();
    const queue = [first];
    for (const block of queue) {
      if (block === ir.entryBlock || block === head || ready.has(block)) {
        continue;
      }
      const last = block.instructions.at(-1);
      if (
        !last ||
        block.instructions.some((i) =>
          i.isCall() || i.delaySlots || i.unlifted?.length ||
          i.sourceStatement !== undefined || instructionHasStateBarrier(i) ||
          someRegisterWrite(i, (r) => aliases.has(r))
        )
      ) continue;
      if (last.isReturn()) {
        if (last.sourceReturn === undefined) returns.add(last.addr);
        continue;
      }
      ready.add(block);
      for (const next of block.successors) {
        if (
          next.predecessors.has(block) &&
          [...next.predecessors].every((p) => ready.has(p))
        ) queue.push(next);
      }
    }
    for (const address of returns) proven.set(address, test);
  }
  if (!proven.size) return;
  const partialTests = new Map<number, { call: number; bits: number }>();
  walkAst(fn.body, (node) => {
    if (!(node instanceof ReturnNode)) return;
    const proof = proven.get(node.addrRange[0]);
    if (!proof) return;
    const { reg, producer } = proof;
    // Some frontends nest the return before top-level register recovery.
    // A bare exit there is subject to the same IR proof.
    if (
      node.expr && !node.synthetic &&
      !(node.expr instanceof VarRefExpr && node.expr.name === storage)
    ) return;
    // A test only reads bits. A narrow write on another path or a guessed
    // int return type says nothing about the remaining bits on this path.
    const bits = ir.returnType?.size ??
      (sig.returnTypeSource === "r2"
        ? type.size
        : arch.registerBitWidth(storage));
    const width = arch.registerBitWidth(storage);
    if (reg.size < width && bits && reg.size >= bits) {
      partialTests.set(proof.branch.addr, {
        call: producer.addr,
        bits: reg.size,
      });
    }
    if (!bits || reg.size < bits) {
      const target = producer.callTargetAddr;
      const body = target !== undefined && target !== ir.addr &&
          producer.jump === target && producer.opType === "call" &&
          !producer.sampledCallee &&
          arch.registerWriteDefines(reg.name, storage)
        ? callee?.(target)
        : undefined;
      if (
        !body || body.addr !== target ||
        !returnsZeroExtended(body, arch, storage, reg.size)
      ) {
        node.markUnknownValue(
          reg.name + " == 0, upper bits of " + storage + " unknown",
        );
        partialTests.set(proof.branch.addr, {
          call: producer.addr,
          bits: reg.size,
        });
        return;
      }
    }
    node.expr = new ConstExpr(node.addrRange, 0, type);
    node.synthetic = undefined;
    node.confidence = undefined;
    node.annotation = undefined;
    node.provenance = reg.size < bits
      ? ["checked-call-zero", "callee-zero-extension"]
      : ["checked-call-zero"];
  });
  if (!partialTests.size) return;
  // Keep the tested view when the call has been folded into the guard.
  // A nonzero high word can reach the zero edge just like a full zero.
  walkAst(fn.body, (node) => {
    if (
      !(node instanceof BinaryExpr) ||
      node.op !== BinaryOperator.Eq && node.op !== BinaryOperator.Ne ||
      !(node.left instanceof CallExpr ||
        node.left instanceof VarRefExpr &&
          arch.sameRegister(node.left.name, storage)) ||
      !(node.right instanceof ConstExpr && node.right.value === 0)
    ) return;
    const test = partialTests.get(node.addrRange[0]);
    if (
      !test || node.left.addrRange[0] !== test.call ||
      ![8, 16, 32].includes(test.bits)
    ) return;
    const width = arch.registerBitWidth(storage);
    if (width <= test.bits || width > 128) return;
    // The inferred C type may itself be narrow. The mask operates on
    // the machine register, whose upper bits are still unknown.
    node.left.integer = integerSemantics(width);
    node.left = new BinaryExpr(
      node.left.addrRange,
      BinaryOperator.And,
      node.left,
      new ConstExpr(node.addrRange, 2 ** test.bits - 1),
    );
  });
}
