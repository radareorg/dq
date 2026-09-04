// src/structurer/CallSiteFact.ts
// Typed callsite facts recovered before AST instruction mapping.

import { CallExpr } from "../ast/HighLevelAST.ts";

export type CallSiteConfidence = "high" | "medium" | "low";
export type CallSiteProvenance =
  | "instruction-operands"
  | "reaching-def-register"
  | "reaching-def-stack"
  | "conditional-move"
  | "scan-fallback"
  | "register-defs"
  | "stack-stores"
  | "call-result"
  | "local-store"
  | "entry-parameter"
  | "signature";

export interface CallSiteFact {
  addr: number;
  target: string;
  targetAddr?: number;
  args: any[];
  returnValue?: CallExpr;
  confidence: CallSiteConfidence;
  provenance: CallSiteProvenance[];
  /** Addresses of instructions whose value was folded into the arguments. */
  consumedAddrs?: number[];
}
