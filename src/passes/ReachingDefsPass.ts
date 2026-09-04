// src/passes/ReachingDefsPass.ts
// Iterative intra-procedural dataflow pass computing reaching definitions/value-tracking
// for registers and simple stack memory slots. Produces a snapshot mapping for each
// instruction address representing the incoming values (register->IRExpression, mem->IRExpression)

import {
  AssignExpression,
  BinaryOpExpression,
  ConditionalEffectExpression,
  ConditionalExpression,
  ConstantExpression,
  ConversionExpression,
  instructionExprs,
  IRBasicBlock,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  OpaqueValueExpression,
  RegisterExpression,
  UnaryOpExpression,
  UnknownEffectExpression,
} from "../ir/IR.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { Logger } from "../utils/Logger.ts";

const log = new Logger("ReachingDefs");

export type Snapshot = {
  regs: Map<string, IRExpression | null>;
  mem: Map<string, IRExpression | null>;
};

export class ReachingDefsPass {
  private callsPreserveRegisters = false;

  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  private isTrackedRegister(name: string): boolean {
    return this.arch.isGeneralPurposeRegister(name);
  }

  // Key registers by their widest canonical alias so a 64-bit definition
  // (mov x19, x0) reaches a 32-bit use of the same physical register
  // (cmp w19, 4). Sound on arm64 where a W-write zero-extends into X.
  private rk(name: string): string {
    return this.arch.canonicalRegister(name) ?? name;
  }

