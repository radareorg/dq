// src/passes/LoopRecoveryPass.ts
// Loop recovery: detect natural loops via back-edges and attach conservative
// facts for initializer, condition, and induction update when they are present.

import {
  AssignExpression,
  BinaryOpExpression,
  branchTarget,
  collectRegisterReads,
  ConditionalEffectExpression,
  expressionHasHardwareRead,
  hasFixedBaseOffset,
  instructionExprs,
  instructionHasStateBarrier,
  IRBasicBlock,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
  storeFromOperands,
  storeReference,
} from "../ir/IR.ts";
import {
  mayAlias,
  sameStorage,
  type Storage,
  storageBitWidth,
  storageOf,
} from "../ir/Storage.ts";
import { constantAdjustment } from "../ir/ConstantFolding.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { addressOperand, implicitUnitStep } from "../arch/Instructions.ts";
// Native storage or a CIL local index, including local zero.
type Counter = Storage | number;
type Dominates = (dominator: number, block: number) => boolean;

type NaturalLoop = {
  header: number;
  tail: number;
  blocks: Set<number>;
};

export type LoopInfo = NaturalLoop & {
  blockRanges: Array<{ addr: number; endAddr: number }>;
  initInst?: IRInstruction;
  condInst?: IRInstruction;
  conditionInverted?: boolean;
  iterInst?: IRInstruction;
  counter?: Counter;
  /**
   * True when the only conditional exit is at the latch and no guard branch
   * before the loop skips it: the body always runs at least once, so a
   * faithful rendering is a post-test (do/while) loop unless the pre-test
   * can be proven to hold on entry.
   */
  postTested?: boolean;
  /** A preheader branch gates entry into this latch-tested loop. */
  entryGuarded?: boolean;
  /**
   * True when the loop's exit test lives in the latch (tail) block, so the
   * body runs before the test on entry — a faithful post-test (do/while) shape.
   * Unlike `postTested` this does NOT require the absence of an entry guard: a
   * guard is a pre-header branch that gates whether the loop is reached, which
   * a preserved `if`/goto in front of the loop already expresses. Rotated loops
   * carry the test in the header, so `latchTested` is false for them.
   */
  latchTested?: boolean;
  /**
   * True when the loop's exit test lives in the header block, so the condition
   * is evaluated before the body on every iteration (including the first) — a
   * faithful pre-test (while) shape. The backedge is then an unconditional jump
   * to the header.
   */
  headerTested?: boolean;
  /**
   * The header computes temporaries that only the exit test reads (Dalvik
   * `v = it.hasNext(); if-eqz v`). The loop is still pre-tested, but the
   * synthesizer must fold those statements into the while-condition (or
   * keep them in a `while (true)` body ahead of the exit test).
   */
  headerFeedsCondition?: boolean;
  /** Header work that must run before the exit test on every visit. */
  headerHasEffects?: boolean;
  /** A header reload overwrites the apparent induction register on every visit. */
  headerReloadsIterator?: boolean;
  /** Latch reads, advances and writes this slot through a scratch register. */
  spilledCounter?: IRMemoryRef;
  /**
   * Candidates for a short-circuit pre-test. They share the primary exit
   * and have no preceding observable effect. A post-test loop must still
   * execute these branches in the body on the first iteration.
   */
  extraCondInsts?: Array<{ inst: IRInstruction; inverted: boolean }>;
  /**
   * A conditional shortcut backedge described a strict subset of this loop
   * and was absorbed into it. Such a cycle needs conservative structuring
   * when its header also performs value-producing work.
   */
  absorbedShortcutBackedge?: boolean;
  confidence: "high" | "medium" | "low";
  missingFacts: string[];
};

export class LoopRecoveryPass {
  constructor(private arch: ArchModel = ArchModel.fromRegisterProfile()) {}

