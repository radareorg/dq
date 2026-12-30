import { directBranch } from "../analysis/DirectBranch.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConstantExpression,
  instructionExprs,
  type IRBasicBlock,
  IRConstant,
  type IRFunction,
  IRInstruction,
  IROpcode,
  isPlainValue,
  MemoryExpression,
  RegisterExpression,
  someIRExpression,
  someRegisterRead,
  someRegisterWrite,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { tlsGuard } from "../structurer/StackProtector.ts";

function single(inst: IRInstruction) {
  return !inst.unlifted?.length && !inst.delaySlots &&
    instructionExprs(inst).at(-1) === inst.expr &&
    inst.sourceStatement === undefined && inst.foldedInto === undefined &&
    instructionExprs(inst).slice(0, -1).every((e) =>
      e instanceof AssignExpression && e.dst instanceof RegisterExpression &&
      e.dst.register.temporary && isPlainValue(e.src) &&
      !someIRExpression(
        e.src,
        (n) => n instanceof MemoryExpression && !tlsGuard(n),
      )
    );
}

function stackWord(expr: unknown) {
  if (!(expr instanceof MemoryExpression) || expr.integer?.bits !== 64) return;
  const m = expr.memref;
  if (
    !m.index && !m.hardwareRegister && !m.addressMask &&
    (m.base?.name === "rbp" || m.base?.name === "rsp")
  ) return m;
}

// The save must dominate the check. Match the actual frame operand as
// well as the analysis variable, and reject any other use of the slot.
function findSave(
  fn: IRFunction,
  arch: ArchModel,
  head: IRBasicBlock,
  restore: IRInstruction,
) {
  const check = head.instructions;
  if (!(restore.expr instanceof AssignExpression)) return;
  const slot = stackWord(restore.expr.src);
  const name = restore.variableAccess?.reads[0];
  if (!slot || !name || restore.variableAccess?.reads.length !== 1) return;
  const base = slot.base!.name;
  let save: IRInstruction | undefined;
  let body: IRInstruction[] | undefined;
  for (const b of fn.basicBlocks.values()) {
    for (const i of b.instructions) {
      if (i === restore) continue;
      const access = i.variableAccess;
      if (access?.writes.includes(name)) {
        if (save || (b !== fn.entryBlock && b.instructions !== check)) return;
        save = i;
        body = b.instructions;
        continue;
      }
      if (
        access?.reads.includes(name) ||
        instructionExprs(i).some((e) =>
          someIRExpression(e, (n) =>
            n instanceof MemoryExpression &&
            n.memref.base?.name === base && !n.memref.index &&
            n.memref.offset < slot.offset + 8 &&
            n.memref.offset + (n.integer?.bits ?? 64) / 8 > slot.offset)
        )
      ) return;
    }
  }
  if (
    !save || !body || save.mnemonic !== "mov" || !single(save) ||
    !(save.expr instanceof AssignExpression &&
      save.expr.src instanceof RegisterExpression)
  ) return;
  const dest = stackWord(save.expr.dst);
  if (!dest || dest.base?.name !== base || dest.offset !== slot.offset) return;
  const at = body.indexOf(save);
  const load = body[at - 1], next = body[at + 1];
  const reg = save.expr.src.register.name;
  if (
    !load || !next || !single(load) || load.mnemonic !== "mov" ||
    load.endAddr !== save.addr || save.endAddr !== next.addr ||
    !(load.expr instanceof AssignExpression &&
      load.expr.dst instanceof RegisterExpression &&
      load.expr.dst.register.name === reg && tlsGuard(load.expr.src)) ||
    !single(next) ||
    !(next.expr instanceof AssignExpression &&
      next.expr.dst instanceof RegisterExpression) ||
    !arch.registerWriteDefines(next.expr.dst.register.name, reg) ||
    someRegisterRead(next.expr.src, (r) => arch.sameRegister(r.name, reg))
  ) return;

  // A fixed displacement is not a fixed location if its base moves.
  const end = check.indexOf(restore);
  if (body === check && at >= end) return;
  for (const block of fn.basicBlocks.values()) {
    if (
      head.successors.has(block) ||
      body === check && block.instructions !== body
    ) continue;
    for (const [index, i] of block.instructions.entries()) {
      if (
        block.instructions === body && index <= at ||
        block.instructions === check && index >= end
      ) continue;
      // ESIL models the return-address push of an x86 call. That push
      // is balanced on the returning edge of a normal ABI call.
      if (i.isCall() && base === "rsp") continue;
      if (someRegisterWrite(i, (r) => arch.sameRegister(r, base))) return;
    }
  }
  return { body, at };
}

