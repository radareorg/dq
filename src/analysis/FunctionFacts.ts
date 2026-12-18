import { dagPostdominators } from "./Postdominators.ts";
import type {
  FunctionVariableInfo,
  VariableReference,
} from "../r2/RadareInterface.ts";
import {
  AssignExpression,
  ConstantExpression,
  instructionHasUnknownEffect,
  IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  type IROperand,
  IRRegister,
  type IRSwitchInfo,
  type IRVariableFact,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import type { LoopInfo } from "../passes/LoopRecoveryPass.ts";
import { stackSlotFactFromRef } from "../structurer/StackSlot.ts";
import { ArchModel, isProgramCounterReg } from "../arch/ArchUtils.ts";
import { isLoadMnemonic } from "../arch/Instructions.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";
import type { FunctionAttributes } from "./FunctionAttributes.ts";

export interface RecoveryDiagnostic {
  phase: string;
  message: string;
  addr?: number;
}

export interface SwitchExpressionFact {
  /** Instructions implementing the bounds check and table lookup. */
  dispatchAddrs?: Set<number>;
  operand?: IROperand;
  register?: string;
  confidence: "high" | "medium";
  provenance: string[];
}

export interface SwitchFact {
  block: IRBasicBlock;
  switchOp: IRSwitchInfo;
  caseBlocks: Map<number, IRBasicBlock>;
  defaultBlock?: IRBasicBlock;
  /** Common continuation, if known before loop collapse. */
  joinBlock?: IRBasicBlock;
  /** A flat case list cannot represent these exits. */
  requiresRegions: boolean;
  expression: SwitchExpressionFact;
  regionTargets: Set<number>;
  confidence: "high";
  provenance: string[];
}

export interface FunctionFacts {
  attributes: FunctionAttributes;
  localVars: IRVariableFact[];
  loops: LoopFact[];
  switches: SwitchFact[];
  diagnostics: RecoveryDiagnostic[];
}

export interface LoopFact {
  source: LoopInfo;
  header: number;
  tail: number;
  blocks: Set<number>;
  blockRanges: Array<{ addr: number; endAddr: number }>;
  // init/iter are absent for latch-tested do/while loops with no induction
  // variable (pointer and edge walks); condInst is always present.
  initInst?: IRInstruction;
  condInst: IRInstruction;
  conditionInverted?: boolean;
  iterInst?: IRInstruction;
  initLocationKey?: string;
  iterLocationKey?: string;
  confidence: "high" | "low";
  missingFacts: string[];
  provenance: string[];
}

export function buildFunctionFacts(
  irf: IRFunction,
  loops: LoopInfo[] = [],
  arch: ArchModel = ArchModel.fromRegisterProfile(),
): FunctionFacts {
  const diagnostics: RecoveryDiagnostic[] = [];
  return {
    attributes: irf.attributes,
    localVars: irf.localVarFacts || [],
    loops: buildLoopFacts(loops, diagnostics),
    switches: buildSwitchFacts(irf, diagnostics, arch),
    diagnostics,
  };
}

export function buildLoopFacts(
  loops: LoopInfo[] = [],
  diagnostics: RecoveryDiagnostic[] = [],
): LoopFact[] {
  const facts: LoopFact[] = [];
  for (const loop of loops) {
    // A latch- or header-tested loop with a recovered exit condition is a
    // faithful do/while or while even without an induction variable — the
    // test position (bottom vs top) fixes which, and no init/iter is required
    // (pointer and edge walks, loops gated by a preserved entry guard).
    // Counted for-loops still need full-confidence init/cond/iter.
    const bareTestedLoop =
      (loop.latchTested === true || loop.headerTested === true ||
        loop.headerHasEffects === true) &&
      !!loop.condInst &&
      (loop.headerHasEffects === true || !loop.initInst || !loop.iterInst) &&
      (loop.confidence !== "low" || (!loop.initInst && !loop.iterInst)) &&
      !!loop.blocks && loop.blocks.size > 0 &&
      !!loop.blockRanges && loop.blockRanges.length > 0;
    // A loop that absorbed a conditional shortcut backedge can have a
    // value-producing header containing its exit test. It cannot use a source
    // while-condition without moving that work, but it is safe to preserve as
    // `while (true)` with the exit branch in-body.
    const shortcutBackedgeCycle = loop.absorbedShortcutBackedge === true &&
      !!loop.condInst && !loop.initInst && !loop.iterInst && !!loop.blocks &&
      loop.blocks.size > 0 && !!loop.blockRanges &&
      loop.blockRanges.length > 0;
    if (
      loop.confidence !== "high" && !bareTestedLoop && !shortcutBackedgeCycle
    ) {
      diagnostics.push({
        phase: "loop-facts",
        addr: loop.header,
        message: `skipped loop with confidence ${loop.confidence}`,
      });
      continue;
    }
    const missing = mandatoryLoopFactsMissing(loop);
    if (missing.length > 0 && !bareTestedLoop && !shortcutBackedgeCycle) {
      diagnostics.push({
        phase: "loop-facts",
        addr: loop.header,
        message: `skipped loop missing ${missing.join(",")}`,
      });
      continue;
    }
    facts.push({
      source: loop,
      header: loop.header,
      tail: loop.tail,
      blocks: new Set(loop.blocks),
      blockRanges: [...loop.blockRanges],
      initInst: bareTestedLoop ? undefined : loop.initInst,
      condInst: loop.condInst!,
      conditionInverted: loop.conditionInverted,
      iterInst: bareTestedLoop ? undefined : loop.iterInst,
      initLocationKey: loop.initLocationKey,
      iterLocationKey: loop.iterLocationKey,
      confidence: loop.confidence === "high" ? "high" : "low",
      missingFacts: missing,
      provenance: ["loop-recovery"],
    });
  }
  return facts;
}

export function buildSwitchFacts(
  irf: IRFunction,
  diagnostics: RecoveryDiagnostic[] = [],
  arch: ArchModel = ArchModel.fromRegisterProfile(),
): SwitchFact[] {
  const blocks = Array.from(irf.basicBlocks.values()).sort((a, b) =>
    a.addr - b.addr
  );
  const facts: SwitchFact[] = [];

  for (const block of blocks) {
    const switchOp = block.switchOp;
    if (!switchOp || switchOp.cases.length < 2) continue;
    if (
      block.instructions.some((i) =>
        i.addr === switchOp.addr && instructionHasUnknownEffect(i)
      )
    ) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "unlifted dispatch effects",
      });
      continue;
    }
    if (switchOp.confidence !== "high") {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: `skipped switch with confidence ${
          switchOp.confidence || "unknown"
        }`,
      });
      continue;
    }

    const values = new Set(switchOp.cases.map((c) => c.value));
    if (values.size !== switchOp.cases.length) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "skipped switch with duplicate case values",
      });
      continue;
    }
    const caseTargets = new Set(switchOp.cases.map((c) => c.jump));
    const caseBlocks = new Map<number, IRBasicBlock>();
    for (const target of caseTargets) {
      const caseBlock = irf.basicBlocks.get(target);
      if (caseBlock) caseBlocks.set(target, caseBlock);
    }
    if (caseBlocks.size !== caseTargets.size) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "skipped switch with missing case block",
      });
      continue;
    }

    const defaultBlock = resolveDefaultSwitchBlock(
      block,
      blocks,
      caseTargets,
      switchOp.defaultAddr,
    );
    const arms = new Set(caseBlocks.values());
    if (defaultBlock) arms.add(defaultBlock);
    const joinBlock = findCommonSwitchJoin(block, [...arms], irf.basicBlocks);
    // A nested dispatch or a loop may only acquire a join once the
    // surrounding graph is structured. Keep the selector and edges for
    // that pass, but don't let flat synthesis consume just the entries.
    const requiresRegions = !joinBlock && (!defaultBlock ||
      [...arms].some((arm) => !isTerminalSwitchArm(arm, irf.basicBlocks)));
    if (
      requiresRegions && (!defaultBlock ||
        arms.size !== block.successors.size ||
        [...arms].some((arm) => !block.successors.has(arm)))
    ) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "skipped switch without common join or terminal exits",
      });
      continue;
    }

    const expression = recoverSwitchExpressionFact(block, arch, defaultBlock);
    if (!expression) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "skipped switch without expression evidence",
      });
      continue;
    }

    // Setup statements in the dispatch block execute before the switch and
    // must remain outside it. Only case/default regions are consumed by AST
    // synthesis; branch and compare instructions do not map to statements.
    const regionTargets = new Set(caseTargets);
    if (defaultBlock) regionTargets.add(defaultBlock.addr);
    // A table entry can jump directly to the shared continuation.
    if (joinBlock) regionTargets.delete(joinBlock.addr);

    facts.push({
      block,
      switchOp,
      caseBlocks,
      defaultBlock,
      joinBlock,
      requiresRegions,
      expression,
      regionTargets,
      confidence: "high",
      provenance: [...(switchOp.provenance || [])],
    });
  }

  return facts;
}

