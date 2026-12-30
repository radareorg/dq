import { stackLocations } from "./export/StackLocations.ts";
import { parseScriptCommand } from "./api/ScriptCommand.ts";
import { type RenderOptions, SourceRenderer } from "./codegen/Renderers.ts";
import { JvmCodeGenerator } from "./codegen/JvmCodeGenerator.ts";
import { JvmSourceFile } from "./codegen/JvmSourceFile.ts";
import { GoCodeGenerator, GoSourceFile } from "./codegen/GoCodeGenerator.ts";
import type { RenderedSource } from "./codegen/codegen.ts";
import type { R2Pipe } from "./r2pipe.ts";
import { Radare2Client } from "./r2/Radare2Client.ts";
import { assemblyView } from "./codegen/AssemblyView.ts";
import { analysisCommands } from "./export/AnalysisExport.ts";
import { R2Exporter } from "./export/r2export.ts";
import { Logger } from "./utils/Logger.ts";
import { GlobalConfig } from "./utils/Config.ts";
import { type Decompilation, Decompiler } from "./engine/Decompiler.ts";
import { verifyCommand } from "./verify/Plugin.ts";
import { ScriptSession } from "./api/Script.ts";
import { VERSION } from "./version.ts";
const log = new Logger("main");
declare var r2: R2Pipe;
declare function b64(text: string): string;

interface DecompilerOptions extends RenderOptions {
  targetAddrs?: readonly number[];
  showOffset?: boolean;
  showAssembly?: boolean;
  useJsonFormat?: boolean;
  analysisOutput?: "replay" | "preview";
  script?: ScriptSession;
}

/**
 * Orchestrates the decompilation pipeline for a given function address or file.
 * @param options Decompiler options containing target and output format settings
 */
function runDecompiler(
  options: DecompilerOptions,
  r2Client = new Radare2Client(),
): void {
  const sourceLanguage = (GlobalConfig.getString("lang") || "C").toLowerCase();
  // Honor REFLOW_DEBUG environment via r2 "%" helper
  // If set to 1/true/debug, enable debug logs; if set to a level, use it
  try {
    const envDbg = r2Client.getVar?.("REFLOW_DEBUG");
    if (envDbg) {
      const val = String(envDbg).trim().toLowerCase();
      let level = "debug";
      if (val === "1" || val === "true" || val === "yes" || val === "on") {
        level = "debug";
      } else if (
        val === "0" || val === "false" || val === "no" || val === "off"
      ) level = "info";
      else if (
        val === "debug" || val === "info" || val === "warn" || val === "error"
      ) level = val;
      GlobalConfig.set("debug", level);
    }
  } catch (e) {
    // Logger level not configured yet; env probing is best-effort.
  }
  // Set logger level from config (default silences debug unless explicitly enabled)
  const dbg = GlobalConfig.getString("debug") || "info";
  Logger.setLevel(dbg);
  if (!options.analysisOutput && exportMode(options) === "preview") {
    options = { ...options, analysisOutput: "preview" };
  }
  const engine = new Decompiler(r2Client, sourceLanguage);
  const results = options.targetAddrs !== undefined
    ? engine.decompileMany(options.targetAddrs, options.script?.hooks)
    : engine.decompileAll(options.script?.hooks);
  if (options.script?.hasSummary) {
    let count = 0;
    for (const result of results) {
      exportIfEnabled(result, r2Client, exportMode(options));
      count++;
    }
    r2.log(options.script.finish(count));
    return;
  }
  const output = new SourceRenderer(options);
  const goFile =
    !options.script && !options.analysisOutput && sourceLanguage === "go" &&
      GlobalConfig.getBoolean("recompile") &&
      (options.targetAddrs?.length ?? 0) > 1
      ? new GoSourceFile()
      : undefined;
  const jvmFile =
    !options.script && !options.analysisOutput && !options.useJsonFormat &&
      !options.showOffset && !options.showAssembly &&
      ["java", "kotlin", "kt"].includes(sourceLanguage) &&
      GlobalConfig.getBoolean("recompile") && options.targetAddrs?.length !== 1
      ? new JvmSourceFile()
      : undefined;
  // Export can rename a Mach-O helper (sym._foo -> foo). Resolve the
  // selected C callers against the same names as their definitions.
  // Unbounded pdql still streams one function at a time.
  const batch = !options.script && sourceLanguage === "c" &&
      (options.targetAddrs?.length ?? 0) > 1 &&
      exportMode(options) === "force"
    ? [...results]
    : results;
  for (const result of batch) {
    // Whole-class analysis also lists external JVM imports as functions.
    // They have no bytecode body to emit. Honor explicit targets as usual.
    if (
      jvmFile && !options.targetAddrs && result.ir.name.startsWith("sym.imp.")
    ) continue;
    decompileOne(result, r2Client, options, output, goFile, jvmFile);
  }
  if (goFile) r2.log(goFile.render());
  if (jvmFile) r2.log(jvmFile.render(options.includes).code);
}

