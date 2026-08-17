// src/passes/ReachingDefsPass.ts
// Iterative intra-procedural dataflow pass computing reaching definitions/value-tracking
// for registers and simple stack memory slots. Produces a snapshot mapping for each
// instruction address representing the incoming values (register->IRExpression, mem->IRExpression)

import {
  AssignExpression,
  instructionExprs,
  IRBasicBlock,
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
  regs: Map<string, IRExpression | null>;
  mem: Map<string, IRExpression | null>;
};

export class ReachingDefsPass {
  analyze(fn: IRFunction): Map<number, Snapshot> {
    // Build block list in address order
    const blocks = Array.from(fn.basicBlocks.values()).sort((a, b) =>
      a.addr - b.addr
    );

    // IN and OUT maps per block: reg->IRExpression|null, mem->IRExpression|null
    const inMap = new Map<
      number,
      {
        regs: Map<string, IRExpression | null>;
        mem: Map<string, IRExpression | null>;
      }
    >();
    const outMap = new Map<
      number,
      {
        regs: Map<string, IRExpression | null>;
        mem: Map<string, IRExpression | null>;
      }
    >();

    // init maps to empty
    for (const bb of blocks) {
      inMap.set(bb.addr, { regs: new Map(), mem: new Map() });
      outMap.set(bb.addr, { regs: new Map(), mem: new Map() });
    }

    const eqExpr = (
      a: IRExpression | null | undefined,
      b: IRExpression | null | undefined,
    ): boolean => {
      if (a === undefined && b === undefined) return true;
      if (a === null && b === null) return true;
      if (a === null || b === null) return false;
      if (a === undefined || b === undefined) return false;
      try {
        return a.toString() === b.toString();
      } catch (e) {
        return false;
      }
    };

    const mergeMaps = (
      maps: Array<Map<string, IRExpression | null>>,
    ): Map<string, IRExpression | null> => {
      const res = new Map<string, IRExpression | null>();
      const keys = new Set<string>();
      for (const m of maps) for (const k of m.keys()) keys.add(k);
      for (const k of keys) {
        let val: IRExpression | null | undefined = undefined;
        let first = true;
        for (const m of maps) {
          const v = m.get(k);
          if (first) {
            val = v;
            first = false;
          } else {
            if (!eqExpr(val, v)) {
              val = null;
              break;
            }
          }
        }
        res.set(k, val === undefined ? null : val);
      }
      return res;
    };

    // iterate until fixed point
    // Optimistic initialization: OUT maps of blocks that have not been
    // simulated yet carry no information, so they must not participate in
    // merges. Without this, a loop backedge's initially-empty OUT map would
    // pessimistically invalidate loop-invariant values coming from the
    // preheader.
    const processed = new Set<number>();
    let changed = true;
    let iterations = 0;
    while (changed && iterations < 50) {
      iterations++;
      changed = false;
      for (const bb of blocks) {
        // predecessors' OUTs merged form IN
        const preds = Array.from(bb.predecessors)
          .map((p) => p.addr)
          .filter((paddr) => processed.has(paddr));
        const predMapsRegs: Array<Map<string, IRExpression | null>> = [];
        const predMapsMem: Array<Map<string, IRExpression | null>> = [];
        if (preds.length === 0) {
          predMapsRegs.push(new Map());
          predMapsMem.push(new Map());
        } else {
          for (const paddr of preds) {
            const om = outMap.get(paddr)!;
            predMapsRegs.push(om.regs);
            predMapsMem.push(om.mem);
          }
        }
        const inRegs = mergeMaps(predMapsRegs);
        const inMem = mergeMaps(predMapsMem);

        const prevIn = inMap.get(bb.addr)!;
        // compare prevIn to new inRegs/inMem
        let inChanged = false;
        if (prevIn.regs.size !== inRegs.size) inChanged = true;
        else {
          for (const [k, v] of inRegs) {
            if (!eqExpr(prevIn.regs.get(k), v)) {
              inChanged = true;
              break;
            }
          }
        }
        if (prevIn.mem.size !== inMem.size) inChanged = true;
        else {
          for (const [k, v] of inMem) {
            if (!eqExpr(prevIn.mem.get(k), v)) {
              inChanged = true;
              break;
            }
          }
        }
        if (inChanged) {
          inMap.set(bb.addr, { regs: inRegs, mem: inMem });
          changed = true;
        }

        // simulate block sequentially to compute OUT
        const regs = new Map<string, IRExpression | null>(inRegs);
        const mem = new Map<string, IRExpression | null>(inMem);
        for (const inst of bb.instructions) {
          if (this.killConditionalDef(inst, regs)) continue;
          if (inst.expr instanceof AssignExpression) {
            this.applyAssignEffects(inst, regs, mem);
          } else {
            // handle Assign-like via operands if present
            if (
              inst.opcode && inst.opcode.toString() === "assign" &&
              inst.operands && inst.operands.length >= 2
            ) {
              const dstOp = inst.operands[0];
              const srcOp = inst.operands[1];
              try {
                if (
                  (dstOp as any).name && typeof (dstOp as any).name === "string"
                ) {
                  const dname = (dstOp as any).name as string;
                  if (dname.match(/^x\d+$|^w\d+$/)) {
                    // represent srcOp as best-effort: if it's IRRegister/IRMemoryRef wrap accordingly
                    if (srcOp instanceof IRRegister) {
                      regs.set(
                        dname,
                        new RegisterExpression(srcOp as any) as any,
                      );
                    } else if (srcOp instanceof IRMemoryRef) {
                      regs.set(
                        dname,
                        new MemoryExpression(srcOp as any) as any,
                      );
                    } else regs.set(dname, srcOp as any as IRExpression);
                  }
                } else if (dstOp instanceof IRMemoryRef) {
                  const mr = dstOp as IRMemoryRef;
                  if (
                    mr.base && mr.offset !== undefined && mr.offset !== null
                  ) {
                    const key = `${mr.base.name}:${String(mr.offset)}`;
                    mem.set(key, srcOp as any as IRExpression);
                  }
                }
              } catch (e) {}
            }
          }
        }

        const prevOut = outMap.get(bb.addr)!;
        // compare prevOut to new regs/mem
        let outChanged = false;
        if (prevOut.regs.size !== regs.size) outChanged = true;
        else {
          for (const [k, v] of regs) {
            if (!eqExpr(prevOut.regs.get(k), v)) {
              outChanged = true;
              break;
            }
          }
        }
        if (prevOut.mem.size !== mem.size) outChanged = true;
        else {
          for (const [k, v] of mem) {
            if (!eqExpr(prevOut.mem.get(k), v)) {
              outChanged = true;
              break;
            }
          }
        }
        if (outChanged) {
          outMap.set(bb.addr, { regs: regs, mem: mem });
          changed = true;
        }
        processed.add(bb.addr);
      }
    }

    // Now produce instruction-level snapshots: for each block, simulate again and record snapshot before each inst.addr
    const snapshots = new Map<number, Snapshot>();
    for (const bb of blocks) {
      const inState = inMap.get(bb.addr)!;
      const regs = new Map(inState.regs);
      const mem = new Map(inState.mem);
      for (const inst of bb.instructions) {
        snapshots.set(inst.addr, { regs: new Map(regs), mem: new Map(mem) });
        if (this.killConditionalDef(inst, regs)) continue;
        if (inst.expr instanceof AssignExpression) {
          this.applyAssignEffects(inst, regs, mem);
        } else if (
          inst.opcode && inst.opcode.toString() === "assign" && inst.operands &&
          inst.operands.length >= 2
        ) {
          const dstOp = inst.operands[0];
          const srcOp = inst.operands[1];
          try {
            if (
              (dstOp as any).name && typeof (dstOp as any).name === "string"
            ) {
              const dname = (dstOp as any).name as string;
              if (dname.match(/^x\d+$|^w\d+$/)) {
                if (srcOp instanceof IRRegister) {
                  regs.set(dname, new RegisterExpression(srcOp as any) as any);
                } else if (srcOp instanceof IRMemoryRef) {
                  regs.set(dname, new MemoryExpression(srcOp as any) as any);
                } else regs.set(dname, srcOp as any as IRExpression);
              }
            } else if (dstOp instanceof IRMemoryRef) {
              const mr = dstOp as IRMemoryRef;
              if (mr.base && mr.offset !== undefined && mr.offset !== null) {
                const key = `${mr.base.name}:${String(mr.offset)}`;
                mem.set(key, srcOp as any as IRExpression);
              }
            }
          } catch (e) {}
        }
      }
    }

    return snapshots;
  }

