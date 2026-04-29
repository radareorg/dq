import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  type IROperand,
  type IRSwitchInfo,
  type IRVariableFact,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.js";
import type { LoopInfo } from "../passes/LoopRecoveryPass.js";
import { stackSlotFactFromRef } from "../structurer/StackSlot.js";

export interface RecoveryDiagnostic {
  phase: string;
  message: string;
  addr?: number;
}

export interface SwitchExpressionFact {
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
  joinBlock: IRBasicBlock;
  expression: SwitchExpressionFact;
  regionTargets: Set<number>;
  confidence: "high";
  provenance: string[];
}

export interface FunctionFacts {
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
  initInst: IRInstruction;
  condInst: IRInstruction;
  conditionInverted?: boolean;
  iterInst: IRInstruction;
  initLocationKey?: string;
  iterLocationKey?: string;
  confidence: "high";
  missingFacts: [];
  provenance: string[];
}

export function buildFunctionFacts(
  irf: IRFunction,
  loops: LoopInfo[] = [],
): FunctionFacts {
  const diagnostics: RecoveryDiagnostic[] = [];
  return {
    localVars: irf.localVarFacts || [],
    loops: buildLoopFacts(loops, diagnostics),
    switches: buildSwitchFacts(irf, diagnostics),
    diagnostics,
  };
}

export function buildLoopFacts(
  loops: LoopInfo[] = [],
  diagnostics: RecoveryDiagnostic[] = [],
): LoopFact[] {
  const facts: LoopFact[] = [];
  for (const loop of loops) {
    if (loop.confidence !== "high") {
      diagnostics.push({
        phase: "loop-facts",
        addr: loop.header,
        message: `skipped loop with confidence ${loop.confidence}`,
      });
      continue;
    }
    const missing = mandatoryLoopFactsMissing(loop);
    if (missing.length > 0) {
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
      initInst: loop.initInst!,
      condInst: loop.condInst!,
      conditionInverted: loop.conditionInverted,
      iterInst: loop.iterInst!,
      initLocationKey: loop.initLocationKey,
      iterLocationKey: loop.iterLocationKey,
      confidence: "high",
      missingFacts: [],
      provenance: ["loop-recovery"],
    });
  }
  return facts;
}

export function buildSwitchFacts(
  irf: IRFunction,
  diagnostics: RecoveryDiagnostic[] = [],
): SwitchFact[] {
  const blocks = Array.from(irf.basicBlocks.values()).sort((a, b) =>
    a.addr - b.addr
  );
  const facts: SwitchFact[] = [];

  for (const block of blocks) {
    const switchOp = block.switchOp;
    if (!switchOp || switchOp.cases.length < 2) continue;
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

    const caseTargets = new Set(switchOp.cases.map((c) => c.jump));
    const caseBlocks = new Map<number, IRBasicBlock>();
    for (const target of caseTargets) {
      const caseBlock = blocks.find((b) => b.addr === target);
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

    const joinBlock = findCommonSwitchJoin(
      Array.from(caseBlocks.values()),
      blocks,
    );
    if (!joinBlock) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "skipped switch without common join block",
      });
      continue;
    }

    const defaultBlock = resolveDefaultSwitchBlock(
      block,
      blocks,
      caseTargets,
      switchOp.defaultAddr,
    );
    const expression = recoverSwitchExpressionFact(block);
    if (!expression) {
      diagnostics.push({
        phase: "switch-facts",
        addr: block.addr,
        message: "skipped switch without expression evidence",
      });
      continue;
    }

    const regionTargets = new Set([block.addr, ...caseTargets]);
    if (defaultBlock) regionTargets.add(defaultBlock.addr);

    facts.push({
      block,
      switchOp,
      caseBlocks,
      defaultBlock,
      joinBlock,
      expression,
      regionTargets,
      confidence: "high",
      provenance: [...(switchOp.provenance || [])],
    });
  }

  return facts;
}

export function buildLocalVarFacts(vars: any[]): IRVariableFact[] {
  return vars
    .map((v) => localVarFactFromR2(v))
    .filter((fact): fact is IRVariableFact => fact !== undefined);
}

