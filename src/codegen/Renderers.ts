import { GoCodeGenerator } from "./GoCodeGenerator.ts";
import { CCodeGenerator, CSourceContext } from "./CCodeGenerator.ts";
import { cStructDeclarations } from "./CStructDeclarations.ts";
import { ObjectiveCCodeGenerator } from "./ObjectiveCCodeGenerator.ts";
import { PythonCodeGenerator } from "./PythonCodeGenerator.ts";
import { SwiftCodeGenerator } from "./SwiftCodeGenerator.ts";
import { RustCodeGenerator } from "./RustCodeGenerator.ts";
import { DartCodeGenerator } from "./DartCodeGenerator.ts";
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
import { GlobalConfig } from "../utils/Config.ts";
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
      (generator.recompile || GlobalConfig.getBoolean("includes") === true);
    const source: RenderedSource = generator instanceof CCodeGenerator
      ? generator.renderFunction(fn, locations, includes, this.cSource)
      : locations
      ? generateLocatedFunction(generator, fn)
      : { code: generator.generateFunction(fn) };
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
  ["cs", "csharp"],
]);
export function normalizeLanguage(language: string): string {
  const name = language.toLowerCase();
  return ALIASES.get(name) ?? name;
}

/** Select once per function, including when a script changes pdqe.gotos. */
export function gotoStrategy(
  language: string,
): "scoped" | "portable" | undefined {
  const gotos = GlobalConfig.getString("gotos");
  if (gotos === "true") return;
  const lang = normalizeLanguage(language);
  if (["swift", "javascript", "java", "dart", "rust"].includes(lang)) {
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
    bindings?: ValaBindings,
  ) => CodeGenerator
> = {
  c: (humanize, client) =>
    new CCodeGenerator(
      humanize,
      GlobalConfig.getBoolean("recompile"),
      client.getStructLayouts?.bind(client),
    ),
  objc: (humanize) => new ObjectiveCCodeGenerator(humanize),
  python: () => new PythonCodeGenerator(),
  swift: (humanize, client) =>
    new SwiftCodeGenerator(
      humanize,
      GlobalConfig.getBoolean("recompile"),
      client.getMangledName?.bind(client),
    ),
  go: (humanize) =>
    new GoCodeGenerator(humanize, GlobalConfig.getBoolean("recompile")),
  rust: (humanize) => new RustCodeGenerator(humanize),
  dart: (humanize, client) =>
    new DartCodeGenerator(
      humanize,
      (off) => client.resolveDartPoolRef(off),
      (addr) => client.getDartFunctionSignature(addr),
    ),
  java: (humanize, client) =>
    new JavaCodeGenerator(humanize, (addr) => client.getJavaMethodAt(addr)),
  kotlin: (humanize, client) =>
    new KotlinCodeGenerator(humanize, (addr) => client.getJavaMethodAt(addr)),
  javascript: (humanize) => new JavaScriptCodeGenerator(humanize),
  csharp: (humanize, client) =>
    new CSharpCodeGenerator(
      humanize,
      (addr) => client.getCSharpMethodAt(addr),
      client.isDartSnapshot(),
    ),
  cpp: (humanize, client) =>
    new CPlusPlusCodeGenerator(
      humanize,
      (addr, name) =>
        (addr !== undefined
          ? client.getCPlusPlusFunctionAt(addr)
          : undefined) ?? client.findCPlusPlusFunction(name),
      GlobalConfig.getBoolean("recompile"),
    ),
  vala: (humanize, _client, bindings) =>
    new ValaCodeGenerator(bindings, humanize),
  json: () => new JSONCodeGenerator(),
  sexp: () => new SExpressionCodeGenerator(),
};

export function createRenderer(
  language: string,
  client: Radare2Client,
  bindings?: ValaBindings,
): CodeGenerator {
  const lang = normalizeLanguage(language);
  const humanize = GlobalConfig.getBoolean("humanize") ??
    [
      "swift",
      "rust",
      "go",
      "dart",
      "java",
      "kotlin",
      "javascript",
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
  const renderer = (create ?? RENDERERS.c)(humanize, client, bindings);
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