export function buildLocalVarFacts(
  vars: readonly FunctionVariableInfo[],
  namedTypeSizes?: ReadonlyMap<string, number>,
  arch?: ArchModel,
): IRVariableFact[] {
  return vars
    .map((v) => localVarFactFromR2(v, namedTypeSizes, arch))
    .filter((fact): fact is IRVariableFact => fact !== undefined);
}

export function localVarFactFromR2(
  v: FunctionVariableInfo | undefined,
  namedTypeSizes?: ReadonlyMap<string, number>,
  arch?: ArchModel,
): IRVariableFact | undefined {
  if (!v || typeof v.name !== "string" || v.name.length === 0) {
    return undefined;
  }

  const kind = variableKind(v);
  const type = typeInfoFromR2(v.type, namedTypeSizes);
  const storage = storageFromR2Ref(v.ref, kind, v.name, type, arch);

  return {
    name: v.name,
    kind,
    type,
    storage,
    source: "afvj",
    confidence: storage.kind === "unknown" ? "low" : "high",
  };
}

function mandatoryLoopFactsMissing(loop: LoopInfo): string[] {
  const missing = [];
  if (!loop.initInst) missing.push("init");
  if (!loop.condInst) missing.push("condition");
  if (!loop.iterInst) missing.push("iteration");
  if (!loop.blocks || loop.blocks.size === 0) missing.push("blocks");
  if (!loop.blockRanges || loop.blockRanges.length === 0) {
    missing.push("block-ranges");
  }
  return missing;
}

