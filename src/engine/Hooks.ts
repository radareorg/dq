import type { IRFunction } from "../ir/IR.ts";
import type { FunctionNode } from "../ast/HighLevelAST.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import type { Snapshot } from "../passes/ReachingDefsPass.ts";
import type { LoopInfo } from "../passes/LoopRecoveryPass.ts";

export interface IRContext {
  readonly ir: IRFunction;
  readonly r2: Radare2Client;
  readonly language: string;
}

export interface ASTContext extends IRContext {
  readonly ast: FunctionNode;
  readonly snapshots: ReadonlyMap<number, Snapshot>;
  readonly loops: readonly LoopInfo[];
}

export interface PipelineEvents {
  ir: IRContext;
  ast: ASTContext;
  beforeRender: ASTContext;
}

/** Mutating IR is supported only before the dependent analyses run. */
export type PipelineHooks = {
  [Stage in keyof PipelineEvents]?: (context: PipelineEvents[Stage]) => void;
};

export interface RenderOutput {
  code: string;
  /** Reports bypass source highlighting and output decoration. */
  format?: "source" | "text" | "json";
}

export interface RenderContext extends ASTContext {
  readonly diagnostics: readonly string[];
  renderDefault(): string;
}

export type Renderer = (context: RenderContext) => string | RenderOutput;
