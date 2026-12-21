// src/structurer/CallSiteFact.ts
// Typed callsite facts recovered before AST instruction mapping.

import { CallExpr, ExprNode } from "../ast/HighLevelAST.ts";
import type { NativeCallableSignature } from "../semantics/CallableNative.ts";
import type { SwiftCallableSignature } from "../semantics/SwiftFunctionTypes.ts";
import type { TypeInfo } from "../ir/IR.ts";
import type { FunctionSummary } from "../analysis/FunctionSummary.ts";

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

type CallableSignature = NativeCallableSignature | SwiftCallableSignature;
export interface CallableParameterType extends TypeInfo {
  callable?: CallableSignature;
}

/** A proved source invocation, separate from its original machine arguments. */
export interface CallableCallFact {
  abi: CallableSignature["abi"] | "cpp-callable";
  callee: ExprNode;
  /** Machine code/context retained as evidence, never invented captures. */
  code?: ExprNode;
  context?: ExprNode;
  receiver?: ExprNode;
  args: ExprNode[];
  resultType: TypeInfo;
  provenance: CallSiteProvenance[];
}

export interface CallSiteFact {
  functionSummary?: FunctionSummary;
  addr: number;
  target: string;
  targetAddr?: number;
  /** Per-call ABI result storage, independent of the current function's ABI. */
  returnStorage?: string;
  /** Multiple arguments read this result and must evaluate it only once. */
  materializeResult?: string;
  args: ExprNode[];
  /** Original target/args stay intact when ABI callable lifting is disabled. */
  callable?: CallableCallFact;
  returnValue?: CallExpr;
  /** Proved Rust invocation; original machine target/args stay intact. */
  rustCall?: CallExpr;
  confidence: CallSiteConfidence;
  provenance: CallSiteProvenance[];
  /** Addresses of instructions whose value was folded into the arguments. */
  consumedAddrs?: number[];
}