  analyze(fn: IRFunction): LoopInfo[] {
    const bbByAddr = fn.basicBlocks;
    const blocks = [...bbByAddr.values()].sort((a, b) => a.addr - b.addr);

    // A back edge is an edge whose target dominates its source. Address
    // order is NOT a valid test: rotated loops (clang -O1 jumps into the
    // condition block at the bottom) have their real back edge pointing
    // FORWARD, and treating every backward jump as a back edge picks a
    // header that doesn't dominate the latch, which drags the function
    // prologue into the loop body.
    const dominates = this.computeDominators(blocks, fn.addr);
    const loopCandidates: NaturalLoop[] = [];
    for (const block of blocks) {
      // Deduplicate within each tail. A decoded branch can supply an edge
      // absent from the CFG, including a fallthrough to a lower address.
      const tail = block.addr;
      const targets = new Set<number>();
      for (const successor of block.successors) targets.add(successor.addr);
      for (const inst of block.instructions) {
        if (!inst.isJump()) continue;
        const taken = branchTarget(inst);
        if (taken !== undefined) targets.add(taken);
        if (inst.opcode === IROpcode.CJmp && inst.fail !== undefined) {
          targets.add(inst.fail);
        }
      }
      for (const header of targets) {
        if (!bbByAddr.has(header)) continue;
        if (!(dominates ? dominates(header, tail) : header <= tail)) continue;
        loopCandidates.push({
          header,
          tail,
          blocks: this.blocksFromHeader(header, block),
        });
      }
    }

    // Multiple latches can target the same header. A conditional shortcut
    // backedge may then describe only a strict subset of the complete natural
    // loop whose later unconditional latch reaches that header as well. Keep
    // the maximal candidate: structuring both would turn the shortcut into a
    // false do/while condition and strand the rest of the body outside it.
    const maximalCandidates = loopCandidates.filter((candidate, index) =>
      !loopCandidates.some((other, otherIndex) =>
        index !== otherIndex &&
        this.isShortcutBackedgeSubset(candidate, other, bbByAddr)
      )
    );

    const loops: LoopInfo[] = [];
    for (const candidate of maximalCandidates) {
      const { header, tail, blocks: loopBlocks } = candidate;
      const absorbedShortcutBackedge = loopCandidates.some((other) =>
        this.isShortcutBackedgeSubset(other, candidate, bbByAddr)
      );
      const members = blocks.filter((b) => loopBlocks.has(b.addr));
      const blockRanges = members.map(({ addr, endAddr }) => ({
        addr,
        endAddr,
      }));
      const entry = bbByAddr.get(header)!;
      const entryGuarded = this.hasEntryGuard(entry, members, dominates);
      const { condition, extraCondInsts } = this.loopConditions(
        members,
        candidate,
        entryGuarded,
        dominates,
      );
      const candidateIter = condition?.latch && condition.inst.hardwareLoopLatch
        ? undefined
        : this.findIterator(members, tail);
      // An unoptimized loop can reload a stack counter into the same
      // scratch register that an unrelated preheader assignment used.
      // No value in that register survives across the backedge.
      const first = entry.instructions[0];
      const reload = first?.expr;
      const spilledCounter = candidateIter &&
        this.spilledCounter(bbByAddr.get(tail)!, candidateIter.inst);
      const headerReloadsIterator = !!candidateIter && !!first &&
        reload instanceof AssignExpression &&
        reload.dst instanceof RegisterExpression &&
        reload.src instanceof MemoryExpression &&
        candidateIter.counter instanceof IRRegister &&
        sameStorage(candidateIter.counter, reload.dst.register, this.arch) &&
        !this.registerReads(first).has(reload.dst.register.name);
      const iter = headerReloadsIterator || spilledCounter
        ? undefined
        : candidateIter;
      let iterInst = iter?.inst;
      let counter = iter?.counter;

      let initInst = counter !== undefined
        ? this.findInitializer(entry, loopBlocks, counter)
        : undefined;

      // A counted loop replaces the entire init and step instructions by
      // one assignment each. A post-indexed load, for example, also writes
      // the value tested by the back edge. Keep all effects in place and
      // structure just the test in that case.
      if (
        (iterInst && instructionExprs(iterInst).length > 1) ||
        (initInst && instructionExprs(initInst).length > 1)
      ) {
        initInst = iterInst = undefined;
        counter = undefined;
      }

      const missingFacts = [];
      if (!initInst) missingFacts.push("init");
      if (!condition?.inst) missingFacts.push("condition");
      if (!iterInst) missingFacts.push("iteration");
      const confidence = missingFacts.length === 0
        ? "high"
        : missingFacts.length === 1
        ? "medium"
        : "low";

      const latchTested = condition?.block.addr === tail;
      // Header work must stay ahead of the test unless it can be folded
      // into the condition without changing values used elsewhere.
      const inHeader = condition?.block === entry;
      const conditionOnlyHeader = inHeader &&
        this.isConditionOnlyBlock(entry, condition.inst);
      const headerFeedsCondition = inHeader && !conditionOnlyHeader &&
        this.isConditionFeedHeader(
          entry,
          condition.inst,
          members,
          condition.exit === undefined
            ? undefined
            : bbByAddr.get(condition.exit),
        );
      const headerTested = conditionOnlyHeader || headerFeedsCondition;
      const headerHasEffects = inHeader && !latchTested && !headerTested;
      const postTested = latchTested && !entryGuarded;

      loops.push({
        header,
        tail,
        blocks: loopBlocks,
        blockRanges,
        initInst,
        condInst: condition?.inst,
        conditionInverted: condition?.inverted,
        iterInst,
        counter,
        postTested,
        entryGuarded,
        latchTested,
        headerTested,
        headerFeedsCondition: headerFeedsCondition || undefined,
        headerHasEffects: headerHasEffects || undefined,
        spilledCounter,
        headerReloadsIterator: headerReloadsIterator || undefined,
        extraCondInsts: extraCondInsts.length ? extraCondInsts : undefined,
        absorbedShortcutBackedge,
        confidence,
        missingFacts,
      });
    }

    return loops;
  }

