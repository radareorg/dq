import type { ArchModel } from "../arch/ArchUtils.ts";
import { flagCondition, integerFlagInputs } from "../arch/Instructions.ts";
import { invertComparisonOperator } from "../ast/Condition.ts";
import {
  AssignmentNode,
  BinaryExpr,
  ConstExpr,
  type ExprNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  instructionHasStateBarrier,
  type IRBasicBlock,
  IRConstant,
  type IRInstruction,
  IROpcode,
  type IROperand,
  IRRegister,
  memoryReference,
  TypeInfo,
} from "../ir/IR.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import { storageBitWidth } from "../ir/Storage.ts";
import {
  integerComparison,
  predecessorCompare,
  preservesConditionFlags,
} from "./ConditionRecovery.ts";
import { reachingFlags } from "./FlagFlow.ts";
import { inputsChanged } from "./RegisterInputs.ts";

// Use the lifted address, including any resolved PC displacement. A raw
// PC-relative operand has a different base at each instruction.
export function comparisonInputs(inst: IRInstruction, arch: ArchModel) {
  const pair = integerFlagInputs(inst);
  if (!pair) return;
  const { left, right } = pair;
  const leftMemory = memoryReference(left),
    rightMemory = memoryReference(right);
  const memory = leftMemory ?? rightMemory;
  if (
    !(left instanceof IRRegister || leftMemory) ||
    !(right instanceof IRConstant || right instanceof IRRegister ||
      rightMemory) ||
    leftMemory && rightMemory
  ) return;
  if (
    memory && (memory.hardwareRegister || memory.addressMask !== undefined ||
      memory.base && arch.isProgramCounter(memory.base.name))
  ) return;
  const bits = left instanceof IRRegister
    ? left.size
    : leftMemory && storageBitWidth(leftMemory);
  if (
    !bits || ![8, 16, 32, 64].includes(bits) ||
    right instanceof IRRegister && right.size !== bits ||
    rightMemory && storageBitWidth(rightMemory) !== bits
  ) return;
  const registers = [left, right, memory?.base, memory?.index]
    .flatMap((op) => op instanceof IRRegister ? [op.name] : []);
  return { ...pair, registers, memory };
}

type FlagCondition = NonNullable<ReturnType<typeof flagCondition>>;

interface PendingComparison {
  producer: IRInstruction;
  inputs: NonNullable<ReturnType<typeof comparisonInputs>>;
  unchecked: number;
  changed: boolean;
}

interface SavedPredicate {
  relation: FlagCondition;
  name: string;
  assignment: AssignmentNode;
}

/** A comparison has two independent lifetimes. Its flags survive until
 * the next flag write, but its operands may have changed sooner. Only
 * consumers in that interval need the comparison saved at its producer. */
export class SavedComparisons {
  readonly declarations: VariableDeclNode[] = [];
  private readonly predicates = new Map<IRInstruction, SavedPredicate[]>();
  private readonly consumers: IRInstruction[] = [];

  constructor(
    private readonly arch: ArchModel,
    private readonly mapOperand: (op: IROperand, at: IRInstruction) => ExprNode,
    private readonly isEntryParameter?: (
      name: string,
      at: IRInstruction,
    ) => boolean,
  ) {}

  collectGraph(
    blocks: readonly IRBasicBlock[],
    entry: number,
    consumed: ReadonlySet<number>,
  ) {
    const sources = reachingFlags(blocks, entry, this.arch, consumed);
    for (const block of blocks) this.collect(block, consumed, sources);
    if (!sources.size || blocks.length < 2) return sources;
    for (const block of blocks) {
      const local = new Set(block.instructions);
      for (const consumer of block.instructions) {
        const producer = sources.get(consumer);
        if (!producer || local.has(producer) || consumer.sourceCondition) {
          continue;
        }
        const inputs = comparisonInputs(producer, this.arch);
        if (!inputs || inputs.memory) continue;
        const relation = flagCondition(consumer, inputs);
        if (
          !relation || predecessorCompare(block, consumer, entry) === producer
        ) continue;
        // An intervening path can change either operand. Capture the truth
        // value where the comparison ran, even for entry parameters.
        this.save(producer, inputs, consumer, relation, true);
      }
    }
    return sources;
  }

