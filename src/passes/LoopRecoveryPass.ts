// src/passes/LoopRecoveryPass.ts
// Heuristic loop recovery: detect simple natural loops via back-edges (tail->header)
// and identify initializer/condition/increment instructions where possible.

import {
  AssignExpression,
  BinaryOpExpression,
  IRBasicBlock,
  IRFunction,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";

export type LoopInfo = {
  header: number;
  tail: number;
  blocks: Set<number>;
  initInst?: IRInstruction;
  condInst?: IRInstruction;
  iterInst?: IRInstruction;
};

export class LoopRecoveryPass {
  analyze(fn: IRFunction): LoopInfo[] {
    const blocks = Array.from(fn.basicBlocks.values()).sort((a, b) =>
      a.addr - b.addr
    );
    const bbByAddr = new Map<number, IRBasicBlock>();
    for (const b of blocks) bbByAddr.set(b.addr, b);

    const backEdges: Array<{ header: number; tail: number }> = [];
    for (const b of blocks) {
      // check CFG successors for back-edge
      for (const s of b.successors) {
        if (s.addr <= b.addr) backEdges.push({ header: s.addr, tail: b.addr });
      }
      // also scan instructions for backward jumps (jmp to lower address)
      for (const inst of b.instructions) {
        // heuristic: Jmp/CJmp with constant target < current instruction addr
        if (
          (inst.opcode === (require("../ir/IR.js") as any).IROpcode.Jmp ||
            inst.opcode === (require("../ir/IR.js") as any).IROpcode.CJmp) &&
          inst.operands && inst.operands.length > 0
        ) {
          const op0 = inst.operands[0] as any;
          try {
            if (
              op0 && op0.value !== undefined && Number(op0.value) < inst.addr
            ) {
              backEdges.push({ header: Number(op0.value), tail: b.addr });
            }
          } catch (e) {}
        }
      }
    }

    const loops: LoopInfo[] = [];
    for (const e of backEdges) {
      const { header, tail } = e;
      const loopBlocks = new Set<number>();
      for (const b of blocks) {
        if (b.addr >= header && b.addr <= tail) loopBlocks.add(b.addr);
      }

      // find iterInst in any loop block: last assignment where dst is mem or reg and src is binary op
      let iterInst: IRInstruction | undefined;
      let iterKey: string | undefined;
      for (const b of blocks) {
        if (b.addr < header || b.addr > tail) continue;
        for (let i = b.instructions.length - 1; i >= 0; i--) {
          const inst = b.instructions[i];
          if (inst.expr instanceof AssignExpression) {
            const dst = inst.expr.dst;
            const src = inst.expr.src;
            if (
              (dst instanceof MemoryExpression) ||
              (dst instanceof RegisterExpression &&
                String((dst as RegisterExpression).register.name)
                    .toLowerCase() !== "pc")
            ) {
              iterInst = inst;
              if (dst instanceof MemoryExpression) {
                const mr = dst.memref;
                iterKey = `${mr.base?.name}:${String(mr.offset)}`;
              } else if (dst instanceof RegisterExpression) {
                iterKey = dst.register.name;
              }
              break;
            }
          }
        }
        if (iterInst) break;
      }
      // If iter is in a register, try to find a later store to memory within the loop that stores this register
      if (iterInst && iterKey && !(iterKey.indexOf(":") >= 0)) {
        const rname = iterKey;
        for (const b of blocks) {
          if (b.addr < header || b.addr > tail) continue;
          for (const inst of b.instructions) {
            if (inst.expr instanceof AssignExpression) {
              const dst2 = inst.expr.dst;
              const src2 = inst.expr.src;
              if (
                dst2 instanceof MemoryExpression &&
                src2 instanceof RegisterExpression &&
                src2.register.name === rname
              ) {
                const mr = dst2.memref;
                iterKey = `${mr.base?.name}:${String(mr.offset)}`;
                break;
              }
            }
          }
          if (iterKey.indexOf(":") >= 0) break;
        }
      }

      // find initInst before header in flattened instruction list
      let initInst: IRInstruction | undefined;
      let condInst: IRInstruction | undefined;
      if (iterKey) {
        // flatten instrs
        const allInsts: IRInstruction[] = [];
        for (const b of blocks) {
          for (const i of b.instructions) allInsts.push(i);
        }
        // find first instruction at or after header to serve as header index
        const idxHeader = allInsts.findIndex((i) =>
          i.addr >= header && i.addr <= tail
        );
        if (idxHeader >= 0) {
          // debug: print few instructions before header
          try {
            const start = Math.max(0, idxHeader - 10);
            const ctx = allInsts.slice(
              start,
              Math.min(allInsts.length, idxHeader + 5),
            ).map((i) => `0x${i.addr.toString(16)}:${i.toString()}`);
            (require("../utils/Logger.js") as any).default?.info?.(
              `LoopRecovery: context insts around header 0x${
                header.toString(16)
              } -> ${ctx.join(" | ")}`,
            );
          } catch (e) {}
          for (let j = idxHeader - 1; j >= 0; j--) {
            const inst = allInsts[j];
            if (inst.expr instanceof AssignExpression) {
              const dst = inst.expr.dst;
              if (dst instanceof MemoryExpression) {
                const mr = dst.memref;
                const key = `${mr.base?.name}:${mr.offset}`;
                if (key === iterKey) {
                  initInst = inst;
                  break;
                }
              } else if (dst instanceof RegisterExpression) {
                if (dst.register.name === iterKey) {
                  initInst = inst;
                  break;
                }
              }
            }
          }
        }

        // condInst: look in header block for cjmp/cmp or assign with binary expression using var
        const headerBb = bbByAddr.get(header);
        if (headerBb) {
          for (const inst of headerBb.instructions) {
            if (inst.opcode === IROpcode.CJmp || inst.opcode === IROpcode.Cmp) {
              condInst = inst;
              break;
            }
            if (inst.expr instanceof AssignExpression) {
              const src = inst.expr.src;
              if (src instanceof BinaryOpExpression) {
                // crude check: string contains var key
                const s = src.toString();
                if (s.indexOf(iterKey) >= 0) {
                  condInst = inst;
                  break;
                }
              }
            }
          }
        }
      }

      loops.push({
        header,
        tail,
        blocks: loopBlocks,
        initInst,
        condInst,
        iterInst,
      });
    }

    return loops;
  }
}