  private isStrictSubset(left: Set<number>, right: Set<number>): boolean {
    if (left.size >= right.size) return false;
    for (const value of left) if (!right.has(value)) return false;
    return true;
  }

  private isShortcutBackedgeSubset(
    shortcut: NaturalLoop,
    complete: NaturalLoop,
    bbByAddr: Map<number, IRBasicBlock>,
  ): boolean {
    if (
      shortcut.header !== complete.header ||
      !this.isStrictSubset(shortcut.blocks, complete.blocks)
    ) {
      return false;
    }

    // The smaller natural loop is only a shortcut when its conditional tail
    // can either return to the shared header or continue through blocks that
    // belong exclusively to the complete loop. Merely sharing a header is not
    // enough: optimized native switches can have many unrelated latches.
    const tail = bbByAddr.get(shortcut.tail);
    if (!tail?.instructions.some((inst) => inst.opcode === IROpcode.CJmp)) {
      return false;
    }
    let returnsToHeader = false;
    let continuesInCompleteLoop = false;
    for (const successor of tail.successors) {
      if (successor.addr === shortcut.header) returnsToHeader = true;
      if (
        complete.blocks.has(successor.addr) &&
        !shortcut.blocks.has(successor.addr)
      ) {
        continuesInCompleteLoop = true;
      }
    }
    return returnsToHeader && continuesInCompleteLoop;
  }

