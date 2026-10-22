import * as ast from "./AST.ts";
import * as ir from "./IR.ts";
import { ConstPropPass } from "../passes/ConstPropPass.ts";
import { DeadCodeElimPass } from "../passes/DeadCodeElimPass.ts";
import { MemoryLiftingPass } from "../passes/MemoryLiftingPass.ts";
import { ArchModel } from "../arch/ArchUtils.ts";
import { EsilParser } from "../r2/esil.ts";
import type { R2Pipe } from "../r2pipe.ts";
import type { Decompilation } from "../engine/Decompiler.ts";
import type {
  PipelineEvents,
  PipelineHooks,
  Renderer,
  RenderOutput,
} from "../engine/Hooks.ts";

export const passes = { ConstPropPass, DeadCodeElimPass, MemoryLiftingPass };

export interface ScriptAPI {
  readonly version: 1;
  readonly ast: typeof ast;
  readonly ir: typeof ir;
  readonly passes: typeof passes;
  readonly ArchModel: typeof ArchModel;
  readonly EsilParser: typeof EsilParser;
  readonly r2: R2Pipe;
  /** Off by default for scripts; ordinary pdq retains its export setting. */
  exportMetadata: boolean;
  on<Stage extends keyof PipelineEvents>(
    stage: Stage,
    callback: (context: PipelineEvents[Stage]) => void,
  ): void;
  setRenderer(renderer: Renderer): void;
}

function synchronous(value: unknown): void {
  if (value && typeof (value as { then?: unknown }).then === "function") {
    throw Error("pdq scripts must be synchronous");
  }
}

/** Registrations belong to one command, including after a failing script. */
export class ScriptSession {
  readonly hooks: PipelineHooks = {};
  readonly api: ScriptAPI;
  private renderer?: Renderer;
  private configuring = true;

  constructor(private path: string, source: string, pipe: R2Pipe) {
    const callbacks: {
      [Stage in keyof PipelineEvents]: Array<
        (context: PipelineEvents[Stage]) => void
      >;
    } = {
      ir: [],
      ast: [],
      beforeRender: [],
    };
    this.api = {
      version: 1,
      ast,
      ir,
      passes,
      ArchModel,
      EsilParser,
      r2: pipe,
      exportMetadata: false,
      on: <Stage extends keyof PipelineEvents>(
        stage: Stage,
        callback: (context: PipelineEvents[Stage]) => void,
      ) => {
        this.registration(callback);
        if (!Object.prototype.hasOwnProperty.call(callbacks, stage)) {
          throw Error(`Unknown pdq hook '${stage}'`);
        }
        callbacks[stage].push(callback);
        this.hooks[stage] =
          ((context: PipelineEvents[Stage]) =>
            this.invoke(stage, context.ir.addr, () => {
              for (const visit of callbacks[stage]) synchronous(visit(context));
            })) as PipelineHooks[Stage];
      },
      setRenderer: (renderer) => {
        this.registration(renderer);
        if (this.renderer) {
          throw Error("A pdq script can select only one renderer");
        }
        this.renderer = renderer;
      },
    };
    this.invoke("setup", undefined, () => {
      const evaluate = new Function(
        "pdq",
        `"use strict";\n${source}\n//# sourceURL=${
          path.replace(/[\r\n]/g, "")
        }`,
      );
      synchronous(evaluate(this.api));
    });
    this.configuring = false;
  }

  private registration(callback: unknown): void {
    if (!this.configuring) {
      throw Error("Register pdq extensions during script setup");
    }
    if (typeof callback !== "function") {
      throw Error("Expected a pdq callback function");
    }
    if (/Async|Generator/.test(callback.constructor.name)) {
      throw Error("pdq scripts must be synchronous");
    }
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

  render(
    result: Decompilation,
    client: import("../r2/Radare2Client.ts").Radare2Client,
  ): RenderOutput | undefined {
    if (!this.renderer) return undefined;
    return this.invoke("render", result.ir.addr, () => {
      const output = this.renderer!({
        ...result,
        r2: client,
        renderDefault: () => result.renderer.generateFunction(result.ast),
      });
      synchronous(output);
      const rendered = typeof output === "string" ? { code: output } : output;
      if (
        !rendered || typeof rendered.code !== "string" ||
        rendered.format !== undefined &&
          !["source", "text", "json"].includes(rendered.format)
      ) throw Error("Invalid pdq renderer output");
      return rendered;
    });
  }
}
