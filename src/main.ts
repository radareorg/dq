// src/main.ts
// Plugin entry point integrating with radare2 via r2plugin

import plugin from "./r2plugin.ts";
import { Radare2Client } from "./r2/Radare2Client.ts";
import { IRBuilder } from "./analysis/IRBuilder.ts";
import { Structurer } from "./analysis/Structurer.ts";
import { TypePropagator } from "./analysis/TypePropagator.ts";
import { CCodeGenerator } from "./codegen/CCodeGenerator.ts";
import { PythonCodeGenerator } from "./codegen/PythonCodeGenerator.ts";
import { SwiftCodeGenerator } from "./codegen/SwiftCodeGenerator.ts";
import { R2Exporter } from "./export/r2export.ts";
import { Logger } from "./utils/Logger.ts";
import { GlobalConfig } from "./utils/Config.ts";
import { ReachingDefsPass } from "./passes/ReachingDefsPass.ts";
import { LoopRecoveryPass } from "./passes/LoopRecoveryPass.ts";
import { ConstPropPass } from "./passes/ConstPropPass.ts";
import { MemoryLiftingPass } from "./passes/MemoryLiftingPass.ts";
import { ArchModel } from "./arch/ArchUtils.ts";
import { DeadCodeElimPass } from "./passes/DeadCodeElimPass.ts";

const log = new Logger("main");

