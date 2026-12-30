import { integerFromBytes, integerSemantics } from "../ir/IntegerSemantics.ts";
import type { SwitchRecoverySource } from "./SwitchRecoveryPass.ts";
import { conditionCodeFact } from "../arch/Instructions.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  collectRegisterReads,
  ConstantExpression,
  instructionExprs,
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  type IRFunction,
  type IRInstruction,
  IROpcode,
  IRRegister,
  MemoryExpression,
  memoryReference,
  RegisterExpression,
} from "../ir/IR.ts";
import { fixedStorage, sameStorage, storageBitWidth } from "../ir/Storage.ts";

interface Layout {
  tableAddr: number;
  tableBase: number;
  count: number;
  width: number;
  signed: boolean;
  scale: number;
  alignment: number;
}

// Compact tables can count instructions, while signed relative tables
// normally count bytes. Validate all entries before trusting any edge.
export function relativeTableCases(
  source: SwitchRecoverySource,
  layout: Layout,
) {
  const { tableAddr, tableBase, count, width, signed, scale, alignment } =
    layout;
  if (
    !source.readHex || ![1, 2, 4, 8].includes(width) ||
    !Number.isSafeInteger(count) ||
    count < 1 || count > 4096 ||
    !Number.isSafeInteger(tableAddr + count * width) || tableAddr < 0 ||
    !Number.isSafeInteger(tableBase) || tableBase < 0 ||
    !Number.isSafeInteger(scale) || scale < 1 ||
    !Number.isSafeInteger(alignment) || alignment < 1
  ) return;
  const hex = source.readHex(tableAddr, width * count).trim();
  if (hex.length !== 2 * width * count || !/^[a-f\d]+$/i.test(hex)) return;
  const bytes = hex.match(/../g)!.map((pair) => parseInt(pair, 16));
  const type = integerSemantics(width * 8, signed);
  const little = source.getByteOrder?.() !== "big";
  const cases = [];
  for (let value = 0; value < count; value++) {
    const raw = integerFromBytes(bytes, value * width, type, little);
    const delta = Number(raw * BigInt(scale));
    const jump = tableBase + delta;
    if (
      !Number.isSafeInteger(delta) || !Number.isSafeInteger(jump) || jump < 0 ||
      jump % alignment
    ) return;
    cases.push({ addr: tableAddr + value * width, value, jump });
  }
  return cases;
}

function assignment(i: IRInstruction | undefined) {
  if (
    i && instructionExprs(i).length === 1 &&
    i.expr instanceof AssignExpression &&
    i.expr.dst instanceof RegisterExpression
  ) return { name: i.expr.dst.register.name, value: i.expr.src };
}

// Only remove scratch definitions when the arms cannot observe them.
// The first full write kills an alias. Partial and guarded writes do not.
function deadInArms(
  fn: IRFunction,
  arch: ArchModel,
  block: IRBasicBlock,
  names: string[],
  starts = block.successors,
) {
  const result = fn.returnRegister ?? arch.returnValueRegisters()[0];
  for (const start of starts) {
    let live = names;
    const path = new Set<IRBasicBlock>();
    let arm: IRBasicBlock | undefined = start;
    while (arm && live.length) {
      if (path.has(arm)) return false;
      path.add(arm);
      for (const i of arm.instructions) {
        if (
          i.isCall() || i.unlifted?.length || i.sourceStatement ||
          instructionHasStateBarrier(i)
        ) return false;
        const reads = new Set<string>();
        collectRegisterReads(i, reads);
        if (
          [...reads].some((r) =>
            live.some((n) => arch.sameRegister(n, r)) || arch.isFlagRegister(r)
          )
        ) return false;
        if (
          i.isReturn() &&
          (!result || live.some((n) => arch.sameRegister(n, result)))
        ) return false;
        const dst = assignment(i);
        if (dst) {
          live = live.filter((n) => !arch.registerWriteDefines(dst.name, n));
        }
        if (!live.length) break;
      }
      if (!live.length || arm.instructions.at(-1)?.isReturn()) break;
      if (arm.successors.size !== 1) return false;
      arm = [...arm.successors][0];
    }
  }
  return true;
}