/** Render and optionally export a completed engine result. */
function decompileOne(
  result: Decompilation,
  r2Client: Radare2Client,
  options: DecompilerOptions,
  output: SourceRenderer,
  goFile?: GoSourceFile,
  jvmFile?: JvmSourceFile,
): void {
  const {
    ir: irFn,
    ast: astFn,
    renderer: codegen,
    language: lang,
    diagnostics,
  } = result;
  if (options.analysisOutput) {
    for (const command of analysisCommands(result, options.analysisOutput)) {
      r2.log(command);
    }
    return;
  }
  const custom = options.script?.render(result);
  const mode = exportMode(options);
  const sourceOutput = custom
    ? custom.format === "source"
    : lang !== "json" && lang !== "sexp";
  if (sourceOutput && !options.useJsonFormat) {
    for (const diagnostic of diagnostics) r2.log(diagnostic);
  }
  if (!custom && jvmFile && codegen instanceof JvmCodeGenerator) {
    jvmFile.append(codegen, astFn);
    exportIfEnabled(result, r2Client, mode);
    return;
  }
  if (goFile && codegen instanceof GoCodeGenerator) {
    goFile.append(codegen, astFn);
    exportIfEnabled(result, r2Client, mode);
    return;
  }
  const rendered: RenderedSource = custom ?? output.render(
    codegen,
    astFn,
    sourceOutput &&
      (options.showOffset || options.showAssembly ||
        options.useJsonFormat && lang === "c"),
  );
  const { code } = rendered;
  if (options.useJsonFormat) {
    // Only actual instruction starts can attest a statement. Synthetic
    // display addresses used in the offset column have no such origin.
    const instructions = new Set<number>();
    if (rendered.statementAddrs) {
      for (const block of irFn.basicBlocks.values()) {
        for (const inst of block.instructions) instructions.add(inst.addr);
      }
    }
    const lineAddresses = rendered.statementAddrs?.map((addr) =>
      addr !== undefined && instructions.has(addr)
        ? "0x" + addr.toString(16)
        : null
    );
    r2.log(JSON.stringify(
      {
        name: irFn.name,
        address: `0x${irFn.addr.toString(16)}`,
        origin: irFn.attributes.origin,
        module: irFn.attributes.module,
        object: irFn.attributes.object,
        code: code,
        lineAddresses,
        stackLocations: !custom && lang === "c"
          ? stackLocations(irFn, astFn)
          : undefined,
        ...(diagnostics.length ? { diagnostics } : {}),
      },
      null,
      2,
    ));
  } else if (!sourceOutput) {
    // Machine-readable documents carry their own addresses. Never decorate
    // them with highlighting or offset prefixes.
    r2.log(code);
  } else if (options.showAssembly) {
    printCode(assemblyView(
      rendered,
      [
        ...new Set([
          irFn.addr,
          ...astFn.inlineOrigins?.map(([addr]) => addr) ?? [],
        ]),
      ]
        .flatMap((addr) => r2Client.getFunctionDisassembly(addr)),
    ));
  } else if (options.showOffset) {
    // Synthetic lines have no instruction origin.
    printCode(
      code
        .replace(/\n$/, "")
        .split("\n")
        .map((line: string, index: number) => {
          const addr = rendered.addrs?.[index];
          const prefix = addr !== undefined
            ? `0x${addr.toString(16)}`
            : "".padEnd(2 + irFn.addr.toString(16).length);
          return `${prefix} ${line}`;
        })
        .join("\n"),
    );
  } else if (!custom && codegen.recompile) {
    // Keep redirected source free of terminal color sequences.
    r2.log(code);
  } else {
    // Default output format
    printCode(code);
  }
  exportIfEnabled(result, r2Client, mode);
}

function printCode(code: string): void {
  if (
    GlobalConfig.getBoolean("color") !== false &&
    Number(r2.cmd("e scr.color").trim()) > 0
  ) {
    // Encode source so strings and symbols cannot become r2 commands.
    r2.log(r2.cmd(`?e: ${b64(code)}~:))`));
  } else {
    r2.log(code);
  }
}

function exportMode(options: DecompilerOptions) {
  if (options.script) {
    return options.script.api.exportMetadata === true ? "force" : "off";
  }
  const mode = GlobalConfig.getString("export");
  if (mode === "preview" || mode === "safe" || mode === "force") return mode;
  return GlobalConfig.getBoolean("export") ? "force" : "off";
}

