// src/main.ts
// Plugin entry point integrating with radare2 via r2plugin

import plugin from "./r2plugin.ts";
import type { R2Pipe } from "./r2pipe.ts";
import { Radare2Client } from "./r2/Radare2Client.ts";
import { IRBuilder } from "./analysis/IRBuilder.ts";
import { Structurer } from "./analysis/Structurer.ts";
import { TypePropagator } from "./analysis/TypePropagator.ts";
import {
  rewriteTypedMemoryAccess,
  structLayoutsFrom,
} from "./structurer/TypedMemoryAccess.ts";
import {
  coreFoundationPrototype,
  coreFoundationTypeInfo,
  resolveCoreFoundationTypeConstraints,
  resolveCoreFoundationTypeJoin,
} from "./semantics/CoreFoundation.ts";
import { inferSwiftLiteralType } from "./semantics/SwiftTypes.ts";
import {
  combineSwiftSmallStringReturn,
  swiftABIReturnWordCount,
} from "./semantics/SwiftABI.ts";
import { isJNIType, jniPrototype, jniTypeInfo } from "./semantics/JNI.ts";
import { CCodeGenerator } from "./codegen/CCodeGenerator.ts";
import { ObjectiveCCodeGenerator } from "./codegen/ObjectiveCCodeGenerator.ts";
import { PythonCodeGenerator } from "./codegen/PythonCodeGenerator.ts";
import { SwiftCodeGenerator } from "./codegen/SwiftCodeGenerator.ts";
import { DartCodeGenerator } from "./codegen/DartCodeGenerator.ts";
import { JavaCodeGenerator } from "./codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "./codegen/KotlinCodeGenerator.ts";
import { CSharpCodeGenerator } from "./codegen/CSharpCodeGenerator.ts";
import { JavaScriptCodeGenerator } from "./codegen/JavaScriptCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "./codegen/CPlusPlusCodeGenerator.ts";
import { ValaCodeGenerator } from "./codegen/ValaCodeGenerator.ts";
import {
  JSONCodeGenerator,
  SExpressionCodeGenerator,
} from "./codegen/StructuredCodeGenerator.ts";
import { recoverValaSemantics } from "./semantics/Vala.ts";
import {
  safeValaGirPath,
  safeValaVapiPath,
  type ValaBindings,
  valaBindingsFromGir,
} from "./semantics/ValaBindings.ts";
import { inferDartLiteralType } from "./semantics/DartTypes.ts";
import { recoverHermesForIn } from "./semantics/Hermes.ts";
import { R2Exporter } from "./export/r2export.ts";
import { Logger } from "./utils/Logger.ts";
import { GlobalConfig } from "./utils/Config.ts";
import { ReachingDefsPass } from "./passes/ReachingDefsPass.ts";
import { LoopRecoveryPass } from "./passes/LoopRecoveryPass.ts";
import { ConstPropPass } from "./passes/ConstPropPass.ts";
import { MemoryLiftingPass } from "./passes/MemoryLiftingPass.ts";
import { ArchModel } from "./arch/ArchUtils.ts";
import { DeadCodeElimPass } from "./passes/DeadCodeElimPass.ts";
import { CilStackRecovery } from "./analysis/CilStackRecovery.ts";
import {
  recoverCPlusPlusRuntimeSemantics,
  splitCatchSelectorDispatch,
} from "./semantics/CPlusPlus.ts";

const log = new Logger("main");
declare var r2: R2Pipe;
declare function b64(text: string): string;

interface DecompilerOptions {
  targetAddr?: number;
  showOffset?: boolean;
  useJsonFormat?: boolean;
  addCHelpers?: boolean;
}

/**
 * Orchestrates the decompilation pipeline for a given function address or file.
 * @param options Decompiler options containing target and output format settings
 */
