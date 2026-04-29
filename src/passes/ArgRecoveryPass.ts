// src/passes/ArgRecoveryPass.ts
// Simple intra-procedural value-tracking pass used to recover argument values
// at call sites. It performs a single linear forward pass over the flattened
// instruction list and snapshots register and memory mappings at each
// instruction address.

import {
  AssignExpression,
  ConstantExpression,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.ts";

export type Snapshot = {
  regs: Map<string, IRExpression>;
  mem: Map<string, IRExpression>; // key: base:offset
};

export class ArgRecoveryPass {
  /** Analyze an IRFunction and return a map addr -> Snapshot (state before instruction) */
  analyze(fn: IRFunction): Map<number, Snapshot> {
    const insts: IRInstruction[] = [];
    for (
      const bb of Array.from(fn.basicBlocks.values()).sort((a, b) =>
        a.addr - b.addr
      )
    ) {
      for (const i of bb.instructions) insts.push(i);
    }

    const result = new Map<number, Snapshot>();

    // current state
    const regs = new Map<string, IRExpression>();
    const mem = new Map<string, IRExpression>();

    for (const inst of insts) {
      // snapshot before this instruction
      result.set(inst.addr, { regs: new Map(regs), mem: new Map(mem) });

      // simulate effect of simple assignments to update state
      if (inst.expr instanceof AssignExpression) {
        const dst = inst.expr.dst;
        const src = inst.expr.src;
        // register writes
        if (dst instanceof RegisterExpression) {
          regs.set(dst.register.name, src);
        }
        // memory writes
        if (dst instanceof MemoryExpression) {
          const mr = dst.memref;
          if (mr.base && mr.offset !== undefined && mr.offset !== null) {
            const key = `${mr.base.name}:${String(mr.offset)}`;
            mem.set(key, src);
          }
        }
      } else if (
        inst.opcode === IROpcode.Assign && inst.operands &&
        inst.operands.length >= 2
      ) {
        // Some disassembly patterns populate operands instead of expr. Try to extract dst/src from operands
        const dstOp = inst.operands[0];
        const srcOp = inst.operands[1];
        // dstOp might be an IRRegister or an IRMemoryRef
        try {
          if (dstOp instanceof IRMemoryRef) {
            const mr = dstOp as IRMemoryRef;
            if (mr.base && mr.offset !== undefined && mr.offset !== null) {
              const key = `${mr.base.name}:${String(mr.offset)}`;
              // store the srcOp as the value for that memory slot
              mem.set(key, srcOp as any as IRExpression);
            }
          } else if (
            (dstOp as any).name && typeof (dstOp as any).name === "string"
          ) {
            const dname = (dstOp as any).name as string;
            // if dst looks like xN/wN register, record mapping
            if (dname.match(/^x\d+$|^w\d+$/)) {
              // srcOp may be IRRegister, IRMemoryRef, IRConstant, or IRExpression
              if (srcOp instanceof IRRegister) {
                regs.set(dname, new RegisterExpression(srcOp as any) as any);
              } else if (srcOp instanceof IRMemoryRef) {
                regs.set(dname, new MemoryExpression(srcOp as any) as any);
              } else {
                // best-effort: store operand directly
                regs.set(dname, srcOp as any as IRExpression);
              }
            }
          }
        } catch (e) {
          // ignore best-effort
        }
      } else {
        // conservatively ignore other instruction kinds for now
      }
    }

    return result;
  }
}