function exportIfEnabled(
  result: Decompilation,
  client: Radare2Client,
  mode: ReturnType<typeof exportMode>,
): void {
  if (mode === "off") return;
  if (mode === "force") new R2Exporter(client).exportFunction(result.ast);
  if (mode === "safe" || GlobalConfig.getBoolean("export.analysis") === true) {
    for (const command of analysisCommands(result, "apply")) {
      client.cmd(command);
    }
  }
}

/**
 * `pdq[acjo] [target]`: an explicit target names a function (address, flag
 * or symbol such as `main`); none means the function at the current seek.
 * `pdql` supplies a list of targets to the same resolver.
 */
function decompileTargets(
  target: string | readonly string[],
  options: DecompilerOptions = {},
): void {
  const r2c = new Radare2Client();
  const addresses: number[] = [];
  for (const name of typeof target === "string" ? [target] : target) {
    const addr = name ? r2c.resolveAddress(name) : r2c.getCurrentOffset();
    // `?v` yields 0 for an unknown flag; only a literal zero means address 0.
    if (addr === null || (addr === 0 && name && !/^0x0*$|^0+$/.test(name))) {
      r2.log(
        name
          ? `Cannot resolve '${name}'`
          : "Unable to determine current offset",
      );
      return;
    }
    addresses.push(addr);
  }
  runDecompiler({ ...options, targetAddrs: addresses }, r2c);
}

let running = false;
export function pdq(arg: string): boolean {
  if (running) {
    r2.log("Recursive pdq invocation is not supported");
    return true;
  }
  running = true;
  const target = arg.slice(1).trim();
  try {
    switch (arg[0]) {
      case "v":
        verifyCommand(r2, arg.slice(1));
        break;
      case "-":
        if (target === "v") r2.log(`r2dq ${VERSION}`);
        else {
          r2.log(`Unknown subcommand: ${arg[0]}${arg[1] ?? ""}`);
          r2.log("Use pdq? for help");
        }
        break;
      case "i":
        const numInstructions = parseInt(target) || 1;
        r2.log(
          `Decompiling ${numInstructions} instructions (not yet implemented)`,
        );
        break;
      case "*":
        if (target.startsWith("*")) {
          decompileTargets(target.slice(1).trim(), {
            analysisOutput: "preview",
          });
        } else decompileTargets(target, { analysisOutput: "replay" });
        break;
      case "c":
        decompileTargets(target, { includes: true });
        break;
      case "o":
        decompileTargets(target, { showOffset: true });
        break;
      case "j":
        decompileTargets(target, { useJsonFormat: true });
        break;
      case "e":
        handleConfigCommand(target);
        break;
      case "t":
        r2.log("Running tests (not yet implemented)");
        break;
      case "l":
      case ".": {
        const batch = arg[0] === "l";
        if (batch && arg[1] !== ".") {
          if (target) decompileTargets(target.split(/\s+/));
          else runDecompiler({});
          break;
        }
        if (!target) {
          decompileTargets("");
          break;
        }
        const { path, targets, args } = parseScriptCommand(
          batch ? target.slice(1).trim() : target,
          batch,
        );
        const script = new ScriptSession(path, r2.fload(path), r2, args);
        if (batch && !targets.length) runDecompiler({ script });
        else decompileTargets(batch ? targets : "", { script });
        break;
      }
      case " ":
      case "f":
      case undefined:
      case "":
        decompileTargets(target);
        break;
      case "a":
        decompileTargets(target, { showAssembly: true });
        break;
      case "?":
        r2.log(
          `Usage: pdq[?*acojlev] - r2dq ${VERSION}, the ESIL-based decompiler for radare2`,
        );
        r2.log(
          "pdq** [target] : preview pending analysis writes and conflicts",
        );
        r2.log("pdq            : decompile current function");
        r2.log("pdq-v          : show the r2dq version");
        r2.log(
          "pdq* [target]  : print analysis commands for replay without exporting",
        );
        r2.log(
          "pdqe.export=false|preview|safe|force (true aliases force)",
        );
        r2.log(
          "pdqe.export.analysis=true : fill missing analysis metadata during export",
        );
        r2.log(
          "pdqa [target]  : show assembly and decompiled code side by side",
        );
        r2.log(
          "pdql [targets] : decompile listed functions, or all when omitted",
        );
        r2.log(
          "pdql. script.js [targets...] [-- args...] : share one script across functions",
        );
        r2.log("pdq. script.js [-- args...] : run a script with pdq.args");
        r2.log(
          "pdqc [target]  : decompile with language-specific includes or imports",
        );
        r2.log(
          "pdqo           : show associated offset next to decompiled output",
        );
        r2.log(
          "pdqj           : in json format for codemeta annotations (used by frontends like iaito)",
        );
        r2.log("pdqv?          : verify contracts and solve SMT queries");
        r2.log("pdqi 100       : decompile 100 instructions");
        r2.log("pdqe            : list config variables");
        r2.log("pdqe.key        : show value for key");
        r2.log("pdqe.key=value  : set value for key");
        r2.log("pdqe.key=?      : show possible values for key");
        r2.log("pdqe.color=false : disable syntax highlighting (default on)");
        r2.log(
          "pdqe.includes=true : show includes, imports and package declarations (default off)",
        );
        r2.log(
          "pdqe.recompile=true : prepare C, C++, Swift, Go, Java or Kotlin for recompilation (default off)",
        );
        r2.log(
          "pdqe.inline=true : expand calls marked with afia+ inline (default off)",
        );
        r2.log(
          "pdqe.gotos=auto : keep residual jumps for languages with goto (true to keep, false to structure)",
        );
        r2.log(
          "Keys: debug=[debug|info|warn|error], lang=[C|cpp|objc|python|swift|rust|go|dart|java|kotlin|js|csharp|vala|json|sexp], humanize=[true|false] (symbol cleanup; default on for cpp/swift/rust/go/dart/java/kotlin/js/csharp/vala), vala.gir=path, vala.vapi=path (matching native/source method bindings), dart.smi=[true|false] (decode tagged small integers; default on), deadcode=[true|false] (dead-store/counter elimination; default on), elide.arc=[true|false] (drop ARC/exclusivity calls; default on), trycatch=[true|false] (use exception-region facts to synthesize try/catch; default on), syscalls=[true|false] (recover inline syscalls into named calls; default on), inline.gotos=N (maximum return-tail statements duplicated at gotos; 0 disables), passes=ConstProp,MemLift,DCE,...",
        );
        break;
      default:
        r2.log(`Unknown subcommand: ${arg[0]}`);
        r2.log("Use pdq? for help");
        break;
    }
  } catch (err: any) {
    log.error(err.message || String(err));
    if (err.stack) log.debug(err.stack);
  } finally {
    running = false;
  }
  return true;
}