  /** Classify each test once, keeping the containing block local to analysis. */
  private loopConditions(
    members: IRBasicBlock[],
    { header, tail, blocks }: NaturalLoop,
    entryGuarded: boolean,
    dominates: Dominates | undefined,
  ) {
    const tests = [];
    const barriers: number[] = [];
    for (const block of members) {
      let blocked = false;
      for (let index = 0; index < block.instructions.length; index++) {
        const inst = block.instructions[index];
        if (
          !blocked &&
          (inst.isCall() || inst.opType === "store" || inst.unlifted?.length ||
            instructionHasStateBarrier(inst) ||
            this.writesTo(inst, (dst) => !(dst instanceof IRRegister)) ||
            instructionExprs(inst).some(expressionHasHardwareRead))
        ) {
          barriers.push(block.addr);
          blocked = true;
        }
        if (inst.opcode !== IROpcode.CJmp) continue;
        const taken = branchTarget(inst);
        const fall = this.fallthroughTarget(block, inst, taken);
        const latch = block.addr === tail &&
          (taken === header || fall === header);
        const takenIn = taken !== undefined && blocks.has(taken);
        const fallIn = fall !== undefined && blocks.has(fall);
        if (!latch && takenIn === fallIn) continue;
        // A path can bypass an optional exit. Keep it in the body and
        // do not move a later test ahead of it.
        if (
          block.addr !== header && block.addr !== tail &&
          !dominates?.(block.addr, tail)
        ) {
          if (!blocked) barriers.push(block.addr);
          blocked = true;
          continue;
        }
        const inverted = latch ? taken !== header : !takenIn;
        const exit = takenIn === fallIn ? undefined : takenIn ? fall : taken;
        // A transfer can read a temporary prepared at the same address.
        // Moving the test alone would read it before the definition.
        if (block.instructions[index - 1]?.addr === inst.addr) blocked = true;
        tests.push({ inst, block, latch, inverted, exit, blocked });
      }
    }

    // Dominators of the latch form a chain. Keep instruction order within
    // a block, and still give a conditional back edge priority over breaks.
    tests.sort((a, b) => {
      if (a.block === b.block) return 0;
      return (dominates?.(a.block.addr, b.block.addr) ??
          a.block.addr === header)
        ? -1
        : 1;
    });
    const condition = tests.find((test) => test.latch) ?? tests[0];
    const extraCondInsts: NonNullable<LoopInfo["extraCondInsts"]> = [];
    if (condition?.exit === undefined || condition.inst.hardwareLoopLatch) {
      return { condition, extraCondInsts };
    }
    for (const test of tests) {
      if (test === condition) continue;
      // Only a prefix can be conjoined. Skipping a guard can expose a load.
      if (test.exit !== condition.exit || test.blocked) break;
      const { inst, block, inverted } = test;
      // A rotated test in the latch stays after the body. Elsewhere a
      // preheader guard or any effect on a path to the test keeps the break.
      if (block.addr !== tail && entryGuarded) break;
      if (block.addr !== tail && block.addr !== header && barriers.length) {
        const preceding = this.blocksFromHeader(header, block);
        preceding.delete(block.addr); // Already checked in instruction order.
        if (barriers.some((addr) => preceding.has(addr))) break;
      }
      extraCondInsts.push({ inst, inverted });
    }
    return { condition, extraCondInsts };
  }

  /** A guard controls entry only if exactly one arm can reach the header
   * before the loop exits. A diamond that rejoins before entry is not a guard. */
  private hasEntryGuard(
    header: IRBasicBlock,
    members: IRBasicBlock[],
    dominates: Dominates | undefined,
  ): boolean {
    if (!dominates) return false;
    // Stop at exits as well as members. In a nested loop a skipped arm
    // can reach the header again on the next outer iteration.
    const stop = new Set(members);
    for (const block of members) {
      for (const next of block.successors) stop.add(next);
    }
    const incoming = new Map([[header.addr, header]]);
    for (const block of incoming.values()) {
      for (const pred of block.predecessors) {
        if (!stop.has(pred)) incoming.set(pred.addr, pred);
      }
    }
    for (const block of incoming.values()) {
      if (block === header || !dominates(block.addr, header.addr)) continue;
      for (const inst of block.instructions) {
        if (inst.opcode !== IROpcode.CJmp) continue;
        const taken = branchTarget(inst);
        const fall = this.fallthroughTarget(block, inst, taken);
        if (taken === undefined || fall === undefined) continue;
        if (incoming.has(taken) !== incoming.has(fall)) return true;
      }
    }
    return false;
  }

