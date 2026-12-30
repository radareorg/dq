import { GoCodeGenerator } from "./GoCodeGenerator.ts";
import { CCodeGenerator, CSourceContext } from "./CCodeGenerator.ts";
import { cStructDeclarations } from "./CStructDeclarations.ts";
import { ObjectiveCCodeGenerator } from "./ObjectiveCCodeGenerator.ts";
import { PythonCodeGenerator } from "./PythonCodeGenerator.ts";
import { SwiftCodeGenerator } from "./SwiftCodeGenerator.ts";
import { RustCodeGenerator } from "./RustCodeGenerator.ts";
import { DartCodeGenerator } from "./DartCodeGenerator.ts";
import { JvmCodeGenerator } from "./JvmCodeGenerator.ts";
import { JvmSourceFile } from "./JvmSourceFile.ts";
import { JavaCodeGenerator } from "./JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "./KotlinCodeGenerator.ts";
import { CSharpCodeGenerator } from "./CSharpCodeGenerator.ts";
import { JavaScriptCodeGenerator } from "./JavaScriptCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "./CPlusPlusCodeGenerator.ts";
import { ValaCodeGenerator } from "./ValaCodeGenerator.ts";
import {
  JSONCodeGenerator,
  SExpressionCodeGenerator,
} from "./StructuredCodeGenerator.ts";
import type { CodeGenerator, RenderedSource } from "./codegen.ts";
import type { FunctionNode } from "../ast/HighLevelAST.ts";
import { generateLocatedFunction } from "./LineAddresses.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import type { ValaBindings } from "../semantics/ValaBindings.ts";
import {
  type AnalysisOptions,
  analysisOptions,
  GlobalConfig,
} from "../utils/Config.ts";
import { Logger } from "../utils/Logger.ts";
import { functionAttributeNotes } from "./FunctionAttributes.ts";

export interface RenderOptions {
  /** Emit language-specific includes, imports and package declarations. */
  includes?: boolean;
}

/** One output stream, including when pdql renders several functions. */
export class SourceRenderer {
  private previousPreamble = "";
  private readonly emittedStructs = new Set<string>();
  private readonly cSource = new CSourceContext();
  private readonly includes?: boolean;

  constructor(options: RenderOptions = {}) {
    this.includes = options.includes;
  }

  render(
    generator: CodeGenerator,
    fn: FunctionNode,
    locations = false,
  ): RenderedSource {
    const includes = this.includes ??
      (generator.recompile ||
        (generator.includes ?? GlobalConfig.getBoolean("includes") === true));
    const source: RenderedSource = generator instanceof CCodeGenerator
      ? generator.renderFunction(fn, locations, includes, this.cSource)
      : locations
      ? generateLocatedFunction(generator, fn)
      : { code: generator.generateFunction(fn) };
    if (generator instanceof JvmCodeGenerator && generator.recompile) {
      const file = new JvmSourceFile();
      file.append(generator, fn, source);
      return file.render(includes);
    }
    if (!includes) return source;
    const preamble = generator.generatePreamble?.(fn) ?? "";
    const layouts = generator instanceof CCodeGenerator && generator.recompile
      ? generator.structLayouts?.()
      : undefined;
    const records = layouts?.size
      ? cStructDeclarations(fn, layouts, this.emittedStructs)
      : "";
    const header = [preamble === this.previousPreamble ? "" : preamble, records]
      .filter(Boolean).join("\n\n");
    this.previousPreamble = preamble;
    if (!header) return source;
    const headerLines = header.split("\n").length + 1;
    return {
      code: header + "\n\n" + source.code,
      addrs: source.addrs &&
        [...Array(headerLines).fill(undefined), ...source.addrs],
      statementAddrs: source.statementAddrs &&
        [...Array(headerLines).fill(undefined), ...source.statementAddrs],
      headerLines,
    };
  }
}

const ALIASES = new Map([
  ["c++", "cpp"],
  ["cxx", "cpp"],
  ["objective-c", "objc"],
  ["kt", "kotlin"],
  ["js", "javascript"],
  ["ts", "typescript"],
  ["cs", "csharp"],
]);
export function normalizeLanguage(language: string): string {
  const name = language.toLowerCase();
  return ALIASES.get(name) ?? name;
}