export function localVarFactFromR2(v: any): IRVariableFact | undefined {
  if (!v || typeof v.name !== "string" || v.name.length === 0) {
    return undefined;
  }

  const kind = variableKind(v);
  const type = typeInfoFromR2(v.type);
  const storage = storageFromR2Ref(v.ref, kind, v.name, type);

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
  caseBlocks: IRBasicBlock[],
  blocks: IRBasicBlock[],
): IRBasicBlock | undefined {
  const counts = new Map<IRBasicBlock, number>();
  const byAddr = new Map(blocks.map((b) => [b.addr, b]));

  for (const block of caseBlocks) {
    for (const succ of block.successors) {
      counts.set(succ, (counts.get(succ) || 0) + 1);
    }
    const jumpTarget = terminalJumpTarget(block);
    const jumpBlock = jumpTarget !== undefined
      ? byAddr.get(jumpTarget)
      : undefined;
    if (jumpBlock) {
      counts.set(jumpBlock, (counts.get(jumpBlock) || 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].addr - b[0].addr)[0]?.[0];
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
      ["pc", "rip", "eip"].includes(dst.register.name) &&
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
): SwitchExpressionFact | undefined {
  const indexReg = findSwitchIndexRegister(block);
  if (indexReg) {
    return expressionFromRegister(block, indexReg, "switch-cmp-register");
  }

  const tableIndexReg = findTableIndexRegister(block);
  if (tableIndexReg) {
    return expressionFromRegister(
      block,
      tableIndexReg,
      "switch-table-index-register",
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

function expressionFromRegister(
  block: IRBasicBlock,
  regName: string,
  provenance: string,
): SwitchExpressionFact {
  const prior = findPriorRegisterAssignment(block, regName);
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

function findSwitchIndexRegister(block: IRBasicBlock): string | undefined {
  const cmp = block.instructions.find((inst) => inst.opcode === IROpcode.Cmp);
  const reg = cmp?.operands?.find((op: any) => typeof op?.name === "string");
  return (reg as any)?.name;
}

function findTableIndexRegister(block: IRBasicBlock): string | undefined {
  for (const inst of block.instructions) {
    if (!inst.mnemonic?.startsWith("ldr")) continue;
    const names = inst.operands
      .map((op: any) => typeof op?.name === "string" ? op.name : "")
      .filter(Boolean);
    const openIdx = names.findIndex((name) => name.includes("["));
    if (openIdx < 0) continue;

    for (let i = openIdx + 1; i < names.length; i++) {
      const name = cleanRegisterToken(names[i]);
      if (isGeneralRegister(name)) return name;
    }
  }
  return undefined;
}

function cleanRegisterToken(name: string): string {
  return name.replace(/[\[\],]/g, "");
}

function isGeneralRegister(name: string): boolean {
  return /^(?:[wx]\d+|[er]?[abcd]x|[er]?[sd]i|[er]?[sb]p|r\d+d?)$/.test(
    name,
  );
}

function findPriorRegisterAssignment(
  block: IRBasicBlock,
  regName: string,
): IRInstruction | undefined {
  const names = new Set([regName, aliasWidth(regName)]);
  const candidates = Array.from(block.predecessors)
    .flatMap((pred) => pred.instructions)
    .filter((inst) => inst.addr < block.addr)
    .sort((a, b) => b.addr - a.addr);

  return candidates.find((inst: any) =>
    inst.opcode === IROpcode.Assign &&
    typeof inst.operands?.[0]?.name === "string" &&
    names.has(inst.operands[0].name)
  );
}

function aliasWidth(regName: string): string {
  if (/^w\d+$/.test(regName)) return "x" + regName.slice(1);
  if (/^x\d+$/.test(regName)) return "w" + regName.slice(1);
  return regName;
}

export function typeInfoFromR2(typeText: unknown): TypeInfo | undefined {
  if (typeof typeText !== "string" || typeText.trim().length === 0) {
    return undefined;
  }

  const text = typeText.trim().replace(/\s+/g, " ");
  const pointerDepth = (text.match(/\*/g) || []).length;
  const baseText = text.replace(/\*/g, "").trim();
  let type = scalarTypeInfo(baseText);
  for (let i = 0; i < pointerDepth; i++) type = TypeInfo.pointer(type);
  return type;
}

function variableKind(v: any): "arg" | "local" {
  if (v.kind === "arg" || v.kind === "reg") return "arg";
  return "local";
}

function storageFromR2Ref(
  ref: any,
  kind: "arg" | "local",
  name: string,
  type: TypeInfo | undefined,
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

function scalarTypeInfo(text: string): TypeInfo {
  switch (text) {
    case "char":
    case "signed char":
    case "int8_t":
      return TypeInfo.integer(8);
    case "unsigned char":
    case "uint8_t":
      return TypeInfo.integer(8, false);
    case "short":
    case "short int":
    case "int16_t":
      return TypeInfo.integer(16);
    case "unsigned short":
    case "unsigned short int":
    case "uint16_t":
      return TypeInfo.integer(16, false);
    case "int":
    case "signed int":
    case "int32_t":
      return TypeInfo.integer(32);
    case "unsigned int":
    case "uint32_t":
      return TypeInfo.integer(32, false);
    case "long":
    case "long int":
    case "long long":
    case "long long int":
    case "int64_t":
      return TypeInfo.integer(64);
    case "unsigned long":
    case "unsigned long int":
    case "unsigned long long":
    case "unsigned long long int":
    case "uint64_t":
      return TypeInfo.integer(64, false);
    default:
      return new TypeInfo(text, 32);
  }
}