  /**
   * Apply every effect expression of an instruction (multi-assignment
   * instructions like arm64 ldp/stp carry several) to the state maps.
   */
  private applyAssignEffects(
    inst: IRInstruction,
    regs: Map<string, IRExpression | null>,
    mem: Map<string, IRExpression | null>,
  ): void {
    for (const e of instructionExprs(inst)) {
      if (!(e instanceof AssignExpression)) continue;
      const dst = e.dst;
      const src = e.src;
      if (dst instanceof RegisterExpression) {
        regs.set(dst.register.name, src);
        continue;
      }
      // Stores carry either a MemoryExpression or a bare IRMemoryRef dst
      const mr = dst instanceof MemoryExpression
        ? dst.memref
        : (dst instanceof IRMemoryRef ? dst : undefined);
      if (mr && mr.base && mr.offset !== undefined && mr.offset !== null) {
        const key = `${mr.base.name}:${String(mr.offset)}`;
        mem.set(key, src);
      }
    }
  }

  /**
   * Conditional moves (csel/cmov) define their target with a path-dependent
   * value, so the previous value must be killed rather than replaced by the
   * taken-side source expression.
   */
  private killConditionalDef(
    inst: IRInstruction,
    regs: Map<string, IRExpression | null>,
  ): boolean {
    if (inst.opcode !== IROpcode.Cmov) return false;
    if (inst.expr instanceof AssignExpression) {
      const dst = inst.expr.dst;
      if (dst instanceof RegisterExpression) {
        regs.set(dst.register.name, null);
      }
    }
    const dstOp = inst.operands?.[0];
    if (dstOp instanceof IRRegister) regs.set(dstOp.name, null);
    return true;
  }
}