function runDecompiler(options: DecompilerOptions): void {
  const r2 = new Radare2Client();
  const sourceLanguage = (GlobalConfig.getString("lang") || "C").toLowerCase();
  // Honor REFLOW_DEBUG environment via r2 "%" helper
  // If set to 1/true/debug, enable debug logs; if set to a level, use it
  try {
    const envDbg = r2.getVar?.("REFLOW_DEBUG");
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
  // Preload radare2 type information (functions, structs, enums) so the decompiler
  // can use it when building IR and structuring.
  try {
    const ftypes = r2.getFunctionTypesJson?.();
    if (ftypes) {
      log.info(
        `Loaded ${
          Array.isArray(ftypes) ? ftypes.length : Object.keys(ftypes).length
        } function types`,
      );
    }
    const ftypesC = r2.getFunctionTypesC?.();
    if (ftypesC) log.debug(`Function types (C) length: ${ftypesC.length}`);
  } catch (e) {
    log.debug("Failed to load function types: " + e);
  }
  try {
    const structs = r2.getStructsJson?.();
    if (structs) log.info(`Loaded struct metadata`);
    const structsC = r2.getStructsC?.();
    if (structsC) log.debug(`Structs (C) length: ${structsC.length}`);
  } catch (e) {
    log.debug("Failed to load structs: " + e);
  }
  try {
    const enums = r2.getEnumsJson?.();
    if (enums) log.info(`Loaded enums metadata`);
    const enumsC = r2.getEnumsC?.();
    if (enumsC) log.debug(`Enums (C) length: ${enumsC.length}`);
  } catch (e) {
    log.debug("Failed to load enums: " + e);
  }

  const irBuilder = new IRBuilder(r2, sourceLanguage);
  // If a specific target address was provided, build and decompile only that function
  if (options.targetAddr !== undefined && options.targetAddr !== null) {
    const irFn = irBuilder.buildIRForFunctionAt(options.targetAddr);
    if (!irFn) {
      log.error(
        `No function found containing address 0x${
          options.targetAddr.toString(16)
        }`,
      );
      return;
    }
    decompileOne(irFn, r2, options);
    return;
  }

  for (const irFn of irBuilder.buildProgramIR()) {
    decompileOne(irFn, r2, options);
  }
}

/** Run passes, structure, generate and print one function. */
function decompileOne(
  irFn: any,
  r2Client: Radare2Client,
  options: DecompilerOptions,
): void {
  log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);
  const lang = (GlobalConfig.getString("lang") || "C").toLowerCase();

  // Apply optimization passes selected by config
  for (const p of GlobalConfig.getList("passes")) {
    switch (p.toLowerCase()) {
      case "constprop": {
        try {
          new ConstPropPass(ArchModel.fromRadare2(r2Client)).apply(irFn);
        } catch (e) {
          log.warn("ConstProp pass failed: " + e);
        }
        break;
      }
      case "memlift": {
        try {
          new MemoryLiftingPass(ArchModel.fromRadare2(r2Client)).apply(irFn);
        } catch (e) {
          log.warn("MemoryLifting pass failed: " + e);
        }
        break;
      }
      case "dce": {
        try {
          new DeadCodeElimPass(ArchModel.fromRadare2(r2Client)).apply(irFn);
        } catch (e) {
          log.warn("DeadCodeElim pass failed: " + e);
        }
        break;
      }
      case "":
        break;
      default:
        log.warn(`Unknown pass '${p}', skipping`);
        break;
    }
  }

  // Conditionally run analysis passes based on config
  let snapshots: any = new Map();
  if (GlobalConfig.getBoolean("analysis.reachingdefs") !== false) {
    snapshots = new ReachingDefsPass(ArchModel.fromRadare2(r2Client)).analyze(
      irFn,
    );
    log.info(
      "ReachingDefsPass produced " + String(snapshots.size) +
        " snapshots for " + irFn.name,
    );
  } else {
    log.debug("Skipping ReachingDefs analysis");
  }
  if (lang === "csharp" || lang === "cs") {
    // Decode CIL stack/local facts before generic loop recovery so ESIL's
    // interpreter-sp bookkeeping cannot be mistaken for a source iterator.
    new CilStackRecovery(r2Client).apply(irFn);
  }
  let loops: any[] = [];
  if (GlobalConfig.getBoolean("analysis.loops") !== false) {
    loops = new LoopRecoveryPass().analyze(irFn) || [];
    try {
      log.info(
        "loops: " +
          JSON.stringify(
            loops.map((l: any) => ({
              header: l.header,
              tail: l.tail,
              hasInit: !!l.initInst,
              hasCond: !!l.condInst,
              hasIter: !!l.iterInst,
              iterLocationKey: l.iterLocationKey,
              missingFacts: l.missingFacts,
            })),
          ),
      );
    } catch (e) {
      log.debug("suppressed: " + e);
    }
  } else {
    log.debug("Skipping LoopRecovery analysis");
  }

  // Lifter coverage: instructions whose ESIL had tokens the lifter does
  // not understand decompile from partial semantics — say so loudly. A
  // syscall's ESIL trap operator counts as understood when syscall recovery
  // is on and the platform exposes a syscall-number register: the structurer
  // models it as an explicit call rather than losing the effect.
  const syscallsHandled = GlobalConfig.getBoolean("syscalls") !== false &&
    !!r2Client.getSyscallNumberRegister?.();
  let unlifted = 0;
  for (const bb of irFn.basicBlocks.values()) {
    for (const inst of bb.instructions) {
      if (!(inst as any).unlifted) continue;
      if (
        syscallsHandled &&
        String((inst as any).opType || "").toLowerCase() === "swi"
      ) {
        continue;
      }
      unlifted++;
    }
  }
  if (unlifted > 0) {
    r2.log(
      `/* reflow: ${unlifted} instruction${
        unlifted === 1 ? "" : "s"
      } with unlifted ESIL tokens; output may be incomplete */`,
    );
  }

  const structurer = new Structurer(r2Client, {
    sourceLanguage: lang,
    ...(lang === "swift"
      ? {
        multiRegisterReturn: {
          wordCount: swiftABIReturnWordCount,
          combine: combineSwiftSmallStringReturn,
        },
      }
      : {}),
  });
  const astFn = structurer.structure(irFn, snapshots, loops);
  const pointerBits = structurer.pointerBitWidth();
  const cPlusPlusResolver = (addr: number | undefined, name: string) =>
    (addr !== undefined ? r2Client.getCPlusPlusFunctionAt(addr) : undefined) ??
      r2Client.findCPlusPlusFunction(name);
  if (/^(?:cpp|c\+\+|cxx)$/.test(lang)) {
    recoverCPlusPlusRuntimeSemantics(astFn.body, cPlusPlusResolver);
    splitCatchSelectorDispatch(astFn.body);
  }

  new TypePropagator({
    getFunctionType: (name) =>
      jniPrototype(name) ?? coreFoundationPrototype(name) ??
        r2Client.getFunctionType?.(name),
    parseType: (type) =>
      isJNIType(type)
        ? jniTypeInfo(type, pointerBits)
        : coreFoundationTypeInfo(type, pointerBits),
    pointerBits,
    isReturnRegister: (name) => structurer.isReturnRegister(name),
    isRegister: (name) => structurer.isRegister(name),
    sameRegister: (left, right) => structurer.sameRegister(left, right),
    registerBitWidth: (name) => structurer.registerBitWidth(name),
    resolveTypeConstraints: (types) =>
      resolveCoreFoundationTypeConstraints(types, pointerBits),
    joinSemanticTypes: (types) =>
      resolveCoreFoundationTypeJoin(types, pointerBits),
    inferLiteralType: lang === "swift"
      ? inferSwiftLiteralType
      : lang === "dart"
      ? inferDartLiteralType
      : undefined,
  }).propagate(astFn);
  // With types known, rewrite raw pointer derefs into struct-field/array
  // access (`*(p + 4)` -> `p->y`, `*(a + 8)` -> `a[2]`).
  rewriteTypedMemoryAccess(
    astFn.body,
    structLayoutsFrom(r2Client.getStructsJson?.()),
  );
  if (irFn.javascriptVm === "hermes") recoverHermesForIn(astFn.body);
  let valaBindings: ValaBindings | undefined;
  if (lang === "vala") {
    const path = GlobalConfig.getString("vala.gir");
    const vapi = GlobalConfig.getString("vala.vapi");
    if (path && vapi) {
      if (safeValaGirPath(path) && safeValaVapiPath(vapi)) {
        valaBindings = valaBindingsFromGir(
          r2.call(`cat ${path}`),
          r2.call(`cat ${vapi}`),
        );
      } else {log.warn(
          "vala.gir/vala.vapi require explicit .gir/.vapi paths with letters, digits, _, /, . or -",
        );}
    }
    recoverValaSemantics(astFn, valaBindings, pointerBits);
  }
  // Symbol humanization (demangled-name cleanup) is on by default for the
  // Swift, Dart, Java, JavaScript, and C# renderers and off elsewhere;
  // humanize overrides it.
  const humanizeConfig = GlobalConfig.getBoolean("humanize");
  const humanize = humanizeConfig !== undefined
    ? humanizeConfig
    : lang === "swift" || lang === "dart" || lang === "java" ||
      lang === "kotlin" || lang === "kt" ||
      lang === "javascript" || lang === "js" || lang === "csharp" ||
      lang === "cs" || lang === "cpp" || lang === "c++" || lang === "cxx" ||
      lang === "vala";
  let codegen: any;
  switch (lang) {
    case "json":
      codegen = new JSONCodeGenerator();
      break;
    case "sexp":
      codegen = new SExpressionCodeGenerator();
      break;
    case "vala":
      codegen = new ValaCodeGenerator(valaBindings, humanize);
      break;
    case "c":
      codegen = new CCodeGenerator(humanize);
      break;
    case "objc":
    case "objective-c":
      codegen = new ObjectiveCCodeGenerator(humanize);
      break;
    case "python":
      codegen = new PythonCodeGenerator();
      break;
    case "swift":
      codegen = new SwiftCodeGenerator(humanize);
      break;
    case "dart":
      codegen = new DartCodeGenerator(
        humanize,
        (off: number) => r2Client.resolveDartPoolRef(off),
        (addr: number) => r2Client.getDartFunctionSignature(addr),
      );
      break;
    case "java":
      codegen = new JavaCodeGenerator(
        humanize,
        (addr: number) => r2Client.getJavaMethodAt(addr),
      );
      break;
    case "kotlin":
    case "kt":
      codegen = new KotlinCodeGenerator(
        humanize,
        (addr: number) => r2Client.getJavaMethodAt(addr),
      );
      break;
    case "javascript":
    case "js":
      codegen = new JavaScriptCodeGenerator(humanize);
      break;
    case "csharp":
    case "cs":
      codegen = new CSharpCodeGenerator(
        humanize,
        (addr: number) => r2Client.getCSharpMethodAt(addr),
      );
      break;
    case "cpp":
    case "c++":
    case "cxx":
      codegen = new CPlusPlusCodeGenerator(humanize, cPlusPlusResolver);
      break;
    default:
      log.warn(`Unknown language '${lang}', falling back to C`);
      codegen = new CCodeGenerator(humanize);
      break;
  }

  if (options.showOffset && codegen instanceof CCodeGenerator) {
    // Real statement addresses (top-level granularity); synthetic lines
    // show padding instead of an invented offset.
    const { code, addrs } = codegen.generateFunctionWithLineAddrs(astFn);
    const lines = code.replace(/\n$/, "").split("\n");
    const out = lines
      .map((line: string, i: number) => {
        const addr = addrs[i];
        const prefix = addr !== undefined
          ? `0x${addr.toString(16)}`
          : "".padEnd(2 + irFn.addr.toString(16).length);
        return `${prefix} ${line}`;
      })
      .join("\n");
    printCode(out);
    exportIfEnabled(astFn, r2Client);
    return;
  }

  const code = codegen.generateFunction(astFn);
  if (options.useJsonFormat) {
    // JSON format for codemeta annotations
    r2.log(JSON.stringify(
      {
        name: irFn.name,
        address: `0x${irFn.addr.toString(16)}`,
        code: code,
      },
      null,
      2,
    ));
  } else if (lang === "json" || lang === "sexp") {
    // Machine-readable documents carry their own addresses. Never decorate
    // them with highlighting, offset prefixes, or C helpers.
    r2.log(code);
  } else if (options.showOffset) {
    // Non-C backends carry no line addresses: anchor on the function.
    printCode(
      code
        .replace(/\n$/, "")
        .split("\n")
        .map((line: string) => `0x${irFn.addr.toString(16)} ${line}`)
        .join("\n"),
    );
  } else if (options.addCHelpers) {
    // Add C helpers around the code
    printCode([
      `/* C helpers for function ${irFn.name} @ 0x${irFn.addr.toString(16)} */`,
      "#include <stdint.h>",
      "#include <stdlib.h>",
      "\n",
      code,
      "\n/* End of helpers */",
    ].join("\n"));
  } else {
    // Default output format
    printCode(code);
  }
  exportIfEnabled(astFn, r2Client);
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

function exportIfEnabled(astFn: any, r2: Radare2Client): void {
  if (GlobalConfig.getBoolean("export") !== false) {
    new R2Exporter(r2).exportFunction(astFn);
  } else {
    log.debug("Export to r2 disabled by config");
  }
}

/**
 * Callback for radare2 plugin commands.
 * Supports `pdq [target]` to decompile.
 */
function onCommand(cmd: string): boolean {
  if (!cmd.startsWith("pdq")) {
    return false;
  }
  return pdq(cmd.slice(3));
}
/**
 * `pdq[cjo] [target]`: an explicit target names a function (address, flag
 * or symbol such as `main`); none means the function at the current seek.
 */
function decompileTarget(
  target: string,
  options: DecompilerOptions = {},
): void {
  const r2c = new Radare2Client();
  const addr = target ? r2c.resolveAddress(target) : r2c.getCurrentOffset();
  // `?v` yields 0 for an unknown flag; only a literal zero means address 0.
  if (addr === null || (addr === 0 && target && !/^0x0*$|^0+$/.test(target))) {
    r2.log(
      target
        ? `Cannot resolve '${target}'`
        : "Unable to determine current offset",
    );
    return;
  }
  runDecompiler({ ...options, targetAddr: addr });
}

function pdq(arg: string): boolean {
  const target = arg.slice(1).trim();
  try {
    switch (arg[0]) {
      case "i":
        const numInstructions = parseInt(target) || 1;
        r2.log(
          `Decompiling ${numInstructions} instructions (not yet implemented)`,
        );
        break;
      case "c":
        decompileTarget(target, { addCHelpers: true });
        break;
      case "o":
        decompileTarget(target, { showOffset: true });
        break;
      case "j":
        decompileTarget(target, { useJsonFormat: true });
        break;
      case "e":
        handleConfigCommand(target);
        break;
      case "t":
        r2.log("Running tests (not yet implemented)");
        break;
      case " ":
      case ".":
      case "f":
      case undefined:
      case "":
        decompileTarget(target);
        break;
      case "a":
        // Decompile all functions
        runDecompiler({});
        break;
      case "?":
        r2.log(
          "Usage: pdq[?acoje] - reflow, the esil based decompiler for radare2",
        );
        r2.log("pdq            : decompile current function");
        r2.log("pdqa           : decompile all functions");
        r2.log("pdqc           : pseudo-decompile with C helpers around");
        r2.log(
          "pdqo           : show associated offset next to decompiled output",
        );
        r2.log(
          "pdqj           : in json format for codemeta annotations (used by frontends like iaito)",
        );
        r2.log("pdqi 100       : decompile 100 instructions");
        r2.log("pdqe            : list config variables");
        r2.log("pdqe.key        : show value for key");
        r2.log("pdqe.key=value  : set value for key");
        r2.log("pdqe.key=?      : show possible values for key");
        r2.log("pdqe.color=false : disable syntax highlighting (default on)");
        r2.log(
          "Keys: debug=[debug|info|warn|error], lang=[C|cpp|objc|python|swift|dart|java|kotlin|js|csharp|vala|json|sexp], humanize=[true|false] (symbol cleanup; default on for cpp/swift/dart/java/kotlin/js/csharp/vala), vala.gir=path, vala.vapi=path (matching native/source method bindings), dart.smi=[true|false] (decode tagged small integers; default on), deadcode=[true|false] (dead-store/counter elimination; default on), elide.arc=[true|false] (drop ARC/exclusivity calls; default on), trycatch=[true|false] (use exception-region facts to synthesize try/catch; default on), syscalls=[true|false] (recover inline syscalls into named calls; default on), inline.gotos=N (maximum return-tail statements duplicated at gotos; 0 disables), passes=ConstProp,MemLift,DCE,...",
        );
        break;
      default:
        r2.log(`Unknown subcommand: ${arg[0]}`);
        r2.log("Use pdq? for help");
        break;
    }
  } catch (err: any) {
    log.error(err.stack || err);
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
    r2.log("Usage: pdqe.key[=value] - reflow configuration variables");
    r2.log("pdqe            : list config variables");
    r2.log("pdqe.lang       : show value for lang");
    r2.log("pdqe.lang?      : show possible values for lang");
    r2.log("pdqe.lang=swift : set lang");
    r2.log("pdqe.lang=?     : show possible values for lang");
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

// Register plugin with radare2
plugin.unload("core", "pdq");
plugin.register("core", () => ({
  name: "pdq",
  desc: "TypeScript-based C decompiler plugin",
  call: onCommand,
}));
