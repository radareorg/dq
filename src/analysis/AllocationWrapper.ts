import type { ArchModel } from "../arch/ArchUtils.ts";
import { moveOperands } from "../arch/Instructions.ts";
import {
  AssignExpression,
  type IRInstruction,
  IROpcode,
  operandLiteral,
  operandName,
} from "../ir/IR.ts";
import { isAddress, isReadRange } from "../r2/AddressRange.ts";
import { EsilParser } from "../r2/esil.ts";
import type {
  InstructionInfo,
  Radare2Interface,
} from "../r2/RadareInterface.ts";
import { DisassemblyParser } from "./DisassemblyParser.ts";

export const allocationSignature = {
  ret: "void *",
  args: [{ name: "size", type: "size_t" }],
};

// A caller can be analyzed before the wrapper. Stop at its first terminal
// transfer and require the exact end when a function extent is available.
export function isAllocationWrapper(
  r2: Pick<
    Radare2Interface,
    "getOpsAt" | "getNameAt" | "getCallConventionRegs"
  >,
  arch: ArchModel,
  addr: number,
  size?: number,
): boolean {
  const ops = r2.getOpsAt?.(addr, 10);
  if (!ops?.length) return false;
  const parser = new DisassemblyParser(arch);
  const body: IRInstruction[] = [];
  let end = addr;
  for (const op of ops) {
    if (op.addr !== end || !isReadRange(end, op.size ?? 0) || op.delay) {
      return false;
    }
    const inst = parser.parseOp(op);
    if (
      inst.addr !== end || inst.condCode || inst.opcode === IROpcode.CJmp ||
      op.endAddr !== undefined && op.endAddr !== inst.endAddr ||
      op.opex?.operands?.length && inst.operandSource !== "opex"
    ) return false;
    end = inst.endAddr;
    body.push(inst);
    if (inst.isReturn() || inst.isJump()) break;
  }
  if (size !== undefined && end - addr !== size) return false;
  const last = body.at(-1)!;
  if (last.isJump()) {
    if (
      body.length !== 3 || body.some((inst) => inst.isCall()) ||
      last.fail !== undefined ||
      last.opType && last.opType !== "jmp" ||
      last.jump === undefined || !isAddress(last.jump) ||
      last.jump >= addr && last.jump < end ||
      last.operands.length !== 1 ||
      operandLiteral(last.operands[0]) !== last.jump ||
      r2.getNameAt?.(last.jump) !== "sym.imp.calloc"
    ) return false;
    const from = r2.getCallConventionRegs?.(addr);
    const to = r2.getCallConventionRegs?.(last.jump);
    const input = (from?.args ?? arch.getArgumentRegisters())[0];
    const [count, bytes] = to?.args ?? arch.getArgumentRegisters();
    const result = arch.returnValueRegisters()[0];
    const bits = arch.stackSlotSize() * 8;
    const same = (a?: string, b?: string) =>
      arch.sameRegister(a, b) && arch.registerBitWidth(a) === bits &&
      arch.registerBitWidth(b) === bits;
    if (
      !same(
        from?.ret ?? from?.rets?.[0] ?? result,
        to?.ret ?? to?.rets?.[0] ?? result,
      ) ||
      !count || !bytes || arch.overlappingRegisters(count).has(bytes) ||
      arch.registerBitWidth(count) !== bits
    ) return false;
    const esil = new EsilParser(
      arch.getRegisterSizes(),
      arch.programCounterName(),
      true,
    );
    const move = (inst: IRInstruction) => {
      if (!inst.esil) return moveOperands(inst);
      const { complete, effects } = esil.liftAll(inst.esil, inst.addr);
      if (
        complete && effects.length === 1 &&
        effects[0] instanceof AssignExpression
      ) {
        return effects[0];
      }
    };
    const copy = move(body[0]), one = move(body[1]);
    return !!copy && !!one && same(operandName(copy.src), input) &&
      same(operandName(copy.dst), bytes) && operandLiteral(one.src) === 1 &&
      arch.registerWriteDefines(operandName(one.dst), count);
  }
  if (!last.isReturn() || body.some((inst) => inst.endAddr - inst.addr !== 4)) {
    return false;
  }
  return framedWrapper(
    ops.slice(0, body.length),
    (target) => r2.getNameAt?.(target),
  );
}

function framedWrapper(
  ops: readonly InstructionInfo[],
  nameAt: (addr: number) => string | null | undefined,
) {
  const text = ops.map((op) =>
    (op.opcode ?? "").replace(/#/g, "")
      .replace(/0x[0-9a-f]+/gi, (n) => String(Number(n))).replace(/\s+/g, "")
  );
  const target = (i: number, branch: string, allocator: string) => {
    const addr = ops[i]?.jump;
    return addr !== undefined && text[i] === branch + addr &&
      nameAt(addr) === "sym.imp." + allocator;
  };
  if (text.length !== 9 && text.length !== 10) return false;
  const save = text[1].match(/^stpx29,x30,\[sp,(\d+)\]$/);
  const slot = text[3].match(/^strx0,\[sp,(\d+)\]$/);
  const frame = text[0].match(/^subsp,sp,(\d+)$/);
  if (
    !frame || !save || !slot ||
    Number(frame[1]) % 16 || Number(save[1]) + 16 > Number(frame[1]) ||
    Number(slot[1]) + 8 > Number(save[1]) || text[2] !== "addx29,sp," + save[1]
  ) return false;
  const end = text.length - 3;
  if (
    text[end] !== "ldpx29,x30,[sp," + save[1] + "]" ||
    text[end + 1] !== "addsp,sp," + frame[1] || text[end + 2] !== "ret"
  ) return false;
  if (end === 6) {
    return text[4] === "ldrx0,[sp," + slot[1] + "]" &&
      target(5, "bl", "malloc");
  }
  return text[4] === "ldrx1,[sp," + slot[1] + "]" && text[5] === "movx0,1" &&
    target(6, "bl", "calloc");
}