  /**
   * Iterative dominator sets rooted at the function's actual entry.
   * Shared tails and cold blocks can have lower physical addresses.
   */
  private computeDominators(
    blocks: IRBasicBlock[],
    entry: number,
  ): Dominates | undefined {
    const indices = new Map(blocks.map((block, index) => [block.addr, index]));
    const entryIndex = indices.get(entry);
    if (entryIndex === undefined) return;
    const words = Math.ceil(blocks.length / 32);
    const lastWordMask = 0xffffffff >>> ((32 - blocks.length % 32) % 32);
    // Each row describes one block's dominators. Start non-entry rows at the
    // top of the lattice, including rows for disconnected components.
    const dominators = blocks.map((_, index) => {
      const row = new Uint32Array(words);
      if (index === entryIndex) {
        row[index >>> 5] = 1 << (index & 31);
      } else {
        row.fill(0xffffffff);
        row[words - 1] = lastWordMask;
      }
      return row;
    });
    const predecessors = blocks.map((block) => {
      const rows: Uint32Array[] = [];
      for (const pred of block.predecessors) {
        const index = indices.get(pred.addr);
        if (index !== undefined) rows.push(dominators[index]);
      }
      return rows;
    });
    let changed = true;
    while (changed) {
      changed = false;
      for (let index = 0; index < blocks.length; index++) {
        if (index === entryIndex) continue;
        const row = dominators[index];
        const preds = predecessors[index];
        const first = preds[0];
        const ownWord = index >>> 5;
        const ownBit = 1 << (index & 31);
        for (let word = 0; word < words; word++) {
          let next = first?.[word] ?? 0;
          for (let i = 1; i < preds.length; i++) next &= preds[i][word];
          if (word === ownWord) next |= ownBit;
          next >>>= 0;
          if (next === row[word]) continue;
          row[word] = next;
          changed = true;
        }
      }
    }
    return (dominator, block) => {
      const bit = indices.get(dominator);
      const row = indices.get(block);
      return bit !== undefined && row !== undefined &&
        (dominators[row][bit >>> 5] & (1 << (bit & 31))) !== 0;
    };
  }

  /** All paths from the header to a block in this iteration. Stopping at
   * the header excludes the preheader and previous iterations. For the
   * latch this is the natural loop, including a one-block self-loop. */
  private blocksFromHeader(header: number, end: IRBasicBlock): Set<number> {
    const out = new Set([header, end.addr]);
    const work = end.addr === header ? [] : [end];

    while (work.length > 0) {
      const block = work.pop()!;
      for (const pred of block.predecessors) {
        if (out.has(pred.addr)) continue;
        out.add(pred.addr);
        work.push(pred);
      }
    }

    return out;
  }

  /**
   * True when `block` holds nothing but the exit test: the conditional branch,
   * its compare, and no-ops. A value-defining instruction (load, arithmetic,
   * call, store) means the test depends on work that must run each iteration
   * before the condition — not a clean pre-test header.
   */
  private isConditionOnlyBlock(
    block: IRBasicBlock,
    condInst: IRInstruction,
  ): boolean {
    for (const inst of block.instructions) {
      if (inst === condInst) continue;
      if (inst.opcode === IROpcode.Cmp || inst.opcode === IROpcode.Nop) {
        continue;
      }
      // The branch already contains the expression built by these producers.
      if (condInst.sourceCondition && inst.sourceStatement === null) continue;
      return false;
    }
    return true;
  }

