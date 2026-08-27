// src/structurer/index.ts
// Re-exports for the structurer module

export { ControlFlowSynthesizer } from "./ControlFlowSynthesizer.ts";
export { SlotAnalyzer, SlotInfo } from "./SlotAnalyzer.ts";
export {
  type StackSlotFact,
  type StackSlotId,
  StackSlotNameMap,
} from "./StackSlot.ts";
export { PrologueEpilogueFilter } from "./PrologueEpilogueFilter.ts";
export { LocalVarMapper } from "./LocalVarMapper.ts";
export { CallArgRecovery } from "./CallArgRecovery.ts";
export {
  type CallSiteConfidence,
  type CallSiteFact,
  type CallSiteProvenance,
} from "./CallSiteFact.ts";
export { ExprMapper, ExprMapperContext } from "./ExprMapper.ts";
export { LoopSynthesizer } from "./LoopSynthesizer.ts";
export type { LoopSynthContext } from "./LoopSynthesizer.ts";
export { TernarySynthesizer } from "./TernarySynthesizer.ts";
export { SwitchSynthContext, SwitchSynthesizer } from "./SwitchSynthesizer.ts";
export {
  InstructionMapper,
  InstructionMapperContext,
} from "./InstructionMapper.ts";
export { AstFixup } from "./AstFixup.ts";
export { IfElseSynthesizer } from "./IfElseSynthesizer.ts";
export { GotoLabeler } from "./GotoLabeler.ts";
export { ExceptionSynthesizer } from "./ExceptionSynthesizer.ts";