function findCommonSwitchJoin(
  dispatch: IRBasicBlock,
  arms: IRBasicBlock[],
  blocks: ReadonlyMap<number, IRBasicBlock>,
): IRBasicBlock | undefined {
  const edges = (block: IRBasicBlock): IRBasicBlock[] => {
    if (block === dispatch) return arms;
    const targets = [...block.successors];
    const addr = terminalJumpTarget(block);
    const jump = addr !== undefined ? blocks.get(addr) : undefined;
    if (jump && !block.successors.has(jump)) targets.push(jump);
    return targets;
  };
  const post = dagPostdominators(dispatch, edges);
  if (post) {
    const join = post.get(dispatch)?.[1];
    if (join) return join;
    // A throwing default or early return need not reach the continuation.
    // Exclude only proven exits. A block with missing edges still counts.
    const continuing = arms.filter((arm) => !isTerminalSwitchArm(arm, blocks));
    if (continuing.length < 2) return;
    return post.get(continuing[0])?.find((candidate) =>
      continuing.every((arm) => post.get(arm)?.includes(candidate))
    );
  }

  // Even if a loop follows the switch, a direct join can be proved locally.
  const paths = arms.map(edges);
  const direct = paths.find((path) => path.length === 1)?.[0];
  if (
    direct &&
    arms.every((arm, i) =>
      arm === direct || paths[i].length === 1 && paths[i][0] === direct
    )
  ) return direct;

  // Large dispatch loops retain explicit side exits. Only consider a
  // repeated backward target if it can actually reach the dispatch.
  const counts = new Map<IRBasicBlock, number>();
  for (const path of paths) {
    for (const target of path) {
      if (target.addr <= dispatch.addr) {
        counts.set(target, (counts.get(target) ?? 0) + 1);
      }
    }
  }
  if (!counts.size) return;
  const incoming = new Set([dispatch]);
  for (const block of incoming) {
    for (const pred of block.predecessors) incoming.add(pred);
  }
  return [...counts].filter(([b, n]) => n >= 2 && incoming.has(b))
    .sort((a, b) => b[1] - a[1])[0]?.[0];
}

function isTerminalSwitchArm(
  block: IRBasicBlock,
  blocks: ReadonlyMap<number, IRBasicBlock>,
): boolean {
  if (block.successors.size) return false;
  const last = block.instructions.at(-1);
  if (!last) return false;
  if (last.opcode === IROpcode.Ret || last.opcode === IROpcode.Trap) {
    return true;
  }
  // A tail jump to another function leaves like a return.
  const tail = terminalJumpTarget(block);
  if (tail !== undefined && !blocks.has(tail)) return true;
  const mnemonic = last.mnemonic?.toLowerCase();
  return mnemonic === "throw" || mnemonic === "unreachable";
}

