// src/structurer/index.ts
// Re-exports for the structurer module

export { ControlFlowSynthesizer } from "./ControlFlowSynthesizer.js";
export { SlotAnalyzer, SlotInfo } from "./SlotAnalyzer.js";
export {
  type StackSlotFact,
  type StackSlotId,
  StackSlotNameMap,
} from "./StackSlot.js";
export { PrologueEpilogueFilter } from "./PrologueEpilogueFilter.js";
export { LocalVarMapper } from "./LocalVarMapper.js";
export { CallArgRecovery } from "./CallArgRecovery.js";
export {
  type CallSiteConfidence,
  type CallSiteFact,
  type CallSiteProvenance,
} from "./CallSiteFact.js";
export { ExprMapper, ExprMapperContext } from "./ExprMapper.js";
export { LoopSynthesizer } from "./LoopSynthesizer.js";
export type { LoopSynthContext } from "./LoopSynthesizer.js";
export { TernarySynthesizer } from "./TernarySynthesizer.js";
export { SwitchSynthContext, SwitchSynthesizer } from "./SwitchSynthesizer.js";
export {
  InstructionMapper,
  InstructionMapperContext,
} from "./InstructionMapper.js";
export { AstFixup } from "./AstFixup.js";
export { IfElseSynthesizer } from "./IfElseSynthesizer.js";
export { GotoLabeler } from "./GotoLabeler.js";