/** Select once per function, including when a script changes pdqe.gotos. */
export function gotoStrategy(
  language: string,
  gotos = GlobalConfig.getString("gotos"),
): "scoped" | "portable" | undefined {
  if (gotos === "true") return;
  const lang = normalizeLanguage(language);
  if (
    ["swift", "javascript", "typescript", "java", "dart", "rust"].includes(lang)
  ) {
    return "scoped";
  }
  if (gotos === "false" || ["python", "kotlin", "vala"].includes(lang)) {
    return "portable";
  }
}

const RENDERERS: Record<
  string,
  (
    humanize: boolean,
    client: Radare2Client,
    options: AnalysisOptions,
    bindings?: ValaBindings,
    pointerBits?: number,
  ) => CodeGenerator
> = {
  c: (humanize, client, options) =>
    new CCodeGenerator(
      humanize,
      options.recompile,
      client.getStructLayouts?.bind(client),
    ),
  objc: (humanize) => new ObjectiveCCodeGenerator(humanize),
  python: () => new PythonCodeGenerator(),
  swift: (humanize, client, options, _bindings, pointerBits) =>
    new SwiftCodeGenerator(
      humanize,
      options.recompile,
      client.getMangledName?.bind(client),
      pointerBits,
    ),
  go: (humanize, _client, options) =>
    new GoCodeGenerator(humanize, options.recompile),
  rust: (humanize, _client, options) =>
    new RustCodeGenerator(humanize, options.recompile),
  dart: (humanize, client, options) =>
    new DartCodeGenerator(
      humanize,
      (off) => client.resolveDartPoolRef(off),
      (addr) => client.getDartFunctionSignature(addr),
      options.dartSmi,
    ),
  java: (humanize, client, options) =>
    new JavaCodeGenerator(
      humanize,
      (addr) => client.getJavaMethodAt(addr),
      options.recompile,
    ),
  kotlin: (humanize, client, options) =>
    new KotlinCodeGenerator(
      humanize,
      (addr) => client.getJavaMethodAt(addr),
      options.recompile,
    ),
  javascript: (humanize) => new JavaScriptCodeGenerator(humanize),
  typescript: (humanize) => new JavaScriptCodeGenerator(humanize, "ts"),
  csharp: (humanize, client) =>
    new CSharpCodeGenerator(
      humanize,
      (addr) => client.getCSharpMethodAt(addr),
      client.isDartSnapshot(),
    ),
  cpp: (humanize, client, options) =>
    new CPlusPlusCodeGenerator(
      humanize,
      (addr, name) =>
        (addr !== undefined
          ? client.getCPlusPlusFunctionAt(addr)
          : undefined) ?? client.findCPlusPlusFunction(name),
      options.recompile,
    ),
  vala: (humanize, _client, _options, bindings) =>
    new ValaCodeGenerator(bindings, humanize),
  json: () => new JSONCodeGenerator(),
  sexp: () => new SExpressionCodeGenerator(),
};

export function createRenderer(
  language: string,
  client: Radare2Client,
  bindings?: ValaBindings,
  options = analysisOptions(language),
  pointerBits?: number,
): CodeGenerator {
  const lang = normalizeLanguage(language);
  const humanize = options.humanize ??
    [
      "swift",
      "rust",
      "go",
      "dart",
      "java",
      "kotlin",
      "javascript",
      "typescript",
      "csharp",
      "cpp",
      "vala",
    ]
      .includes(lang);
  const create = Object.prototype.hasOwnProperty.call(RENDERERS, lang)
    ? RENDERERS[lang]
    : undefined;
  if (!create) {
    new Logger("Renderer").warn(
      `Unknown language '${language}', falling back to C`,
    );
  }
  const renderer = (create ?? RENDERERS.c)(
    humanize,
    client,
    options,
    bindings,
    pointerBits,
  );
  renderer.includes = options.includes;
  if (renderer instanceof CCodeGenerator) renderer.casts = options.casts;
  if (
    !["c", "cpp", "objc", "swift", "rust", "python", "json", "sexp"].includes(
      lang,
    ) && create
  ) {
    const generate = renderer.generateFunction.bind(renderer);
    renderer.generateFunction = (fn) => {
      const notes = functionAttributeNotes(fn);
      const code = generate(fn);
      if (!notes) return code;
      const newline = code.indexOf("\n");
      return newline < 0
        ? `${code} // ${notes}`
        : `${code.slice(0, newline)} // ${notes}${code.slice(newline)}`;
    };
  }
  return renderer;
}