function terminalJumpTarget(block: IRBasicBlock): number | undefined {
  const lastJump = [...block.instructions].reverse().find((inst) =>
    inst.opcode === IROpcode.Jmp
  );
  if (!lastJump) return undefined;

  const operand = lastJump.operands?.[0];
  if (operand instanceof IRConstant) return Number(operand.value);

  const expr = lastJump.expr;
  if (expr instanceof AssignExpression) {
    const dst = expr.dst;
    const src = expr.src;
    if (
      dst instanceof RegisterExpression &&
      isProgramCounterReg(dst.register.name) &&
      src instanceof ConstantExpression
    ) {
      return Number(src.constant.value);
    }
  }

  return undefined;
}

function resolveDefaultSwitchBlock(
  switchBlock: IRBasicBlock,
  blocks: IRBasicBlock[],
  caseTargets: Set<number>,
  r2DefaultAddr?: number,
): IRBasicBlock | undefined {
  if (r2DefaultAddr !== undefined && Number.isFinite(r2DefaultAddr)) {
    const r2Default = blocks.find((b) => b.addr === r2DefaultAddr);
    if (r2Default) return r2Default;
  }

  for (const pred of switchBlock.predecessors) {
    const targets = Array.from(pred.successors)
      .map((s) => s.addr)
      .filter((addr) => addr !== switchBlock.addr && !caseTargets.has(addr));
    if (targets.length === 1) {
      const block = blocks.find((b) => b.addr === targets[0]);
      if (block) return block;
    }
  }
  return undefined;
}

function recoverSwitchExpressionFact(
  block: IRBasicBlock,
  arch: ArchModel,
  defaultBlock?: IRBasicBlock,
): SwitchExpressionFact | undefined {
  // r2's switchop carries the dispatch address: evidence must come from
  // AT or BEFORE the dispatch, nearest first — a first-match scan over
  // the whole block can grab an unrelated compare in merged blocks.
  const anchor = block.switchOp?.addr;
  const dispatch = block.instructions.find((inst) => inst.addr === anchor);
  const checked = block.switchOp?.checkedIndex;
  if (checked) {
    // CFG normalization may have split the table or found another entry.
    // Recheck the guard before consuming its branch and the table setup.
    const [pred] = block.predecessors;
    const guard = pred?.instructions.at(-1);
    if (
      block.predecessors.size !== 1 || guard?.addr !== checked.guard ||
      guard.opcode !== IROpcode.CJmp || !defaultBlock ||
      !pred.successors.has(defaultBlock) ||
      dispatch !== block.instructions.at(-1) ||
      dispatch?.opcode !== IROpcode.Jmp ||
      block.instructions.some((i) =>
        i.unlifted?.length || i.sourceStatement ||
        instructionHasUnknownEffect(i)
      )
    ) return;
    return {
      register: checked.selector,
      dispatchAddrs: new Set([
        guard.addr,
        ...block.instructions.slice(0, -1).map((i) => i.addr),
      ]),
      confidence: "high",
      provenance: ["switch-table-index-register"],
    };
  }
  if (
    dispatch?.opcode === IROpcode.Jmp && defaultBlock &&
    defaultBlock.addr === block.switchOp?.defaultAddr
  ) {
    const table = guardedTableIndex(block, dispatch, arch);
    if (table) return table;
  }
  // The lifted `rip = rax` names the selector regardless of how the
  // disassembler spells the dispatch (`notrack jmp rax`, `br x16`).
  const jump = dispatch?.expr instanceof AssignExpression
    ? dispatch.expr.src
    : undefined;
  const selector = jump instanceof RegisterExpression
    ? jump.register
    : dispatch?.operands?.[0];
  if (selector instanceof IRRegister) {
    return expressionFromRegister(
      block,
      selector.name,
      "r2-switch-selector",
      arch,
      anchor,
    );
  }
  if (selector) {
    return {
      operand: selector,
      confidence: "high",
      provenance: ["r2-switch-selector"],
    };
  }

  const indexReg = findSwitchIndexRegister(block, anchor);
  if (indexReg) {
    return expressionFromRegister(
      block,
      indexReg,
      "switch-cmp-register",
      arch,
      anchor,
    );
  }

  const tableIndexReg = findTableIndexRegister(block, arch, anchor);
  if (tableIndexReg) {
    return expressionFromRegister(
      block,
      tableIndexReg,
      "switch-table-index-register",
      arch,
      anchor,
    );
  }

  for (const inst of block.instructions) {
    if (inst.opcode !== IROpcode.Assign || !inst.operands?.length) continue;
    const src = inst.operands[1];
    if (!src) continue;
    return {
      operand: src,
      confidence: "medium",
      provenance: ["switch-assign-source"],
    };
  }

  return undefined;
}

