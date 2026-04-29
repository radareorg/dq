// src/structurer/CallSiteFact.ts
// Typed callsite facts recovered before AST instruction mapping.

import { CallExpr } from "../ast/HighLevelAST.js";

export type CallSiteConfidence = "high" | "medium" | "low";

export interface CallSiteFact {
  addr: number;
  target: string;
  args: any[];
  returnValue?: CallExpr;
  confidence: CallSiteConfidence;
  provenance: string[];
}
