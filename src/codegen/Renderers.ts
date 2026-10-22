import { CCodeGenerator } from "./CCodeGenerator.ts";
import { ObjectiveCCodeGenerator } from "./ObjectiveCCodeGenerator.ts";
import { PythonCodeGenerator } from "./PythonCodeGenerator.ts";
import { SwiftCodeGenerator } from "./SwiftCodeGenerator.ts";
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
import type { CodeGenerator } from "./codegen.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import type { ValaBindings } from "../semantics/ValaBindings.ts";
import { GlobalConfig } from "../utils/Config.ts";
import { Logger } from "../utils/Logger.ts";

const ALIASES: Record<string, string> = {
  "c++": "cpp",
  cxx: "cpp",
  "objective-c": "objc",
  kt: "kotlin",
  js: "javascript",
  cs: "csharp",
};
export function normalizeLanguage(language: string): string {
  const name = language.toLowerCase();
  return ALIASES[name] ?? name;
}

export function createRenderer(
  language: string,
  client: Radare2Client,
  bindings?: ValaBindings,
): CodeGenerator {
  const lang = normalizeLanguage(language);
  const humanize = GlobalConfig.getBoolean("humanize") ??
    ["swift", "dart", "java", "kotlin", "javascript", "csharp", "cpp", "vala"]
      .includes(lang);
  const factories: Record<string, () => CodeGenerator> = {
    c: () => new CCodeGenerator(humanize),
    objc: () => new ObjectiveCCodeGenerator(humanize),
    python: () => new PythonCodeGenerator(),
    swift: () => new SwiftCodeGenerator(humanize),
    dart: () =>
      new DartCodeGenerator(
        humanize,
        (off) => client.resolveDartPoolRef(off),
        (addr) => client.getDartFunctionSignature(addr),
      ),
    java: () =>
      new JavaCodeGenerator(humanize, (addr) => client.getJavaMethodAt(addr)),
    kotlin: () =>
      new KotlinCodeGenerator(humanize, (addr) => client.getJavaMethodAt(addr)),
    javascript: () => new JavaScriptCodeGenerator(humanize),
    csharp: () =>
      new CSharpCodeGenerator(
        humanize,
        (addr) => client.getCSharpMethodAt(addr),
      ),
    cpp: () =>
      new CPlusPlusCodeGenerator(
        humanize,
        (addr, name) =>
          (addr !== undefined
            ? client.getCPlusPlusFunctionAt(addr)
            : undefined) ?? client.findCPlusPlusFunction(name),
      ),
    vala: () => new ValaCodeGenerator(bindings, humanize),
    json: () => new JSONCodeGenerator(),
    sexp: () => new SExpressionCodeGenerator(),
  };
  const create = Object.prototype.hasOwnProperty.call(factories, lang)
    ? factories[lang]
    : undefined;
  if (!create) {
    new Logger("Renderer").warn(
      `Unknown language '${language}', falling back to C`,
    );
  }
  return (create ?? factories.c)();
}