/** Relative jump tables branch through a computed address. The index
 * checked on the incoming edge is the C selector, not the branch register. */
function guardedTableIndex(
  block: IRBasicBlock,
  dispatch: IRInstruction,
  arch: ArchModel,
): SwitchExpressionFact | undefined {
  const op = block.switchOp!;
  if (
    block.predecessors.size !== 1 || !op.tableAddr ||
    op.defaultAddr === undefined
  ) return;
  const [pred] = block.predecessors;
  const cmp = pred.instructions.at(-2), branch = pred.instructions.at(-1);
  if (
    cmp?.opcode !== IROpcode.Cmp || branch?.opcode !== IROpcode.CJmp ||
    (branch.mnemonic !== "bhi" && branch.mnemonic !== "ja") ||
    branch.jump !== op.defaultAddr || branch.fail !== block.addr
  ) return;
  const [index, limit] = cmp.operands;
  if (
    !(index instanceof IRRegister) || !(limit instanceof IRConstant) ||
    Number(limit.value) !== op.cases.length - 1 ||
    !op.cases.every((entry, i) => entry.value === i)
  ) return;

  const setup = block.instructions.slice(
    0,
    block.instructions.indexOf(dispatch),
  );
  const add = setup.at(-1), load = setup.at(-2);
  const memory = load?.operands[1];
  const target = dispatch.operands[0];
  if (
    add?.opcode !== IROpcode.Add || !load?.mnemonic ||
    !(memory instanceof IRMemoryRef) || !memory.base || !memory.index ||
    !arch.sameRegister(memory.index.name, index.name) ||
    !(target instanceof IRRegister) || !(load.operands[0] instanceof IRRegister)
  ) return;
  const matches = (operand: IROperand, name: string) =>
    operand instanceof IRRegister && arch.sameRegister(operand.name, name);
  if (
    !matches(add.operands[0], target.name) ||
    matches(target, memory.base.name) ||
    matches(load.operands[0], memory.base.name)
  ) return;
  const scaledOffset = dispatch.mnemonic === "br" &&
    isLoadMnemonic(load.mnemonic) &&
    matches(add.operands[1], target.name) &&
    matches(add.operands[2], load.operands[0].name);
  // CET-enabled x86 builds prefix the indirect jump with NOTRACK. The
  // caller already verified its jump opcode and the matching bounds check.
  const relativeOffset =
    (dispatch.mnemonic === "jmp" || dispatch.mnemonic === "notrack") &&
    load.mnemonic === "movsxd" && memory.scale === 4 &&
    matches(load.operands[0], target.name) &&
    matches(add.operands[1], memory.base.name);
  if (!scaledOffset && !relativeOffset) return;

  // Only fold a pure constant setup. Case defaults preloaded into other
  // registers (e.g. the result for case zero) must stay before the switch.
  const dispatchAddrs = new Set([branch.addr, load.addr, add.addr]);
  let table = false, targetBase = false;
  for (const inst of setup.slice(0, -2)) {
    const expr = inst.expr;
    if (
      !(expr instanceof AssignExpression) ||
      !(expr.dst instanceof RegisterExpression) ||
      !(expr.src instanceof ConstantExpression) ||
      arch.sameRegister(expr.dst.register.name, index.name)
    ) return;
    const dst = expr.dst.register.name;
    const value = Number(expr.src.constant.value);
    if (arch.sameRegister(dst, memory.base.name)) {
      table = value === op.tableAddr;
      dispatchAddrs.add(inst.addr);
    } else if (scaledOffset && arch.sameRegister(dst, target.name)) {
      targetBase = op.cases.some((c) => c.jump === value);
      dispatchAddrs.add(inst.addr);
    }
  }
  if (!table || (scaledOffset && !targetBase)) return;
  return {
    register: index.name,
    dispatchAddrs,
    confidence: "high",
    provenance: ["switch-table-index-register"],
  };
}