// Recognize a sign-extended relative offset added to a materialized base.
// Match lifted expressions so either operand can hold the final target.
export function verifyRelativeTables(
  fn: IRFunction,
  arch: ArchModel,
  source: SwitchRecoverySource,
) {
  if (!source.readHex || fn.observableRegisters || fn.attributes.interrupt) {
    return;
  }
  for (const block of fn.basicBlocks.values()) {
    const sw = block.switchOp;
    if (
      !sw || sw.checkedIndex || sw.confidence !== "high" ||
      sw.tableAddr === undefined ||
      !sw.tableElemSize || ![1, 2, 4].includes(sw.tableElemSize) ||
      sw.tableCount !== sw.cases.length || block.predecessors.size !== 1
    ) continue;
    const width = sw.tableElemSize;
    const order = source.getByteOrder?.();
    if (!order) continue;
    const [pred] = block.predecessors;
    const guard = pred.instructions.at(-1), cmp = pred.instructions.at(-2);
    const condition = conditionCodeFact(guard?.mnemonic ?? "");
    if (
      !guard || !cmp || guard.opcode !== IROpcode.CJmp ||
      guard.fail !== block.addr ||
      guard.jump === undefined || condition?.kind !== "unsigned" ||
      condition.op !== ">" ||
      (sw.defaultAddr !== undefined && sw.defaultAddr !== guard.jump) ||
      !fn.basicBlocks.has(guard.jump) || !pred.successors.has(block) ||
      pred.successors.size !== 2 ||
      !block.successors.has(fn.basicBlocks.get(guard.jump)!) ||
      cmp.endAddr !== guard.addr
    ) continue;
    const [key, limit] = cmp.operands;
    if (
      !(key instanceof IRRegister && limit instanceof IRConstant) ||
      Number(limit.value) !== sw.cases.length - 1
    ) continue;
    const ops = block.instructions;
    const branch = ops.at(-1),
      add = assignment(ops.at(-2)),
      load = assignment(ops.at(-3)),
      base = assignment(ops.at(-4));
    if (
      !branch || branch.addr !== sw.addr || branch.opcode !== IROpcode.Jmp ||
      !(branch.operands[0] instanceof IRRegister) ||
      branch.operands.length !== 1 ||
      !add || !load || !base || add.name !== branch.operands[0].name ||
      !(base.value instanceof ConstantExpression) ||
      Number(base.value.constant.value) !== sw.tableAddr ||
      !(add.value instanceof BinaryOpExpression && add.value.op === "+" &&
        add.value.left instanceof RegisterExpression &&
        add.value.right instanceof RegisterExpression) ||
      !(load.value instanceof BinaryOpExpression &&
        load.value.op === "signext" &&
        load.value.left instanceof MemoryExpression &&
        load.value.right instanceof ConstantExpression &&
        Number(load.value.right.constant.value) === width * 8)
    ) continue;
    const mem = load.value.left.memref;
    const terms = [add.value.left.register.name, add.value.right.register.name];
    if (
      arch.sameRegister(base.name, load.name) || !terms.includes(load.name) ||
      !terms.includes(base.name) ||
      mem.base?.name !== base.name || !mem.index || mem.scale !== width ||
      mem.offset !== 0 || mem.addressMask !== undefined ||
      mem.symbol || mem.hardwareRegister ||
      storageBitWidth(mem) !== width * 8 ||
      arch.sameRegister(mem.index.name, base.name)
    ) continue;
    const setup = ops.slice(-4, -1).map((o) => o.addr);
    const before = ops.slice(0, -4);
    const index = mem.index.name;
    const selector = index;
    // A 32-bit bound cannot prove a 64-bit index unless the upper bits
    // are known zero. A preceding AND with a low mask proves both views.
    const masked = (i: IRInstruction | undefined) => {
      const a = assignment(i);
      if (
        !a || !arch.sameRegister(a.name, key.name) ||
        !(a.value instanceof BinaryOpExpression) ||
        a.value.op !== "&" || !(a.value.right instanceof ConstantExpression)
      ) return false;
      const mask = exactInteger(a.value.right.constant.value);
      return mask !== undefined && mask >= 0n && mask < 1n << BigInt(key.size);
    };
    if (cmp.opcode === IROpcode.Cmp && arch.sameRegister(key.name, index)) {
      let mask = pred.instructions.at(-3);
      // A flag-neutral result preload can separate the mask from CMP.
      const preload = assignment(mask);
      if (
        preload?.value instanceof ConstantExpression &&
        !arch.sameRegister(preload.name, index) && !mask?.unlifted?.length &&
        !mask?.sourceStatement
      ) mask = pred.instructions.at(-4);
      if (
        key.size !== mem.index.size && (!masked(mask) ||
          !arch.registerWriteDefines(assignment(mask)?.name, index))
      ) continue;
      // A compiler may preload a result for a case that jumps to the join.
      // Preserve the copy. It can execute on default only if overwritten there.
      if (before.length > 1) continue;
      if (before.length) {
        const copy = assignment(before[0]);
        const overwrite = assignment(
          fn.basicBlocks.get(guard.jump)?.instructions[0],
        );
        // Zero-extending register moves are lifted as a register AND
        // a constant mask. Like a plain copy, this has no memory effects
        // and cannot trap when evaluated on the default path.
        const value = copy?.value;
        const registerCopy = value instanceof RegisterExpression ||
          value instanceof BinaryOpExpression && value.op === "&" &&
            value.left instanceof RegisterExpression &&
            value.right instanceof ConstantExpression && !before[0].setsFlags;
        if (
          !copy || !registerCopy ||
          arch.sameRegister(copy.name, index) ||
          (!(overwrite?.name === copy.name &&
            overwrite.value instanceof ConstantExpression) &&
            !deadInArms(
              fn,
              arch,
              block,
              [copy.name],
              new Set([fn.basicBlocks.get(guard.jump)!]),
            ))
        ) continue;
      }
    } else if (cmp.opcode === IROpcode.Sub && before.length === 1) {
      // A destructive range test can use a copy saved just before SUB.
      const copy = assignment(pred.instructions.at(-4)),
        store = pred.instructions.at(-3)?.expr;
      const reload = assignment(before[0]);
      const ref = store instanceof AssignExpression &&
        memoryReference(store.dst);
      if (
        !masked(pred.instructions.at(-5)) || !cmp.setsFlags ||
        !arch.registerWriteDefines(
          assignment(pred.instructions.at(-5))?.name,
          arch.canonicalRegister(key.name) ?? key.name,
        ) ||
        pred.instructions.slice(-5, -2).some((i) =>
          i.unlifted?.length || i.sourceStatement ||
          instructionExprs(i).length !== 1
        ) || !copy || !(copy.value instanceof RegisterExpression) ||
        copy.value.register.name !== key.name || copy.name !== index ||
        arch.sameRegister(key.name, index) ||
        !ref || !fixedStorage(ref) || !arch.isStackBase(ref.base.name) ||
        !(store instanceof AssignExpression &&
          store.src instanceof RegisterExpression &&
          store.src.register.name === index) ||
        reload?.name !== index || !(reload.value instanceof MemoryExpression) ||
        !sameStorage(ref, reload.value.memref, arch) ||
        storageBitWidth(ref) !== mem.index.size
      ) continue;

      setup.push(before[0].addr, cmp.addr);
    } else continue;
    if (sw.tableBase !== undefined && sw.tableBase !== sw.tableAddr) continue;
    if (
      [cmp, guard, ...ops].some((i) =>
        i.unlifted?.length || i.sourceStatement || instructionHasStateBarrier(i)
      )
    ) continue;
    const cases = relativeTableCases(source, {
      tableAddr: sw.tableAddr,
      tableBase: sw.tableBase ?? sw.tableAddr,
      count: sw.cases.length,
      width,
      signed: true,
      scale: 1,
      alignment: 1,
    });
    if (
      !cases ||
      !sw.cases.every((c) =>
        cases[c.value]?.jump === c.jump && fn.basicBlocks.has(c.jump)
      )
    ) {
      sw.confidence = "low";
      continue;
    }
    // A verified table can still need its setup in a case body. Leave
    // the original switch facts intact when this proof cannot elide it.
    if (!deadInArms(fn, arch, block, [base.name, load.name, add.name])) {
      continue;
    }
    sw.defaultAddr = guard.jump;
    sw.checkedIndex = { selector, guard: guard.addr, setup };
  }
}