function printConfigOptions(key: string): void {
  const opts = GlobalConfig.getOptions(key);
  if (!opts) {
    r2.log(`No known values for ${key}`);
    return;
  }
  for (const o of opts) {
    r2.log(o);
  }
}

function handleConfigCommand(expr: string): void {
  const s = expr.trim();
  // No args: list all
  if (!s) {
    r2.log(
      GlobalConfig.entries().map(([key, value]) => `${key} = ${String(value)}`)
        .join("\n"),
    );
    return;
  }
  // pdqe? : show help
  if (s === "?") {
    r2.log("Usage: pdqe.key[=value] - r2dq configuration variables");
    r2.log("pdqe            : list config variables");
    r2.log("pdqe.lang       : show value for lang");
    r2.log("pdqe.lang?      : show possible values for lang");
    r2.log("pdqe.lang=swift : set lang");
    r2.log("pdqe.lang=?     : show possible values for lang");
    r2.log(
      "pdqe.includes=true : show includes, imports and package declarations (default off)",
    );
    r2.log(
      "pdqe.recompile=true : prepare C, C++, Swift, Go, Java or Kotlin for recompilation (default off)",
    );
    return;
  }
  if (!s.startsWith(".")) {
    r2.log("Invalid syntax. Use: pdqe.<key>[=value]");
    return;
  }
  const setting = s.slice(1).trim();
  if (!setting) {
    r2.log("Invalid syntax. Use: pdqe.<key>[=value]");
    return;
  }
  const eq = setting.indexOf("=");
  // Query value: key or key?
  if (eq === -1) {
    const wantsOptions = setting.endsWith("?");
    const key = wantsOptions ? setting.slice(0, -1) : setting;
    if (!GlobalConfig.has(key)) {
      r2.log(`Unknown key: ${key}`);
      return;
    }
    if (wantsOptions) {
      printConfigOptions(key);
      return;
    }
    r2.log(`${key} = ${GlobalConfig.getString(key) ?? ""}`);
    return;
  }
  // key=? : list possible values instead of setting
  const qkey = setting.slice(0, eq).trim();
  if (setting.slice(eq + 1).trim() === "?") {
    if (!GlobalConfig.has(qkey)) {
      r2.log(`Unknown key: ${qkey}`);
      return;
    }
    printConfigOptions(qkey);
    return;
  }
  // Set key=value
  if (!GlobalConfig.has(qkey)) {
    r2.log(`Unknown key: ${qkey}`);
    return;
  }
  const res = GlobalConfig.setFromString(
    `${qkey}=${setting.slice(eq + 1)}`,
  );
  if (!res) {
    r2.log("Invalid format. Use: pdqe.lang=swift");
    return;
  }
  // Side-effects for key changes
  if (
    res.key === "debug" || res.key === "debug.level"
  ) {
    const level = String(res.value).toUpperCase();
    Logger.setLevel(level);
  }
  r2.log(
    `${res.key} = ${GlobalConfig.getString(res.key)}`,
  );
}
