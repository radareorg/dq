/** Public in-process API. Runtime scripts receive these same class identities. */
export type { HookOptions, ScriptAPI } from "./Script.ts";
export { type RenderOptions, SourceRenderer } from "../codegen/Renderers.ts";
export type {
  ASTContext,
  IRContext,
  PipelineEvents,
  PipelineHooks,
  RenderContext,
  Renderer,
  RenderOutput,
} from "../engine/Hooks.ts";
export {
  type Decompilation,
  decompileFunction,
  Decompiler,
} from "../engine/Decompiler.ts";
export * as ast from "./AST.ts";
export * as ir from "./IR.ts";
export { passes } from "./Script.ts";
export { ArchModel } from "../arch/ArchUtils.ts";
export { EsilParser } from "../r2/esil.ts";
export type { OptimizationPass } from "../passes/OptimizationPass.ts";
export { Radare2Client } from "../r2/Radare2Client.ts";
export { MetadataContext } from "../r2/MetadataContext.ts";
export type { R2Pipe } from "../r2pipe.ts";
export type { SyscallConvention, SyscallInfo } from "../r2/RadareInterface.ts";
export * as query from "./Query.ts";
