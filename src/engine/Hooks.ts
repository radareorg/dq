import type { IRFunction } from "../ir/IR.ts";
import type { FunctionNode } from "../ast/HighLevelAST.ts";
import type { RenderOptions } from "../codegen/Renderers.ts";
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
export type PipelineHooks =
  & {
    [Stage in keyof PipelineEvents]?: (context: PipelineEvents[Stage]) => void;
  }
  & {
    /** The `ir` and `ast` hooks only inspect: built-in recovery stays on. */
    readOnly?: boolean;
    /**
     * The hooks refresh metadata themselves after each host command, as
     * script sessions do. Otherwise the engine refreshes after every hook.
     */
    reportsHostEdits?: boolean;
  };

/** Recovery that relies on the unmodified IR or AST must skip this stage. */
export function rewrites(
  hooks: PipelineHooks | undefined,
  stage: "ir" | "ast",
): boolean {
  return !!hooks?.[stage] && !hooks.readOnly;
}

export interface RenderOutput {
  code: string;
  /** Reports bypass source highlighting and output decoration. */
  format?: "source" | "text" | "json";
}

export interface RenderContext extends ASTContext {
  readonly diagnostics: readonly string[];
  renderDefault(options?: RenderOptions): string;
}

export type Renderer = (context: RenderContext) => string | RenderOutput;

export function assertSynchronous(value: unknown): void {
  if (value && typeof (value as { then?: unknown }).then === "function") {
    throw Error("Decompiler extensions must be synchronous");
  }
}

export function assertCallback(
  callback: unknown,
): asserts callback is (...args: never[]) => unknown {
  if (typeof callback !== "function") {
    throw Error("Expected a decompiler callback function");
  }
  if (/Async|Generator/.test(callback.constructor.name)) {
    throw Error("Decompiler extensions must be synchronous");
  }
}

export function invokeHook<Context>(
  hook: (context: Context) => void,
  context: Context,
): void {
  assertCallback(hook);
  assertSynchronous(hook(context));
}

/** A hook may edit metadata through a host handle the client cannot see. */
export function invokePipelineHook<Context>(
  hooks: PipelineHooks,
  client: { invalidateMetadata?(): void },
  hook: (context: Context) => void,
  context: Context,
): void {
  try {
    invokeHook(hook, context);
  } finally {
    if (!hooks.reportsHostEdits) client.invalidateMetadata?.();
  }
}