// In the simplified view match both polarities of the GCC x86-64 check
// before dead-store elimination separates the flag from its producer.
export function simplifyTlsStackProtector(fn: IRFunction, arch: ArchModel) {
  if (
    fn.exceptionHandlers.length || fn.samples?.length ||
    fn.observableRegisters ||
    fn.sourceRegisters || fn.attributes.interrupt ||
    fn.entryBlock?.predecessors.size
  ) return;
  for (const head of fn.basicBlocks.values()) {
    const ops = head.instructions;
    const [restore, sub, branch] = ops.slice(-3);
    if (
      !branch || branch.opcode !== IROpcode.CJmp ||
      !["je", "jne"].includes(branch.mnemonic ?? "") ||
      !directBranch(head, arch) ||
      !(branch.expr instanceof ConditionalEffectExpression) ||
      restore.mnemonic !== "mov" || sub.mnemonic !== "sub" ||
      !single(restore) || !single(sub) ||
      restore.endAddr !== sub.addr || sub.endAddr !== branch.addr ||
      !(restore.expr instanceof AssignExpression &&
        restore.expr.dst instanceof RegisterExpression &&
        sub.expr instanceof AssignExpression &&
        sub.expr.dst instanceof RegisterExpression &&
        sub.expr.src instanceof BinaryOpExpression && sub.expr.src.op === "-" &&
        sub.expr.src.left instanceof RegisterExpression &&
        tlsGuard(sub.expr.src.right))
    ) continue;
    const reg = restore.expr.dst.register;
    if (
      reg.size !== 64 || reg.name !== sub.expr.dst.register.name ||
      reg.name !== sub.expr.src.left.register.name
    ) continue;
    const taken = branch.mnemonic === "jne";
    const cond = branch.expr.condition;
    let flag = cond;
    if (taken) {
      if (!(flag instanceof UnaryOpExpression) || flag.op !== "!") continue;
      flag = flag.operand;
    }
    if (!(flag instanceof RegisterExpression) || flag.register.name !== "zf") {
      continue;
    }
    const failure = fn.basicBlocks.get((taken ? branch.jump : branch.fail)!);
    const success = fn.basicBlocks.get((taken ? branch.fail : branch.jump)!);
    if (
      !failure || !success || success === failure ||
      failure.predecessors.size !== 1 || success.predecessors.size !== 1 ||
      failure.successors.size || success.successors.size ||
      failure.instructions.length !== 1 ||
      !success.instructions.at(-1)?.isReturn() ||
      branch.fail !== branch.endAddr ||
      // Only the success block is appended to the head. A taken failure
      // edge can target cold code beyond other blocks or alignment padding.
      (taken
        ? success.endAddr > failure.addr
        : failure.endAddr !== success.addr) ||
      success.instructions.slice(0, -1).some((i) =>
        !["add", "pop", "leave", "mov"].includes(i.mnemonic ?? "") &&
        !(i.mnemonic === "xor" && single(i) &&
          i.expr instanceof AssignExpression &&
          i.expr.dst instanceof RegisterExpression &&
          i.expr.src instanceof ConstantExpression &&
          Number(i.expr.src.constant.value) === 0)
      )
    ) continue;
    const fail = failure.instructions[0];
    if (
      fail.addr !== failure.addr || !fail.isCall() || fail.conditionalCall ||
      fail.jump === undefined ||
      fail.callTarget !== "__stack_chk_fail" || fail.unlifted?.length
    ) continue;
    const save = findSave(fn, arch, head, restore);
    if (!save) continue;

    // The difference is exactly zero on the returning edge. In particular
    // rax may itself be the result register. Never expose a stale call result.
    const zero = new IRInstruction(
      restore.addr,
      sub.endAddr,
      IROpcode.Assign,
      [],
      new AssignExpression(
        restore.expr.dst,
        new ConstantExpression(new IRConstant(0, 64)),
      ),
      undefined,
      "mov",
    );
    save.body.splice(save.at - 1, 2);
    ops.splice(-3, 3, zero);
    (head.bypassedJumps ??= []).push(branch);
    head.successors.clear();
    for (const block of [failure, success]) {
      fn.basicBlocks.delete(block.addr);
      fn.exitBlocks.delete(block);
      block.predecessors.delete(head);
    }
    for (const i of success.instructions) head.addInstruction(i);
    fn.exitBlocks.add(head);
    return;
  }
}
