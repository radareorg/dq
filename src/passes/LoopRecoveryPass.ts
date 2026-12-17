// src/passes/LoopRecoveryPass.ts
// Loop recovery: detect natural loops via back-edges and attach conservative
// facts for initializer, condition, and induction update when they are present.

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
} from "../ir/IR.ts";
import { isLeaMnemonic } from "../arch/Instructions.ts";
import { Logger } from "../utils/Logger.ts";

const log = new Logger("LoopRecovery");

export type LoopInfo = {
  header: number;
  tail: number;
  blocks: Set<number>;
  blockRanges: Array<{ addr: number; endAddr: number }>;
  initInst?: IRInstruction;
  condInst?: IRInstruction;
  conditionInverted?: boolean;
  iterInst?: IRInstruction;
  initLocationKey?: string;
  iterLocationKey?: string;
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
  /**
   * Additional exit branches that are part of the loop condition: they
   * leave to the SAME exit target as condInst and no call or store runs
   * before them, so `cond1 && cond2` is a faithful conjunction (e.g.
   * `i < argc && cmd[i]` compiled as a latch counter test plus a header
   * byte test).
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
  analyze(fn: IRFunction): LoopInfo[] {
    const blocks: IRBasicBlock[] = Array.from(fn.basicBlocks.values()).sort((
      a: IRBasicBlock,
      b: IRBasicBlock,
    ) => a.addr - b.addr);
    const bbByAddr = new Map<number, IRBasicBlock>();
    for (const b of blocks) bbByAddr.set(b.addr, b);

    // A back edge is an edge whose target dominates its source. Address
    // order is NOT a valid test: rotated loops (clang -O1 jumps into the
    // condition block at the bottom) have their real back edge pointing
    // FORWARD, and treating every backward jump as a back edge picks a
    // header that doesn't dominate the latch, which drags the function
    // prologue into the loop body.
    const dominates = this.computeDominators(blocks, fn.addr);
    const backEdges: Array<{ header: number; tail: number }> = [];
    const seenBackEdges = new Set<string>();
    const addBackEdge = (header: number, tail: number): void => {
      const key = `${header}:${tail}`;
      if (seenBackEdges.has(key)) return;
      seenBackEdges.add(key);
      backEdges.push({ header, tail });
    };
    const candidates: Array<{ from: number; to: number }> = [];
    for (const b of blocks) {
      for (const s of b.successors) {
        candidates.push({ from: b.addr, to: s.addr });
      }
      // also scan instructions for jumps the CFG may have missed
      for (const inst of b.instructions) {
        if (
          (inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp) &&
          inst.operands && inst.operands.length > 0
        ) {
          const op0 = inst.operands[0] as any;
          try {
            if (op0 && op0.value !== undefined) {
              const target = Number(op0.value);
              if (bbByAddr.has(target)) {
                candidates.push({ from: b.addr, to: target });
              }
            }
          } catch (e) {
            log.debug("suppressed: " + e);
          }
        }
      }
    }
    for (const edge of candidates) {
      if (dominates?.(edge.to, edge.from)) {
        addBackEdge(edge.to, edge.from);
      } else if (!dominates && edge.to <= edge.from) {
        // No dominator info (no entry block found): old address heuristic.
        addBackEdge(edge.to, edge.from);
      }
    }

    // Multiple latches can target the same header. A conditional shortcut
    // backedge may then describe only a strict subset of the complete natural
    // loop whose later unconditional latch reaches that header as well. Keep
    // the maximal candidate: structuring both would turn the shortcut into a
    // false do/while condition and strand the rest of the body outside it.
    const loopCandidates = backEdges.map(({ header, tail }) => ({
      header,
      tail,
      blocks: this.naturalLoopBlocks(bbByAddr, header, tail),
    }));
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
      const blockRanges = blocks
        .filter((b: IRBasicBlock) => loopBlocks.has(b.addr))
        .map((b: IRBasicBlock) => ({ addr: b.addr, endAddr: b.endAddr }));

      const conditionExit = this.findLoopCondition(blocks, loopBlocks);
      const latchCondition = this.findLatchCondition(blocks, header, tail);
      const candidateIter = latchCondition?.inst.hardwareLoopLatch
        ? undefined
        : this.findIterator(blocks, loopBlocks, tail);
      // An unoptimized loop can reload a stack counter into the same
      // scratch register that an unrelated preheader assignment used.
      // No value in that register survives across the backedge.
      const first = bbByAddr.get(header)?.instructions[0];
      const reload = first?.expr;
      const headerReloadsIterator = !!candidateIter && !!first &&
        reload instanceof AssignExpression &&
        reload.dst instanceof RegisterExpression &&
        reload.src instanceof MemoryExpression &&
        candidateIter.key === "reg:" + reload.dst.register.name &&
        !this.registerReads(first).has(reload.dst.register.name);
      const iter = headerReloadsIterator ? undefined : candidateIter;
      let iterInst = iter?.inst;
      let iterKey = iter?.key;
      // A conditional backedge is the loop's continue test regardless of
      // whether an induction variable was recovered. The first other edge
      // leaving the natural-loop region may be an early `break`; using it as
      // the loop header changes both the condition and statement order.
      const condition = latchCondition ?? conditionExit;

      // find initInst before header in flattened instruction list
      let initInst: IRInstruction | undefined;
      let initKey: string | undefined;
      if (iterKey) {
        // flatten instrs
        const allInsts: IRInstruction[] = [];
        for (const b of blocks) {
          for (const i of b.instructions) allInsts.push(i);
        }
        // find the first instruction inside the loop region; in a rotated
        // loop the latch sits at a LOWER address than the header, so use
        // the block-range extent rather than [header, tail]
        const loopStart = Math.min(...blockRanges.map((r) => r.addr));
        const loopEnd = Math.max(...blockRanges.map((r) => r.endAddr));
        const idxHeader = allInsts.findIndex((i) =>
          i.addr >= loopStart && i.addr < loopEnd
        );
        if (idxHeader >= 0) {
          for (let j = idxHeader - 1; j >= 0; j--) {
            const inst = allInsts[j];
            // A branch is never an initializer, but its lifted expression
            // is a pc-assign whose operand[0] matches the tested register
            // (cbz/cbnz), which instructionDstKey would misread.
            if (
              inst.opcode === IROpcode.Jmp || inst.opcode === IROpcode.CJmp ||
              inst.opcode === IROpcode.Call || inst.opcode === IROpcode.Ret
            ) {
              continue;
            }
            if (inst.expr instanceof AssignExpression) {
              const key = this.instructionDstKey(inst);
              if (key === iterKey || this.sameMemoryLocation(key, iterKey)) {
                initInst = inst;
                initKey = key;
                break;
              }
            }
          }
        }
      }

      // A counted loop replaces the entire init and step instructions by
      // one assignment each. A post-indexed load, for example, also writes
      // the value tested by the back edge. Keep all effects in place and
      // structure just the test in that case.
      if (
        (iterInst && instructionExprs(iterInst).length > 1) ||
        (initInst && instructionExprs(initInst).length > 1)
      ) {
        initInst = iterInst = undefined;
        initKey = iterKey = undefined;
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

      const latchTested = !!condition?.inst &&
        blocks.some(
          (b) => b.addr === tail && b.instructions.includes(condition.inst),
        );
      // Header-tested only counts when the header block is JUST the exit test:
      // any value-defining instruction there (`x = *p; if (!x) ...`) belongs to
      // the condition and would be wrongly placed after it in a while body, so
      // such loops are left unrecovered rather than mis-rendered.
      const conditionOnlyHeader = !!condition?.inst &&
        this.isConditionOnlyBlock(blocks, header, condition.inst);
      const headerFeedsCondition = !conditionOnlyHeader &&
        !!condition?.inst &&
        this.isConditionFeedHeader(blocks, loopBlocks, header, condition.inst);
      const headerHasEffects = !latchTested && !conditionOnlyHeader &&
        !headerFeedsCondition &&
        !!condition?.inst && blocks.some((block) =>
          block.addr === header && block.instructions.includes(condition.inst)
        );
      const headerTested = conditionOnlyHeader || headerFeedsCondition;
      const entryGuarded = this.hasEntryGuard(
        blocks,
        loopBlocks,
        header,
        blockRanges,
      );
      const postTested = latchTested && !entryGuarded;

      const extraCondInsts = condition?.inst.hardwareLoopLatch
        ? []
        : this.findConjoinedExitConditions(
          blocks,
          loopBlocks,
          tail,
          condition,
          entryGuarded,
        );

      loops.push({
        header,
        tail,
        blocks: loopBlocks,
        blockRanges,
        initInst,
        condInst: condition?.inst,
        conditionInverted: condition?.inverted,
        iterInst,
        initLocationKey: initKey,
        iterLocationKey: iterKey,
        postTested,
        entryGuarded,
        latchTested,
        headerTested,
        headerFeedsCondition: headerFeedsCondition || undefined,
        headerHasEffects: headerHasEffects || undefined,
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
    shortcut: { header: number; tail: number; blocks: Set<number> },
    complete: { header: number; tail: number; blocks: Set<number> },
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

  /**
   * Further single-exit branches that belong to the loop condition. A
   * branch qualifies when it leaves to the SAME target as the primary
   * condition and is provably evaluated before any side effect: either it
   * sits in the latch block with only pure updates before it (the rotated
   * main test), or no call/store exists at a lower address in the loop
   * (a header-region test like `cmd[i] == 0`). Their stay-in-loop
   * conditions conjoin with the primary as `&&`.
   */
  private findConjoinedExitConditions(
    blocks: IRBasicBlock[],
    loopBlocks: Set<number>,
    tail: number,
    primary: { inst: IRInstruction; inverted: boolean } | undefined,
    entryGuarded = false,
  ): Array<{ inst: IRInstruction; inverted: boolean }> {
    if (!primary) return [];
    const primaryExit = this.exitTargetOf(primary.inst, blocks, loopBlocks);
    if (primaryExit === undefined) return [];

    const impureAddrs: number[] = [];
    for (const block of blocks) {
      if (!loopBlocks.has(block.addr)) continue;
      for (const inst of block.instructions) {
        if (
          inst.opcode === IROpcode.Call ||
          (inst as any).opType === "store" ||
          (inst.expr instanceof AssignExpression &&
            inst.expr.dst instanceof MemoryExpression)
        ) {
          impureAddrs.push(inst.addr);
        }
      }
    }

    const out: Array<{ inst: IRInstruction; inverted: boolean }> = [];
    for (const block of blocks) {
      if (!loopBlocks.has(block.addr)) continue;
      // A preserved preheader guard already performs the latch test before
      // the first iteration. Other exits in the body have not run yet and
      // therefore remain structured `break` statements; conjoining them into
      // a pre-test would read body-produced values before their definitions.
      if (entryGuarded && block.addr !== tail) continue;
      for (const inst of block.instructions) {
        if (inst.opcode !== IROpcode.CJmp || inst === primary.inst) continue;
        const trueTarget = this.branchTarget(inst);
        const falseTarget = this.fallthroughTarget(block, inst);
        const trueInLoop = trueTarget !== undefined &&
          this.targetInLoop(trueTarget, loopBlocks);
        const falseInLoop = falseTarget !== undefined &&
          this.targetInLoop(falseTarget, loopBlocks);
        if (trueInLoop === falseInLoop) continue;
        const exitTarget = trueInLoop ? falseTarget : trueTarget;
        if (exitTarget !== primaryExit) continue;

        const pure = block.addr === tail
          ? !impureAddrs.some((a) => a >= block.addr && a < inst.addr)
          : !impureAddrs.some((a) => a < inst.addr);
        if (!pure) continue;

        out.push({ inst, inverted: !trueInLoop && falseInLoop });
      }
    }
    return out;
  }

  private exitTargetOf(
    inst: IRInstruction,
    blocks: IRBasicBlock[],
    loopBlocks: Set<number>,
  ): number | undefined {
    const block = blocks.find((b) => b.instructions.includes(inst));
    if (!block) return undefined;
    const trueTarget = this.branchTarget(inst);
    const falseTarget = this.fallthroughTarget(block, inst);
    for (const target of [trueTarget, falseTarget]) {
      if (target !== undefined && !this.targetInLoop(target, loopBlocks)) {
        return target;
      }
    }
    return undefined;
  }

  /**
   * True when a conditional branch before the loop entry can skip past the
   * loop entirely (a rotated-loop guard): one edge lands beyond the loop's
   * last block while the other leads into it.
   */
  private hasEntryGuard(
    blocks: IRBasicBlock[],
    loopBlocks: Set<number>,
    header: number,
    blockRanges: Array<{ addr: number; endAddr: number }>,
  ): boolean {
    const loopEnd = blockRanges.reduce(
      (end, r) => Math.max(end, r.endAddr),
      header,
    );
    for (const b of blocks) {
      if (loopBlocks.has(b.addr) || b.addr >= header) continue;
      for (const inst of b.instructions) {
        if (inst.opcode !== IROpcode.CJmp) continue;
        const taken = this.branchTarget(inst);
        const fall = this.fallthroughTarget(b, inst);
        if (taken === undefined || fall === undefined) continue;
        const skips = (addr: number) => addr >= loopEnd;
        const leadsIn = (addr: number) => addr <= header;
        if (
          (skips(taken) && leadsIn(fall)) || (skips(fall) && leadsIn(taken))
        ) {
          return true;
        }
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
  ): ((dominator: number, block: number) => boolean) | undefined {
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

  private naturalLoopBlocks(
    bbByAddr: Map<number, IRBasicBlock>,
    header: number,
    tail: number,
  ): Set<number> {
    const out = new Set<number>([header, tail]);
    // Never expand backwards from the header: for a self-loop (tail ===
    // header) the loop is just the header block, and its other predecessors
    // (e.g. the preheader) are outside the loop.
    const work = tail !== header
      ? [bbByAddr.get(tail)].filter((b): b is IRBasicBlock => !!b)
      : [];

    while (work.length > 0) {
      const block = work.pop()!;
      for (const pred of block.predecessors as Set<IRBasicBlock>) {
        if (out.has(pred.addr)) continue;
        out.add(pred.addr);
        if (pred.addr !== header) work.push(pred);
      }
    }

    return out;
  }

  private findLoopCondition(
    blocks: IRBasicBlock[],
    loopBlocks: Set<number>,
  ): { inst: IRInstruction; inverted: boolean } | undefined {
    for (const block of blocks) {
      if (!loopBlocks.has(block.addr)) continue;
      for (const inst of block.instructions) {
        if (inst.opcode !== IROpcode.CJmp) continue;

        const trueTarget = this.branchTarget(inst);
        const falseTarget = this.fallthroughTarget(block, inst);
        const trueInLoop = trueTarget !== undefined &&
          this.targetInLoop(trueTarget, loopBlocks);
        const falseInLoop = falseTarget !== undefined &&
          this.targetInLoop(falseTarget, loopBlocks);

        if (trueInLoop === falseInLoop) continue;
        return { inst, inverted: !trueInLoop && falseInLoop };
      }
    }
    return undefined;
  }

  /**
   * The backedge (continue) test in the latch block: the conditional jump whose
   * taken/fall edge re-enters the loop header. A do/while loops WHILE this
   * condition holds, so its inst is the faithful exit test for a bare loop —
   * distinct from findLoopCondition, which returns the first side-exit break.
   */
  private findLatchCondition(
    blocks: IRBasicBlock[],
    header: number,
    tail: number,
  ): { inst: IRInstruction; inverted: boolean } | undefined {
    const tailBlock = blocks.find((b) => b.addr === tail);
    if (!tailBlock) return undefined;
    for (const inst of tailBlock.instructions) {
      if (inst.opcode !== IROpcode.CJmp) continue;
      const trueTarget = this.branchTarget(inst);
      const falseTarget = this.fallthroughTarget(tailBlock, inst);
      // `inverted: false` means the condition as written is the continue
      // condition (branch back to the header when true).
      if (trueTarget === header) return { inst, inverted: false };
      if (falseTarget === header) return { inst, inverted: true };
    }
    return undefined;
  }

  /**
   * True when `block` holds nothing but the exit test: the conditional branch,
   * its compare, and no-ops. A value-defining instruction (load, arithmetic,
   * call, store) means the test depends on work that must run each iteration
   * before the condition — not a clean pre-test header.
   */
  private isConditionOnlyBlock(
    blocks: IRBasicBlock[],
    addr: number,
    condInst: IRInstruction,
  ): boolean {
    const block = blocks.find((b) => b.addr === addr);
    if (!block || !block.instructions.includes(condInst)) return false;
    const cilCondition = (condInst as any).cilCondition;
    for (const inst of block.instructions) {
      if (inst === condInst) continue;
      if (inst.opcode === IROpcode.Cmp || inst.opcode === IROpcode.Nop) {
        continue;
      }
      // Managed pre-test loops evaluate their condition through explicit CIL
      // stack producers (`ldloca; call MoveNext; brtrue`). CilStackRecovery
      // marks those producers as consumed and attaches the complete source
      // expression to the branch, so they are condition-only work rather than
      // body side effects.
      if (cilCondition && (inst as any).cilSkip === true) continue;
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
    blocks: IRBasicBlock[],
    loopBlocks: Set<number>,
    header: number,
    condInst: IRInstruction,
  ): boolean {
    const block = blocks.find((b) => b.addr === header);
    if (!block) return false;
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

    const exitTargets = [
      this.branchTarget(condInst),
      this.fallthroughTarget(block, condInst),
    ].filter((target): target is number =>
      target !== undefined && !loopBlocks.has(target)
    );
    for (const name of defined) {
      let consumed = this.registerReads(condInst).has(name);
      for (let i = 0; i < condIdx && !consumed; i++) {
        const inst = block.instructions[i];
        if (this.registerReads(inst).has(name)) consumed = true;
      }
      if (!consumed) return false;
      for (const other of blocks) {
        if (other === block) continue;
        const relevant = loopBlocks.has(other.addr) ||
          exitTargets.includes(other.addr);
        if (relevant && this.readsBeforeWrite(other, name)) return false;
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
    const visit = (expr: IRExpression | undefined): void => {
      if (!expr) return;
      if (expr instanceof RegisterExpression) {
        reads.add(expr.register.name);
      } else if (expr instanceof AssignExpression) {
        visit(expr.src);
        if (!(expr.dst instanceof RegisterExpression)) visit(expr.dst);
      } else if (expr instanceof BinaryOpExpression) {
        visit(expr.left);
        visit(expr.right);
      } else if (expr instanceof UnaryOpExpression) {
        visit(expr.operand);
      } else if (expr instanceof ConditionalEffectExpression) {
        visit(expr.condition);
        for (const effect of [...expr.whenTrue, ...expr.whenFalse]) {
          visit(effect);
        }
      } else if (expr instanceof ConditionalExpression) {
        visit(expr.condition);
        visit(expr.whenTrue);
        visit(expr.whenFalse);
      } else if (expr instanceof ConversionExpression) {
        visit(expr.value);
      } else if (expr instanceof OpaqueValueExpression) {
        for (const operand of expr.operands) visit(operand);
      } else if (expr instanceof MemoryExpression) {
        if (expr.memref.base) reads.add(expr.memref.base.name);
        if (expr.memref.index) reads.add(expr.memref.index.name);
      }
    };
    for (const expr of instructionExprs(inst)) visit(expr);
    if (inst.opcode === IROpcode.CJmp) {
      for (const operand of inst.operands) {
        if (operand instanceof IRRegister) reads.add(operand.name);
      }
    }
    return reads;
  }

  private findIterator(
    blocks: IRBasicBlock[],
    loopBlocks: Set<number>,
    tail: number,
  ): { inst: IRInstruction; key: string } | undefined {
    const loopOrdered = blocks
      .filter((b) => loopBlocks.has(b.addr))
      .sort((a, b) => {
        if (a.addr === tail) return -1;
        if (b.addr === tail) return 1;
        return b.addr - a.addr;
      });

    for (const block of loopOrdered) {
      for (let i = block.instructions.length - 1; i >= 0; i--) {
        const inst = block.instructions[i];
        const key = this.selfUpdateKey(inst, block.instructions, i);
        if (key) return { inst, key };
      }
    }
    return undefined;
  }

  private selfUpdateKey(
    inst: IRInstruction,
    blockInsts: IRInstruction[],
    idx: number,
  ): string | undefined {
    const cilLocal = this.cilStoredLocal(inst);
    if (cilLocal !== undefined) {
      const prior = blockInsts.slice(Math.max(0, idx - 5), idx)
        .filter((candidate) => !/^nop\b/i.test(this.disasm(candidate)));
      const arithmetic = prior.some((candidate) =>
        /^(?:add|sub)\b/i.test(this.disasm(candidate))
      );
      const readsSelf = prior.some((candidate) =>
        this.cilLoadedLocal(candidate) === cilLocal
      );
      return arithmetic && readsSelf ? `cil-local:${cilLocal}` : undefined;
    }

    // ESIL for CIL models evaluation-stack traffic through sp. Those updates
    // are interpreter mechanics, never source induction variables.
    if ((inst as any).cilInstruction === true) return undefined;

    const mnemonic = String((inst as any).mnemonic || "").toLowerCase();
    if (mnemonic === "inc" || mnemonic === "dec") {
      return this.instructionDstKey(inst, blockInsts, idx);
    }

    if (!(inst.expr instanceof AssignExpression)) return undefined;
    const dstKey = this.instructionDstKey(inst, blockInsts, idx);
    if (!dstKey || dstKey === "reg:pc") return undefined;
    const src = inst.expr.src;
    if (!(src instanceof BinaryOpExpression)) return undefined;

    const leftSelf = this.expressionReadsLocation(src.left, dstKey);
    const rightSelf = this.expressionReadsLocation(src.right, dstKey);
    const leftConst = src.left instanceof ConstantExpression;
    const rightConst = src.right instanceof ConstantExpression;

    if (
      src.op === "+" && ((leftSelf && rightConst) || (rightSelf && leftConst))
    ) {
      return dstKey;
    }
    if (src.op === "-" && leftSelf && rightConst) return dstKey;
    return undefined;
  }

  private expressionReadsLocation(expr: unknown, key: string): boolean {
    if (this.locationKey(expr) === key) return true;
    if (expr instanceof BinaryOpExpression) {
      return this.expressionReadsLocation(expr.left, key) ||
        this.expressionReadsLocation(expr.right, key);
    }
    return false;
  }

  private instructionDstKey(
    inst: IRInstruction,
    blockInsts?: IRInstruction[],
    idx?: number,
  ): string | undefined {
    const cilLocal = this.cilStoredLocal(inst);
    if (cilLocal !== undefined) return `cil-local:${cilLocal}`;
    if (inst.expr instanceof AssignExpression) {
      const exprKey = this.locationKey(inst.expr.dst, blockInsts, idx);
      if (exprKey && exprKey !== "mem::0") return exprKey;
    }
    const operandKey = this.locationKey(
      inst.operands?.[0],
      blockInsts,
      idx,
    );
    if (operandKey) return operandKey;

    if (inst.expr instanceof AssignExpression) {
      const exprKey = this.locationKey(inst.expr.dst, blockInsts, idx);
      if (exprKey && exprKey !== "mem::0") return exprKey;
      return this.memoryTextLocation(inst);
    }
    return this.memoryTextLocation(inst);
  }

  private disasm(inst: IRInstruction): string {
    return String((inst as any).disasm || "").trim();
  }

  private cilStoredLocal(inst: IRInstruction): number | undefined {
    return cilLocalOperand(this.disasm(inst), "stloc");
  }

  private cilLoadedLocal(inst: IRInstruction): number | undefined {
    return cilLocalOperand(this.disasm(inst), "ldloc");
  }

  private locationKey(
    expr: unknown,
    blockInsts?: IRInstruction[],
    idx?: number,
  ): string | undefined {
    if (expr instanceof IRRegister) {
      const resolved = blockInsts && idx !== undefined
        ? this.resolveAddressRegister(expr.name.toLowerCase(), blockInsts, idx)
        : undefined;
      if (resolved) return `mem:${resolved.base}:${resolved.offset}`;
      return `reg:${expr.name.toLowerCase()}`;
    }
    if (expr instanceof RegisterExpression) {
      const resolved = blockInsts && idx !== undefined
        ? this.resolveAddressRegister(
          expr.register.name.toLowerCase(),
          blockInsts,
          idx,
        )
        : undefined;
      if (resolved) return `mem:${resolved.base}:${resolved.offset}`;
      return `reg:${expr.register.name.toLowerCase()}`;
    }
    if (expr instanceof IRMemoryRef) {
      return this.memoryRefKey(expr, blockInsts, idx);
    }
    if (expr instanceof MemoryExpression) {
      return this.memoryRefKey(expr.memref, blockInsts, idx);
    }
    return undefined;
  }

  private memoryRefKey(
    ref: IRMemoryRef,
    blockInsts?: IRInstruction[],
    idx?: number,
  ): string | undefined {
    const base = ref.base?.name?.toLowerCase() || "";
    const resolved = base && blockInsts && idx !== undefined
      ? this.resolveAddressRegister(base, blockInsts, idx)
      : undefined;
    if (resolved) {
      return `mem:${resolved.base}:${resolved.offset + ref.offset}`;
    }
    return `mem:${base}:${ref.offset}`;
  }

  private resolveAddressRegister(
    regName: string,
    blockInsts: IRInstruction[],
    beforeIdx: number,
  ): { base: string; offset: number } | undefined {
    for (let i = beforeIdx - 1; i >= 0; i--) {
      const inst = blockInsts[i];
      if (!isLeaMnemonic(String((inst as any).mnemonic || ""))) continue;
      const dst = inst.operands?.[0];
      const src = inst.operands?.[1];
      if (
        dst instanceof IRRegister &&
        dst.name.toLowerCase() === regName &&
        src instanceof IRMemoryRef &&
        src.base
      ) {
        return {
          base: src.base.name.toLowerCase(),
          offset: src.offset,
        };
      }
      if (
        inst.expr instanceof AssignExpression &&
        inst.expr.dst instanceof RegisterExpression &&
        inst.expr.dst.register.name.toLowerCase() === regName
      ) {
        const fromExpr = this.addressExprToBaseOffset(inst.expr.src);
        if (fromExpr) return fromExpr;
      }
      const fromText = this.leaTextAddress(inst, regName);
      if (fromText) return fromText;
    }
    return undefined;
  }

  private leaTextAddress(
    inst: IRInstruction,
    regName: string,
  ): { base: string; offset: number } | undefined {
    const display = (inst as any).displayOperands;
    const text = Array.isArray(display) && display.length >= 2
      ? `lea ${String(display[0])}, ${String(display[1])}`.toLowerCase()
      : String((inst as any).disasm || "").toLowerCase();
    const match = text.match(
      new RegExp(
        `^lea\\s+${regName}\\s*,\\s*\\[([a-z][a-z0-9]*)\\s*(?:([+-])\\s*(0x[0-9a-f]+|\\d+))?\\]`,
      ),
    );
    if (!match) return undefined;
    const rawOffset = match[3] ? Number(match[3]) : 0;
    if (!Number.isFinite(rawOffset)) return undefined;
    return {
      base: match[1],
      offset: match[2] === "-" ? -rawOffset : rawOffset,
    };
  }

  private memoryTextLocation(inst: IRInstruction): string | undefined {
    const display = (inst as any).displayOperands;
    const text = Array.isArray(display) && display.length > 0
      ? String(display[0]).toLowerCase()
      : String((inst as any).disasm || "").toLowerCase();
    const match = text.match(
      /\[([a-z][a-z0-9]*)\s*(?:([+-])\s*(0x[0-9a-f]+|\d+))?\]/,
    );
    if (!match) return undefined;
    const rawOffset = match[3] ? Number(match[3]) : 0;
    if (!Number.isFinite(rawOffset)) return undefined;
    const offset = match[2] === "-" ? -rawOffset : rawOffset;
    return `mem:${match[1]}:${offset}`;
  }

  private addressExprToBaseOffset(
    expr: unknown,
  ): { base: string; offset: number } | undefined {
    if (expr instanceof MemoryExpression && expr.memref.base) {
      return {
        base: expr.memref.base.name.toLowerCase(),
        offset: expr.memref.offset,
      };
    }
    if (!(expr instanceof BinaryOpExpression)) return undefined;

    const leftReg = expr.left instanceof RegisterExpression
      ? expr.left.register.name.toLowerCase()
      : undefined;
    const rightReg = expr.right instanceof RegisterExpression
      ? expr.right.register.name.toLowerCase()
      : undefined;
    const leftConst = expr.left instanceof ConstantExpression
      ? Number(expr.left.constant.value)
      : undefined;
    const rightConst = expr.right instanceof ConstantExpression
      ? Number(expr.right.constant.value)
      : undefined;

    if (expr.op === "+" && leftReg && Number.isFinite(rightConst)) {
      return { base: leftReg, offset: rightConst! };
    }
    if (expr.op === "+" && rightReg && Number.isFinite(leftConst)) {
      return { base: rightReg, offset: leftConst! };
    }
    if (expr.op === "-" && leftReg && Number.isFinite(rightConst)) {
      return { base: leftReg, offset: -rightConst! };
    }
    if (expr.op === "-" && rightReg && Number.isFinite(leftConst)) {
      return { base: rightReg, offset: -leftConst! };
    }
    return undefined;
  }

  private branchTarget(inst: IRInstruction): number | undefined {
    const explicit = (inst as any).jump;
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return explicit;
    }
    const op = inst.operands?.[0] as any;
    if (op?.value !== undefined && Number.isFinite(Number(op.value))) {
      return Number(op.value);
    }
    return undefined;
  }

  private fallthroughTarget(
    block: IRBasicBlock,
    inst: IRInstruction,
  ): number | undefined {
    const explicit = (inst as any).fail;
    if (typeof explicit === "number" && Number.isFinite(explicit)) {
      return explicit;
    }
    const trueTarget = this.branchTarget(inst);
    const successor: IRBasicBlock | undefined = Array.from(
      block.successors as Set<IRBasicBlock>,
    ).find((s: IRBasicBlock) => s.addr !== trueTarget);
    return successor?.addr;
  }

  private targetInLoop(target: number, loopBlocks: Set<number>): boolean {
    return loopBlocks.has(target);
  }

  private sameMemoryLocation(
    a: string | undefined,
    b: string | undefined,
  ): boolean {
    if (!a || !b || a === b) return a === b;
    const am = a.match(/^mem:([^:]+):(-?\d+)$/);
    const bm = b.match(/^mem:([^:]+):(-?\d+)$/);
    if (!am || !bm || am[1] !== bm[1]) return false;
    return Math.abs(Number(am[2])) === Math.abs(Number(bm[2]));
  }
}

function cilLocalOperand(
  disasm: string,
  opcode: "ldloc" | "stloc",
): number | undefined {
  const match = disasm.match(
    new RegExp(`^${opcode}(?:\\.(\\d+)|(?:\\.s)?\\s+(\\d+))$`, "i"),
  );
  return match ? Number(match[1] ?? match[2]) : undefined;
}