function expressionFromRegister(
  block: IRBasicBlock,
  regName: string,
  provenance: string,
  arch: ArchModel,
  beforeAddr?: number,
): SwitchExpressionFact {
  const prior = findPriorRegisterAssignment(
    block,
    regName,
    arch,
    beforeAddr,
  );
  if (prior?.operands?.[1]) {
    return {
      operand: prior.operands[1],
      register: regName,
      confidence: "high",
      provenance: [provenance, "reaching-register-def"],
    };
  }
  return {
    register: regName,
    confidence: "medium",
    provenance: [provenance],
  };
}

/** Instructions at or before the dispatch address, nearest first. */
function instructionsBeforeDispatch(
  block: IRBasicBlock,
  anchor: number | undefined,
): IRInstruction[] {
  const insts = anchor === undefined
    ? block.instructions
    : block.instructions.filter((inst) => inst.addr <= anchor);
  return [...insts].reverse();
}

function findSwitchIndexRegister(
  block: IRBasicBlock,
  anchor: number | undefined,
): string | undefined {
  const cmp = instructionsBeforeDispatch(block, anchor).find(
    (inst) => inst.opcode === IROpcode.Cmp,
  );
  const reg = cmp?.operands?.find(hasOperandName);
  return reg?.name;
}

function findTableIndexRegister(
  block: IRBasicBlock,
  arch: ArchModel,
  anchor: number | undefined,
): string | undefined {
  for (const inst of instructionsBeforeDispatch(block, anchor)) {
    if (!inst.mnemonic || !isLoadMnemonic(inst.mnemonic)) continue;
    const names = inst.operands
      .filter(hasOperandName)
      .map((op) => op.name)
      .filter(Boolean);
    const openIdx = names.findIndex((name) => name.includes("["));
    if (openIdx < 0) continue;

    for (let i = openIdx + 1; i < names.length; i++) {
      const name = cleanRegisterToken(names[i]);
      if (arch.isGeneralPurposeRegister(name)) return name;
    }
  }
  return undefined;
}

function hasOperandName(
  operand: IROperand | undefined,
): operand is IROperand & { name: string } {
  return !!operand && "name" in operand && typeof operand.name === "string";
}

function cleanRegisterToken(name: string): string {
  return name.replace(/[\[\],]/g, "");
}

function findPriorRegisterAssignment(
  block: IRBasicBlock,
  regName: string,
  arch: ArchModel,
  beforeAddr?: number,
): IRInstruction | undefined {
  const names = arch.aliasesOf(regName);
  const sameBlock = block.instructions.filter((inst) =>
    beforeAddr === undefined || inst.addr < beforeAddr
  );
  const predecessors = Array.from(block.predecessors)
    .flatMap((pred) => pred.instructions)
    .filter((inst) => inst.addr < block.addr);
  const candidates = [...sameBlock, ...predecessors].sort((a, b) =>
    b.addr - a.addr
  );

  return candidates.find((inst) => {
    const target = inst.operands?.[0];
    return inst.opcode === IROpcode.Assign &&
      hasOperandName(target) && names.has(target.name);
  });
}

export function typeInfoFromR2(
  typeText: unknown,
  namedTypeSizes?: ReadonlyMap<string, number>,
): TypeInfo | undefined {
  return typeInfoFromCType(typeText, namedTypeSizes);
}

function variableKind(v: FunctionVariableInfo): "arg" | "local" {
  if (v.kind === "arg" || v.kind === "reg") return "arg";
  return "local";
}

function storageFromR2Ref(
  ref: VariableReference | undefined,
  kind: "arg" | "local",
  name: string,
  type: TypeInfo | undefined,
  arch?: ArchModel,
): IRVariableFact["storage"] {
  if (typeof ref === "string" && ref.length > 0) {
    return { kind: "register", register: ref };
  }

  const stackRef = typeof ref === "object" && ref
    ? { ...ref, type }
    : undefined;
  const fact = stackSlotFactFromRef(
    stackRef,
    kind === "arg" ? "r2-arg" : "r2-local",
    name,
    arch,
  );
  if (!fact) return { kind: "unknown" };

  return {
    kind: "stack",
    base: fact.id.base,
    baseRole: fact.id.baseRole,
    offset: fact.id.offset,
    width: fact.id.width,
  };
}
