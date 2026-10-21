import type { ArchModel } from "../arch/ArchUtils.ts";
import type { ExprNode } from "../ast/HighLevelAST.ts";
import type { IRExpression, IRInstruction, IROperand } from "../ir/IR.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import type {
  CallableCallFact,
  CallSiteFact,
} from "../structurer/CallSiteFact.ts";
import type { CallSiteSnapshot } from "./CallSiteAnalyzer.ts";
import type { LocatedFunctionParameter } from "./FunctionParameterStorage.ts";

/** ABI adapters may reconstruct an invocation only from explicit provenance. */
export interface CallableRecoveryContext {
  r2?: Radare2Interface;
  arch: ArchModel;
  currentInsts: readonly IRInstruction[];
  instructionBlocks?: ReadonlyMap<number, number>;
  currentFunctionName?: string;
  currentFunctionParams?: ReadonlyArray<LocatedFunctionParameter<any>>;
  argSnapshots?: ReadonlyMap<number, CallSiteSnapshot>;
  fact: Readonly<CallSiteFact>;
  machineArgs: readonly ExprNode[];
  mapExpr(expression: IRExpression, at: IRInstruction): ExprNode;
  mapOperand(operand: IROperand, at: IRInstruction): ExprNode;
}

export type CallableAdapter = (
  ctx: CallableRecoveryContext,
  call: IRInstruction,
) => CallableCallFact | undefined;