  /**
   * A header whose only value-producing work feeds its own exit test: every
   * register it defines is read by the test (or by a later header
   * instruction) and by nothing else in the loop or at the exit. Such work is
   * part of the source condition (`while (it.hasNext())`), not body work.
   */
  private isConditionFeedHeader(
    block: IRBasicBlock,
    condInst: IRInstruction,
    members: IRBasicBlock[],
    exit: IRBasicBlock | undefined,
  ): boolean {
    const condIdx = block.instructions.indexOf(condInst);
    if (condIdx < 0 || condIdx !== block.instructions.length - 1) return false;
    const defined: string[] = [];
    let sawCall = false;
    for (let i = 0; i < condIdx; i++) {
      const inst = block.instructions[i];
      if (inst.opcode === IROpcode.Nop) continue;
      if (inst.opcode === IROpcode.Call) {
        sawCall = true;
        continue;
      }
      if (inst.isJump() || inst.isReturn()) return false;
      const expr = inst.expr;
      if (
        !(expr instanceof AssignExpression) ||
        !(expr.dst instanceof RegisterExpression)
      ) return false;
      defined.push(expr.dst.register.name);
    }
    if (defined.length === 0 && !sawCall) return false;

    for (const name of defined) {
      let consumed = this.registerReads(condInst).has(name);
      for (let i = 0; i < condIdx && !consumed; i++) {
        const inst = block.instructions[i];
        if (this.registerReads(inst).has(name)) consumed = true;
      }
      if (!consumed) return false;
      if (exit && this.readsBeforeWrite(exit, name)) return false;
      for (const other of members) {
        if (other !== block && this.readsBeforeWrite(other, name)) return false;
      }
    }
    return true;
  }

  private readsBeforeWrite(block: IRBasicBlock, name: string): boolean {
    for (const inst of block.instructions) {
      if (this.registerReads(inst).has(name)) return true;
      const expr = inst.expr;
      if (
        expr instanceof AssignExpression &&
        expr.dst instanceof RegisterExpression &&
        expr.dst.register.name === name
      ) return false;
    }
    return false;
  }

  /** Names of every register an instruction reads (operands and effects). */
  private registerReads(inst: IRInstruction): Set<string> {
    const reads = new Set<string>();
    collectRegisterReads(inst, reads);
    if (inst.opcode === IROpcode.CJmp) {
      for (const operand of inst.operands) {
        if (operand instanceof IRRegister) reads.add(operand.name);
      }
    }
    return reads;
  }

  private findInitializer(
    header: IRBasicBlock,
    loopBlocks: Set<number>,
    counter: Counter,
  ): IRInstruction | undefined {
    // Follow the unique entry path. Address order can include unrelated
    // blocks or put a rotated loop's preheader after its body.
    let preds = [...header.predecessors].filter((p) => !loopBlocks.has(p.addr));
    const seen = new Set(loopBlocks);
    while (preds.length === 1) {
      const [block] = preds;
      if (seen.has(block.addr)) return;
      seen.add(block.addr);
      for (let i = block.instructions.length - 1; i >= 0; i--) {
        const inst = block.instructions[i];
        if (typeof counter === "number") {
          if (inst.stackLocalWrite?.index === counter) return inst;
          continue;
        }
        if (!this.clobbers(inst, counter)) continue;
        // A guarded write can invalidate an initializer, never supply it.
        if (!(inst.expr instanceof AssignExpression)) return;
        const dst = this.destination(inst);
        return dst && sameStorage(dst, counter, this.arch) ? inst : undefined;
      }
      preds = [...block.predecessors];
    }
  }

  /** A possible write stops a search. Only an exact, unconditional write
   * can provide the value at the use. */
  private clobbers(inst: IRInstruction, target: Storage): boolean {
    if (
      inst.isReturn() || inst.unlifted?.length ||
      instructionHasStateBarrier(inst)
    ) return true;
    if (inst.isCall()) {
      return target instanceof IRMemoryRef ||
        !this.arch.isPreservedByCall(inst, target.name);
    }
    return this.writesTo(inst, (dst) => {
      if (!dst || mayAlias(dst, target, this.arch)) return true;
      return target instanceof IRMemoryRef && dst instanceof IRRegister &&
        [target.base, target.index].some((reg) =>
          reg && mayAlias(dst, reg, this.arch)
        );
    });
  }

