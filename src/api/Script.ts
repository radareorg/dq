import * as ast from "./AST.ts";
import * as query from "./Query.ts";
import * as ir from "./IR.ts";
import { SourceRenderer } from "../codegen/Renderers.ts";
import { ConstPropPass } from "../passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../passes/DeadCodeElimPass.ts";
import { MemoryLiftingPass } from "../passes/MemoryLiftingPass.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { EsilParser } from "../r2/esil.ts";
import type { NativeAnalysis } from "../r2/NativeAnalysis.ts";
import type { R2Pipe } from "../r2pipe.ts";
import type { Decompilation } from "../engine/Decompiler.ts";
import { assertCallback, assertSynchronous } from "../engine/Hooks.ts";
import type {
  PipelineEvents,
  PipelineHooks,
  Renderer,
  RenderOutput,
} from "../engine/Hooks.ts";

export const passes = { ConstPropPass, DeadCodeElimPass, MemoryLiftingPass };

export interface HookOptions {
  /** The callback does not modify the IR or AST it receives. */
  readOnly?: boolean;
}

type ScriptHost = R2Pipe & { readonly analysis?: NativeAnalysis };

type Summary = (context: { readonly count: number }) => string;

export interface ScriptAPI {
  readonly version: 1;
  readonly args: readonly string[];
  readonly ast: typeof ast;
  readonly query: typeof query;
  readonly ir: typeof ir;
  readonly passes: typeof passes;
  readonly ArchModel: typeof ArchModel;
  readonly EsilParser: typeof EsilParser;
  readonly r2: ScriptHost;
  /** Off by default for scripts; ordinary pdq retains its export setting. */
  exportMetadata: boolean;
  /** Declare `readOnly` when the callback only inspects the IR or AST. */
  on<Stage extends keyof PipelineEvents>(
    stage: Stage,
    callback: (context: PipelineEvents[Stage]) => void,
    options?: HookOptions,
  ): void;
  setRenderer(renderer: Renderer): void;
  /** Emit one report after all functions complete, suppressing per-function output. */
  setSummary(summary: Summary): void;
}

/**
 * The host as scripts see it. A command may edit metadata, so each one marks
 * the decompiler's cached metadata stale, as `Radare2Client.cmd` does.
 */
function trackedHost(pipe: ScriptHost, edited: () => void): ScriptHost {
  const track = <Args extends unknown[], Result>(
    run: (...args: Args) => Result,
  ) =>
  (...args: Args): Result => {
    try {
      return run(...args);
    } finally {
      edited();
    }
  };
  return {
    analysis: pipe.analysis,
    fload: (path) => pipe.fload(path),
    log: (message) => pipe.log(message),
    cmd: track((command: string) => pipe.cmd(command)),
    cmdAt: track((command: string, address: number | string) =>
      pipe.cmdAt(command, address)
    ),
    cmdj: track((command: string) => pipe.cmdj(command)),
    call: track((command: string) => pipe.call(command)),
    callAt: track((command: string, address: number | string) =>
      pipe.callAt(command, address)
    ),
    callj: track((command: string) => pipe.callj(command)),
    plugin: track((type: string, maker: unknown) => pipe.plugin(type, maker)),
    unload: track((type: string, name: string) => pipe.unload(type, name)),
  };
}

/** Registrations belong to one command, including after a failing script. */
export class ScriptSession {
  readonly hooks: PipelineHooks = { readOnly: true, reportsHostEdits: true };
  readonly api: ScriptAPI;
  private renderer?: Renderer;
  private summary?: Summary;
  private configuring = true;
  /** The metadata client of the stage running now; setup has none yet. */
  private client?: { invalidateMetadata?(): void };

  constructor(
    private path: string,
    source: string,
    pipe: R2Pipe,
    args: readonly string[] = [],
  ) {
    const callbacks: {
      [Stage in keyof PipelineEvents]: Array<
        (context: PipelineEvents[Stage]) => void
      >;
    } = {
      ir: [],
      ast: [],
      beforeRender: [],
    };
    const host = trackedHost(pipe, () => this.client?.invalidateMetadata?.());
    this.api = {
      version: 1,
      args: Object.freeze([...args]),
      ast,
      query,
      ir,
      passes,
      ArchModel,
      EsilParser,
      r2: host,
      exportMetadata: false,
      on: <Stage extends keyof PipelineEvents>(
        stage: Stage,
        callback: (context: PipelineEvents[Stage]) => void,
        options?: HookOptions,
      ) => {
        this.registration(callback);
        if (!Object.prototype.hasOwnProperty.call(callbacks, stage)) {
          throw Error(`Unknown pdq hook '${stage}'`);
        }
        if (options?.readOnly !== true && stage !== "beforeRender") {
          this.hooks.readOnly = false;
        }
        callbacks[stage].push(callback);
        this.hooks[stage] =
          ((context: PipelineEvents[Stage]) =>
            this.invoke(stage, context.ir.addr, () => {
              this.client = context.r2;
              try {
                for (const visit of callbacks[stage]) {
                  assertSynchronous(visit(context));
                }
              } finally {
                this.client = undefined;
              }
            })) as PipelineHooks[Stage];
      },
      setRenderer: (renderer) => {
        this.registerOutput(renderer);
        this.renderer = renderer;
      },
      setSummary: (summary) => {
        this.registerOutput(summary);
        this.summary = summary;
      },
    };
    this.invoke("setup", undefined, () => {
      // `r2` shadows the global host so the engine sees the script's commands.
      const evaluate = new Function(
        "pdq",
        "r2",
        `"use strict";\n${source}\n//# sourceURL=${
          path.replace(/[\r\n]/g, "")
        }`,
      );
      assertSynchronous(evaluate(this.api, host));
    });
    this.configuring = false;
  }

  private registerOutput(callback: Renderer | Summary): void {
    this.registration(callback);
    if (this.renderer || this.summary) {
      throw Error("A pdq script can select only one renderer or summary");
    }
  }

  get hasSummary(): boolean {
    return !!this.summary;
  }

  finish(count: number): string {
    return this.invoke("summary", undefined, () => {
      const text = this.summary!({ count });
      assertSynchronous(text);
      if (typeof text !== "string") {
        throw Error("Expected a string from pdq summary");
      }
      return text;
    });
  }

  private registration(callback: unknown): void {
    if (!this.configuring) {
      throw Error("Register pdq extensions during script setup");
    }
    assertCallback(callback);
  }

  private invoke<T>(
    stage: string,
    address: number | undefined,
    run: () => T,
  ): T {
    try {
      return run();
    } catch (error) {
      throw Error(
        `${this.path}: ${stage}${
          address === undefined ? "" : ` @ 0x${address.toString(16)}`
        }: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  render(result: Decompilation): RenderOutput | undefined {
    if (!this.renderer) return undefined;
    this.client = result.r2;
    try {
      return this.invoke("render", result.ir.addr, () => {
        const output = this.renderer!({
          ...result,
          renderDefault: (options) =>
            new SourceRenderer(options).render(result.renderer, result.ast)
              .code,
        });
        assertSynchronous(output);
        const rendered = typeof output === "string" ? { code: output } : output;
        if (
          !rendered || typeof rendered.code !== "string" ||
          rendered.format !== undefined &&
            !["source", "text", "json"].includes(rendered.format)
        ) throw Error("Invalid pdq renderer output");
        return rendered;
      });
    } finally {
      this.client = undefined;
    }
  }
}