interface DecompilerOptions {
  target?: string;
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
      GlobalConfig.set("reflow.debug", level);
    }
  } catch (e) {
    // Logger level not configured yet; env probing is best-effort.
  }
  // Set logger level from config (default silences debug unless explicitly enabled)
  const dbg = GlobalConfig.getString("reflow.debug") || "info";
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

  const irBuilder = new IRBuilder(r2);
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
  r2: Radare2Client,
  options: DecompilerOptions,
): void {
  log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);

  // Apply optimization passes selected by config
  for (const p of GlobalConfig.getList("reflow.passes")) {
    switch (p.toLowerCase()) {
      case "constprop": {
        try {
          new ConstPropPass().apply(irFn);
        } catch (e) {
          log.warn("ConstProp pass failed: " + e);
        }
        break;
      }
      case "memlift": {
        try {
          new MemoryLiftingPass(ArchModel.fromRadare2(r2)).apply(irFn);
        } catch (e) {
          log.warn("MemoryLifting pass failed: " + e);
        }
        break;
      }
      case "dce": {
        try {
          new DeadCodeElimPass().apply(irFn);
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
  if (GlobalConfig.getBoolean("reflow.analysis.reachingdefs") !== false) {
    snapshots = new ReachingDefsPass().analyze(irFn);
    log.info(
      "ReachingDefsPass produced " + String(snapshots.size) +
        " snapshots for " + irFn.name,
    );
  } else {
    log.debug("Skipping ReachingDefs analysis");
  }
  let loops: any[] = [];
  if (GlobalConfig.getBoolean("reflow.analysis.loops") !== false) {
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
    } catch (e) { log.debug("suppressed: " + e); }
  } else {
    log.debug("Skipping LoopRecovery analysis");
  }

  // Lifter coverage: instructions whose ESIL had tokens the lifter does
  // not understand decompile from partial semantics — say so loudly.
  let unlifted = 0;
  for (const bb of irFn.basicBlocks.values()) {
    for (const inst of bb.instructions) {
      if ((inst as any).unlifted) unlifted++;
    }
  }
  if (unlifted > 0) {
    console.log(
      `/* reflow: ${unlifted} instruction${
        unlifted === 1 ? "" : "s"
      } with unlifted ESIL tokens; output may be incomplete */`,
    );
  }

  const astFn = new Structurer(r2).structure(irFn, snapshots, loops);

  new TypePropagator({
    getFunctionType: (name) => r2.getFunctionType?.(name),
  }).propagate(astFn);

  const lang = (GlobalConfig.getString("reflow.lang") || "C").toLowerCase();
  // Symbol humanization (demangled-name cleanup) is on by default for the
  // Swift renderer and off elsewhere; reflow.humanize overrides either way.
  const humanizeConfig = GlobalConfig.getBoolean("reflow.humanize");
  const humanize = humanizeConfig !== undefined
    ? humanizeConfig
    : lang === "swift";
  let codegen: any;
  switch (lang) {
    case "c":
      codegen = new CCodeGenerator(humanize);
      break;
    case "python":
      codegen = new PythonCodeGenerator();
      break;
    case "swift":
      codegen = new SwiftCodeGenerator(humanize);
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
    console.log(out);
    exportIfEnabled(astFn, r2);
    return;
  }

  const code = codegen.generateFunction(astFn);
  if (options.useJsonFormat) {
    // JSON format for codemeta annotations
    console.log(JSON.stringify(
      {
        name: irFn.name,
        address: `0x${irFn.addr.toString(16)}`,
        code: code,
      },
      null,
      2,
    ));
  } else if (options.showOffset) {
    // Non-C backends carry no line addresses: anchor on the function.
    console.log(
      code
        .replace(/\n$/, "")
        .split("\n")
        .map((line: string) => `0x${irFn.addr.toString(16)} ${line}`)
        .join("\n"),
    );
  } else if (options.addCHelpers) {
    // Add C helpers around the code
    console.log(
      `/* C helpers for function ${irFn.name} @ 0x${
        irFn.addr.toString(16)
      } */`,
    );
    console.log("#include <stdint.h>");
    console.log("#include <stdlib.h>");
    console.log("\n");
    console.log(code);
    console.log("\n/* End of helpers */");
  } else {
    // Default output format
    console.log(code);
  }
  exportIfEnabled(astFn, r2);
}

function exportIfEnabled(astFn: any, r2: Radare2Client): void {
  if (GlobalConfig.getBoolean("reflow.export") !== false) {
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
  return pdq(cmd.slice(3).trim());
}
function pdq(arg: string): boolean {
  try {
    switch (arg[0]) {
      case " ":
        runDecompiler({ target: arg.slice(1).trim() });
        break;
      case "i":
        const numInstructions = parseInt(arg.slice(1).trim()) || 1;
        console.log(
          `Decompiling ${numInstructions} instructions (not yet implemented)`,
        );
        break;
      case "c":
        runDecompiler({ target: arg.slice(1).trim(), addCHelpers: true });
        break;
      case "o":
        runDecompiler({ target: arg.slice(1).trim(), showOffset: true });
        break;
      case "j":
        runDecompiler({ target: arg.slice(1).trim(), useJsonFormat: true });
        break;
      case "e":
        handleConfigCommand(arg.slice(1).trim());
        break;
      case "t":
        console.log("Running tests (not yet implemented)");
        break;
      case ".":
        try {
          const r2c = new Radare2Client();
          const cur = r2c.getCurrentOffset?.();
          if (cur === null || cur === undefined) {
            console.log("Unable to determine current offset");
          } else {
            runDecompiler({ targetAddr: cur });
          }
        } catch (e) {
          console.log("Error determining current offset: " + e);
        }
        break;
      case "f":
      case undefined:
      case "":
        // Decompile current function
        try {
          const r2c = new Radare2Client();
          const cur = r2c.getCurrentOffset?.();
          if (cur === null || cur === undefined) {
            console.log("Unable to determine current offset");
          } else {
            runDecompiler({ targetAddr: cur });
          }
        } catch (e) {
          console.log("Error determining current offset: " + e);
        }
        break;
      case "a":
        // Decompile all functions
        runDecompiler({ target: arg.slice(1).trim() });
        break;
      case "?":
        console.log(
          "Usage: pdq[?acoje] - reflow, the esil based decompiler for radare2",
        );
        console.log("pdq            : decompile current function");
        console.log("pdqa           : decompile all functions");
        console.log("pdqc           : pseudo-decompile with C helpers around");
        console.log(
          "pdqo           : show associated offset next to decompiled output",
        );
        console.log(
          "pdqj           : in json format for codemeta annotations (used by frontends like iaito)",
        );
        console.log("pdqi 100       : decompile 100 instructions");
        console.log("pdqe            : list config variables");
        console.log("pdqe key        : show value for key");
        console.log("pdqe key=value  : set value for key");
        console.log("pdqe key=?      : show possible values for key");
        console.log(
          "Keys: reflow.debug=[debug|info|warn|error], reflow.lang=[C|python|swift], reflow.humanize=[true|false] (demangled-name cleanup; default on for swift), reflow.deadcode=[true|false] (dead-store/counter elimination; default on), reflow.elide.arc=[true|false] (drop ARC/exclusivity calls; default on), reflow.passes=ConstProp,MemLift,DCE,...",
        );
        break;
      default:
        console.log(`Unknown subcommand: ${arg[0]}`);
        console.log("Use pdq? for help");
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
    console.log(`No known values for ${key}`);
    return;
  }
  for (const o of opts) {
    console.log(o);
  }
}

function handleConfigCommand(expr: string): void {
  const s = expr.trim();
  // No args: list all
  if (!s) {
    console.log(GlobalConfig.toListing());
    return;
  }
  // pdqe? : show help
  if (s === "?") {
    console.log("Usage: pdqe [key][=value] - reflow configuration variables");
    console.log("pdqe            : list config variables");
    console.log("pdqe key        : show value for key");
    console.log("pdqe key?       : show possible values for key");
    console.log("pdqe key=value  : set value for key");
    console.log("pdqe key=?      : show possible values for key");
    return;
  }
  const eq = s.indexOf("=");
  // Query value: key or key?
  if (eq === -1) {
    const wantsOptions = s.endsWith("?");
    const key = wantsOptions ? s.slice(0, -1) : s;
    if (!GlobalConfig.has(key)) {
      console.log(`Unknown key: ${key}`);
      return;
    }
    if (wantsOptions) {
      printConfigOptions(key);
      return;
    }
    console.log(`${key} = ${GlobalConfig.getString(key) ?? ""}`);
    return;
  }
  // key=? : list possible values instead of setting
  const qkey = s.slice(0, eq).trim();
  if (s.slice(eq + 1).trim() === "?") {
    if (!GlobalConfig.has(qkey)) {
      console.log(`Unknown key: ${qkey}`);
      return;
    }
    printConfigOptions(qkey);
    return;
  }
  // Set key=value
  const res = GlobalConfig.setFromString(s);
  if (!res) {
    console.log("Invalid format. Use: pdqe key=value");
    return;
  }
  // Side-effects for key changes
  if (
    res.key === "reflow.debug" || res.key === "debug" ||
    res.key === "debug.level"
  ) {
    const level = String(res.value).toUpperCase();
    Logger.setLevel(level);
  }
  console.log(`${res.key} = ${GlobalConfig.getString(res.key)}`);
}

// Register plugin with radare2
plugin.unload("core", "pdq");
plugin.register("core", () => ({
  name: "pdq",
  desc: "TypeScript-based C decompiler plugin",
  call: onCommand,
}));