  /** Check every possible destination, including stores before writeback. */
  private writesTo(
    inst: IRInstruction,
    changed: (dst?: Storage) => boolean,
  ): boolean {
    const writes = (effect: IRExpression): boolean => {
      if (effect instanceof ConditionalEffectExpression) {
        return effect.whenTrue.some(writes) || effect.whenFalse.some(writes);
      }
      return effect instanceof AssignExpression &&
        changed(storeReference(inst, effect) ?? storageOf(effect.dst));
    };
    const effects = instructionExprs(inst);
    if (effects.length) return effects.some(writes);
    const store = storeFromOperands(inst);
    if (store) return writes(store);
    return inst.opcode === IROpcode.Assign &&
      changed(storageOf(inst.operands[0]));
  }

  // A load / update / spill in the latch advances the slot. The register
  // is scratch and may independently hold every predicate in the header.
  private spilledCounter(tail: IRBasicBlock, step: IRInstruction) {
    const ops = tail.instructions, i = ops.indexOf(step);
    if (i <= 0 || i + 1 >= ops.length) return;
    const load = ops[i - 1].expr, store = ops[i + 1].expr;
    if (
      !(load instanceof AssignExpression && store instanceof AssignExpression &&
        load.dst instanceof RegisterExpression &&
        load.src instanceof MemoryExpression &&
        store.src instanceof RegisterExpression &&
        step.expr instanceof AssignExpression &&
        step.expr.dst instanceof RegisterExpression)
    ) return;
    const base = constantAdjustment(step.expr.src)?.base;
    if (
      !(base instanceof RegisterExpression) ||
      base.register.name !== step.expr.dst.register.name ||
      ops.slice(i - 1, i + 2).some((op) =>
        op.unlifted?.length || instructionExprs(op).length !== 1 ||
        op.opcode === IROpcode.Cmov
      )
    ) return;
    const slot = load.src.memref,
      other = storageOf(store.dst),
      reg = step.expr.dst.register;
    if (
      !hasFixedBaseOffset(slot) || !this.arch.isStackBase(slot.base.name) ||
      !(other instanceof IRMemoryRef) || !sameStorage(slot, other, this.arch) ||
      storageBitWidth(slot) !== reg.size ||
      storageBitWidth(other) !== reg.size ||
      !this.arch.registerWriteCovers(load.dst.register.name, reg.name) ||
      store.src.register.name !== reg.name
    ) return;
    return slot;
  }

  private findIterator(
    members: IRBasicBlock[],
    tail: number,
  ): { inst: IRInstruction; counter: Counter } | undefined {
    const loopOrdered = members.slice().sort((a, b) => {
      if (a.addr === tail) return -1;
      if (b.addr === tail) return 1;
      return b.addr - a.addr;
    });

    for (const block of loopOrdered) {
      for (let i = block.instructions.length - 1; i >= 0; i--) {
        const inst = block.instructions[i];
        const counter = this.selfUpdate(inst, block.instructions, i);
        if (counter !== undefined) return { inst, counter };
      }
    }
    return undefined;
  }

  private selfUpdate(
    inst: IRInstruction,
    blockInsts: IRInstruction[],
    idx: number,
  ): Counter | undefined {
    const local = inst.stackLocalWrite;
    if (local !== undefined) return local?.selfUpdate ? local.index : undefined;

    const step = inst.expr instanceof AssignExpression
      ? constantAdjustment(inst.expr.src)
      : undefined;
    if (!step && !implicitUnitStep(inst)) return;
    const dst = this.destination(inst);
    if (
      !dst || dst instanceof IRRegister && this.arch.isProgramCounter(dst.name)
    ) return;
    if (
      step &&
      (step.offset === 0 || !this.expressionReadsLocation(step.base, dst))
    ) return;

    // Compare the actual load and store before resolving their address.
    // A register increment after an address calculation updates the register.
    if (!(dst instanceof IRMemoryRef) || !hasFixedBaseOffset(dst)) return dst;
    return this.resolveAddress(dst, blockInsts, idx);
  }