  collect(
    block: IRBasicBlock,
    consumed: ReadonlySet<number>,
    sources = reachingFlags([block], block.addr, this.arch, consumed),
  ) {
    const ops = block.instructions;
    // Keep an independent input lifetime for each producer. A partial
    // update can leave different comparisons live for different consumers.
    const comparisons = new Map<IRInstruction, PendingComparison>();
    let latest: PendingComparison | undefined;
    for (const [index, inst] of ops.entries()) {
      if (
        consumed.has(inst.addr) || inst.unlifted?.length ||
        inst.foldedInto !== undefined ||
        inst.sourceStatement !== undefined ||
        instructionHasStateBarrier(inst) || inst.isCall() || inst.isReturn()
      ) {
        latest = undefined;
        continue;
      }
      if (inst.opcode === IROpcode.Cmp) {
        const inputs = comparisonInputs(inst, this.arch);
        latest = inputs
          ? { producer: inst, inputs, unchecked: index + 1, changed: false }
          : undefined;
        if (latest && inst.opex?.flags_write?.length) {
          comparisons.set(inst, latest);
        }
        continue;
      }
      const source = sources.get(inst);
      // Without detailed effects retain the legacy whole-flags lifetime.
      const pending = source
        ? comparisons.get(source)
        : inst.opex?.flags_read?.length &&
            latest?.producer.opex?.flags_write?.length
        ? undefined
        : latest;
      if (
        latest && (inst.isJump() || !preservesConditionFlags(inst, this.arch))
      ) {
        latest = undefined;
      }
      if (!pending) continue;
      const { inputs } = pending;
      const relation = flagCondition(inst, inputs);
      if (relation) {
        // Check each gap once. A select reads the flags before writing
        // its destination, so its write belongs to the next gap.
        pending.changed ||= inputsChanged(
          ops,
          this.arch,
          pending.unchecked,
          index,
          inputs.registers,
          inputs.memory,
        );
        pending.unchecked = index;
        if (pending.changed) {
          this.save(pending.producer, inputs, inst, relation);
        }
      }
    }
  }

  private save(
    producer: IRInstruction,
    inputs: PendingComparison["inputs"],
    consumer: IRInstruction,
    relation: FlagCondition,
    acrossBlocks = false,
  ) {
    // Select recovery can replay proven arguments by their source names.
    if (
      !acrossBlocks && consumer.opcode === IROpcode.Cmov && !inputs.memory &&
      inputs.registers.every((name) => this.isEntryParameter?.(name, producer))
    ) return;
    const range: [number, number] = [producer.addr, producer.endAddr];
    const type = TypeInfo.boolean();
    const predicates = this.predicates.get(producer) ?? [];
    // The operator alone is ambiguous. Signed and unsigned ordering and
    // the sign bit can all spell "<". Match the interpretation as well.
    const inverse = invertComparisonOperator(relation.op);
    let saved = predicates.find(({ relation: original }) =>
      original.kind === relation.kind &&
      (original.op === relation.op || original.op === inverse)
    );
    if (!saved) {
      // Saving a second distinct predicate must not duplicate a load.
      if (inputs.memory && predicates.length) return;
      const condition = integerComparison(
        range,
        relation.code,
        inputs.left,
        this.mapOperand(inputs.mask ?? inputs.left, producer),
        inputs.mask
          ? new ConstExpr(range, 0)
          : this.mapOperand(inputs.right, producer),
        "strict",
      );
      if (!condition) return;
      const suffix = predicates.length ? "_" + predicates.length : "";
      const name = "predicate_" + producer.addr.toString(16) + suffix;
      // A do/while test can move outside the body. Only the declaration
      // belongs at function scope. Evaluate the comparison at its old site.
      this.declarations.push(new VariableDeclNode([0, 0], name, type));
      const assignment = new AssignmentNode(
        range,
        new VarRefExpr(range, name, type),
        condition,
      );
      saved = { relation, name, assignment };
      predicates.push(saved);
      this.predicates.set(producer, predicates);
    }
    consumer.sourceCondition = new BinaryExpr(
      range,
      saved.relation.op === relation.op ? BinaryOperator.Ne : BinaryOperator.Eq,
      new VarRefExpr(range, saved.name, type),
      new ConstExpr(range, 0),
    );
    this.consumers.push(consumer);
  }

  at(producer: IRInstruction) {
    return this.predicates.get(producer)?.map((p) => p.assignment);
  }

  restore() {
    for (const use of this.consumers) delete use.sourceCondition;
    this.consumers.length = 0;
    this.predicates.clear();
    this.declarations.length = 0;
  }
}