  analyze(fn: IRFunction): Map<number, Snapshot> {
    this.callsPreserveRegisters = fn.callsPreserveRegisters === true;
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
          this.applyCallClobbers(inst, regs);
          if (this.killConditionalDef(inst, regs)) continue;
          if (this.applyNonLinearEffects(inst, regs, mem)) continue;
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
                  if (this.isTrackedRegister(dname)) {
                    // represent srcOp as best-effort: if it's IRRegister/IRMemoryRef wrap accordingly
                    if (srcOp instanceof IRRegister) {
                      regs.set(
                        this.rk(dname),
                        new RegisterExpression(srcOp as any) as any,
                      );
                    } else if (srcOp instanceof IRMemoryRef) {
                      regs.set(
                        this.rk(dname),
                        new MemoryExpression(srcOp as any) as any,
                      );
                    } else {regs.set(
                        this.rk(dname),
                        srcOp as any as IRExpression,
                      );}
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
              } catch (e) {
                log.debug("suppressed: " + e);
              }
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
        this.applyCallClobbers(inst, regs);
        if (this.killConditionalDef(inst, regs)) continue;
        if (this.applyNonLinearEffects(inst, regs, mem)) continue;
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
              if (this.isTrackedRegister(dname)) {
                if (srcOp instanceof IRRegister) {
                  regs.set(
                    this.rk(dname),
                    new RegisterExpression(srcOp as any) as any,
                  );
                } else if (srcOp instanceof IRMemoryRef) {
                  regs.set(
                    this.rk(dname),
                    new MemoryExpression(srcOp as any) as any,
                  );
                } else regs.set(this.rk(dname), srcOp as any as IRExpression);
              }
            } else if (dstOp instanceof IRMemoryRef) {
              const mr = dstOp as IRMemoryRef;
              if (mr.base && mr.offset !== undefined && mr.offset !== null) {
                const key = `${mr.base.name}:${String(mr.offset)}`;
                mem.set(key, srcOp as any as IRExpression);
              }
            }
          } catch (e) {
            log.debug("suppressed: " + e);
          }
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
      // Freeze register values at the point of the assignment.  Keeping the
      // raw source expression makes a later overwrite retroactively change
      // the meaning of an earlier copy (x8=x0; x0=x1+N; x1=x8+N).
      const src = this.resolveKnownRegisters(e.src, regs);
      if (dst instanceof RegisterExpression) {
        regs.set(this.rk(dst.register.name), src);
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
   * Unknown effects invalidate every tracked fact. Conditional effects kill
   * every destination written by either arm, because choosing one arm during
   * dataflow would invent a deterministic reaching value.
   */
  /**
   * A call may write any register the ABI does not preserve. Without proof of
   * the callee's behavior, every caller-saved register value must die at the
   * call, including argument registers whose pre-call constants would
   * otherwise appear to survive into post-call uses (P0.4).
   *
   * Tracked stack slots are kept: they are only invalidated by explicit
   * aliasing stores today, and dropping all of them at every call would
   * discard the spilled-argument reloads this analysis exists to resolve.
   *
   * Explicit effects carried by the call instruction itself (a modeled
   * result assignment, a link-register write) are applied by the normal
   * handlers after this runs, so they survive the clobber.
   */
  private applyCallClobbers(
    inst: IRInstruction,
    regs: Map<string, IRExpression | null>,
  ): void {
    if (inst.opcode !== IROpcode.Call) return;
    if (this.callsPreserveRegisters) return;
    for (const name of regs.keys()) {
      if (!this.arch.isCalleeSavedRegister(name)) regs.set(name, null);
    }
  }

  private applyNonLinearEffects(
    inst: IRInstruction,
    regs: Map<string, IRExpression | null>,
    mem: Map<string, IRExpression | null>,
  ): boolean {
    let handled = false;
    for (const effect of instructionExprs(inst)) {
      if (effect instanceof UnknownEffectExpression) {
        this.invalidateState(regs, mem);
        handled = true;
      } else if (effect instanceof ConditionalEffectExpression) {
        this.killConditionalEffects(effect, regs, mem);
        handled = true;
      }
    }
    return handled;
  }

  private invalidateState(
    regs: Map<string, IRExpression | null>,
    mem: Map<string, IRExpression | null>,
  ): void {
    for (const name of regs.keys()) regs.set(name, null);
    for (const slot of mem.keys()) mem.set(slot, null);
  }

  private killConditionalEffects(
    conditional: ConditionalEffectExpression,
    regs: Map<string, IRExpression | null>,
    mem: Map<string, IRExpression | null>,
  ): void {
    for (
      const effect of [
        ...conditional.whenTrue,
        ...conditional.whenFalse,
      ]
    ) {
      if (effect instanceof UnknownEffectExpression) {
        this.invalidateState(regs, mem);
        continue;
      }
      if (effect instanceof ConditionalEffectExpression) {
        this.killConditionalEffects(effect, regs, mem);
        continue;
      }
      if (!(effect instanceof AssignExpression)) continue;
      const dst = effect.dst;
      if (dst instanceof RegisterExpression) {
        regs.set(this.rk(dst.register.name), null);
        continue;
      }
      const mr = dst instanceof MemoryExpression
        ? dst.memref
        : (dst instanceof IRMemoryRef ? dst : undefined);
      if (mr?.base && mr.offset !== undefined && mr.offset !== null) {
        mem.set(`${mr.base.name}:${String(mr.offset)}`, null);
      } else if (mr) {
        for (const slot of mem.keys()) mem.set(slot, null);
      }
    }
  }

  /**
   * Substitute definitions already known on entry to the instruction.
   * Values stored in `regs` are themselves frozen, so a substituted value is
   * deliberately not chased again through the current map.
   */
  private resolveKnownRegisters(
    expr: IRExpression,
    regs: Map<string, IRExpression | null>,
  ): IRExpression {
    if (expr instanceof RegisterExpression) {
      return regs.get(this.rk(expr.register.name)) ?? expr;
    }
    if (expr instanceof ConstantExpression) return expr;
    if (expr instanceof UnaryOpExpression) {
      return new UnaryOpExpression(
        expr.op,
        this.resolveKnownRegisters(expr.operand, regs),
      );
    }
    if (expr instanceof BinaryOpExpression) {
      return new BinaryOpExpression(
        expr.op,
        this.resolveKnownRegisters(expr.left, regs),
        this.resolveKnownRegisters(expr.right, regs),
      );
    }
    if (expr instanceof ConditionalExpression) {
      return new ConditionalExpression(
        this.resolveKnownRegisters(expr.condition, regs),
        this.resolveKnownRegisters(expr.whenTrue, regs),
        this.resolveKnownRegisters(expr.whenFalse, regs),
      );
    }
    if (expr instanceof ConversionExpression) {
      return new ConversionExpression(
        expr.operation,
        this.resolveKnownRegisters(expr.value, regs),
        expr.size ? this.resolveKnownRegisters(expr.size, regs) : undefined,
      );
    }
    if (expr instanceof OpaqueValueExpression) {
      return new OpaqueValueExpression(
        expr.tag,
        expr.descriptor,
        expr.operands.map((operand) =>
          this.resolveKnownRegisters(operand, regs)
        ),
        expr.payload,
      );
    }
    if (expr instanceof MemoryExpression) {
      const mr = expr.memref;
      const base = mr.base
        ? this.resolvedRegisterOperand(mr.base, regs)
        : undefined;
      const index = mr.index
        ? this.resolvedRegisterOperand(mr.index, regs)
        : undefined;
      return new MemoryExpression(
        new IRMemoryRef(
          base,
          mr.offset,
          index,
          mr.scale,
          mr.size,
          mr.typeInfo,
          mr.sizeUnit,
        ),
      );
    }
    return expr;
  }

  private resolvedRegisterOperand(
    reg: IRRegister,
    regs: Map<string, IRExpression | null>,
  ): IRRegister {
    const known = regs.get(this.rk(reg.name));
    return known instanceof RegisterExpression ? known.register : reg;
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
        regs.set(this.rk(dst.register.name), null);
      }
    }
    const dstOp = inst.operands?.[0];
    if (dstOp instanceof IRRegister) regs.set(this.rk(dstOp.name), null);
    return true;
  }
}
