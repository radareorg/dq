// src/analysis/structurer/index.ts
// Re-exports for the structurer module

export { ControlFlowSynthesizer } from "./ControlFlowSynthesizer.js";
export { SlotAnalyzer, SlotInfo } from "./SlotAnalyzer.js";
export { PrologueEpilogueFilter } from "./PrologueEpilogueFilter.js";
export { LocalVarMapper } from "./LocalVarMapper.js";
export { CallArgRecovery } from "./CallArgRecovery.js";
export { ExprMapper, ExprMapperContext } from "./ExprMapper.js";
export {
  LoopInfo,
  LoopSynthContext,
  LoopSynthesizer,
} from "./LoopSynthesizer.js";