  private expressionReadsLocation(expr: IRExpression, dst: Storage): boolean {
    if (expr instanceof BinaryOpExpression) {
      return this.expressionReadsLocation(expr.left, dst) ||
        this.expressionReadsLocation(expr.right, dst);
    }
    const read = storageOf(expr);
    return !!read && sameStorage(read, dst, this.arch);
  }

  private destination(inst: IRInstruction): Storage | undefined {
    if (
      inst.isJump() || inst.isReturn() || inst.isCall() ||
      inst.unlifted?.length ||
      inst.expr && !(inst.expr instanceof AssignExpression) ||
      instructionHasStateBarrier(inst)
    ) return;
    let dst = inst.expr instanceof AssignExpression
      ? storeReference(inst, inst.expr) ?? storageOf(inst.expr.dst)
      : undefined;
    // An empty lifted address can still have a decoded destination.
    if (
      dst instanceof IRMemoryRef && !dst.base && !dst.index && dst.offset === 0
    ) dst = undefined;
    return dst ?? storageOf(inst.operands[0]);
  }

  /** Trace same-width copies and fixed address additions in the update block.
   * Substituting a load would confuse the contents of a slot with its address. */
  private resolveAddress(
    ref: IRMemoryRef & { base: IRRegister },
    insts: IRInstruction[],
    before: number,
  ): IRMemoryRef | undefined {
    let { base, offset } = ref;
    let first = before;
    for (let i = before - 1; i >= 0; i--) {
      const inst = insts[i];
      if (!this.clobbers(inst, base)) continue;
      if (instructionExprs(inst).length > 1) return;
      const dst = this.destination(inst);
      if (!dst || !sameStorage(dst, base, this.arch)) return;
      const address = addressOperand(inst) ?? this.addressSource(inst);
      if (
        !address || !hasFixedBaseOffset(address) ||
        address.base.size !== base.size ||
        address.address.bits !== ref.address.bits ||
        address.address.unit !== ref.address.unit || address.address.absolute ||
        this.arch.isProgramCounter(address.base.name)
      ) return;
      offset += address.offset;
      if (!Number.isSafeInteger(offset)) return;
      base = address.base;
      first = i;
    }
    if (first === before) return ref;
    // The computed pointer can survive a later change to its base. In that
    // case the current base no longer denotes the original address.
    for (let i = first; i < before; i++) {
      if (this.clobbers(insts[i], base)) return;
    }
    return Object.assign(new IRMemoryRef(), ref, { base, offset });
  }

  private addressSource(inst: IRInstruction): IRMemoryRef | undefined {
    if (!(inst.expr instanceof AssignExpression)) {
      const [, src] = inst.operands;
      return src instanceof IRRegister && inst.opcode === IROpcode.Assign &&
          !inst.opType && inst.operands.length === 2
        ? new IRMemoryRef(src)
        : undefined;
    }
    const src = inst.expr.src;
    if (src instanceof RegisterExpression) return new IRMemoryRef(src.register);
    const step = constantAdjustment(src);
    if (step?.offset !== undefined && step.base instanceof RegisterExpression) {
      return new IRMemoryRef(step.base.register, step.offset);
    }
  }

  private fallthroughTarget(
    block: IRBasicBlock,
    inst: IRInstruction,
    taken: number | undefined,
  ): number | undefined {
    if (Number.isFinite(inst.fail)) return inst.fail;
    for (const successor of block.successors) {
      if (successor.addr !== taken) return successor.addr;
    }
  }
}
