// src/main.ts
// Plugin entry point integrating with radare2 via r2plugin

import plugin from "./r2plugin.ts";
import { Radare2Client } from "./r2/Radare2Client.ts";
import { IRBuilder } from "./analysis/IRBuilder.ts";
import { Structurer } from "./analysis/Structurer.ts";
import { TypePropagator } from "./analysis/TypePropagator.ts";
import { CCodeGenerator } from "./codegen/CCodeGenerator.ts";
import { PythonCodeGenerator } from "./codegen/PythonCodeGenerator.ts";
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
  } catch {}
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
    const fns = [irFn];
    for (const irFnSingle of fns) {
      log.info(
        `Decompiling function ${irFnSingle.name} @ 0x${
          irFnSingle.addr.toString(16)
        }`,
      );
      // Apply optimization passes selected by config
      const passNames = GlobalConfig.getList("reflow.passes");
      for (const p of passNames) {
        switch (p.toLowerCase()) {
          case "constprop": {
            try {
              new ConstPropPass().apply(irFnSingle);
            } catch (e) {
              log.warn("ConstProp pass failed: " + e);
            }
            break;
          }
          case "memlift": {
            try {
              new MemoryLiftingPass(ArchModel.fromRadare2(r2)).apply(
                irFnSingle,
              );
            } catch (e) {
              log.warn("MemoryLifting pass failed: " + e);
            }
            break;
          }
          case "dce": {
            try {
              new DeadCodeElimPass().apply(irFnSingle);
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
      const useRD =
        GlobalConfig.getBoolean("reflow.analysis.reachingdefs") !== false;
      const useLoops =
        GlobalConfig.getBoolean("reflow.analysis.loops") !== false;
      let snapshots: any = new Map();
      if (useRD) {
        const rdPass = new ReachingDefsPass();
        snapshots = rdPass.analyze(irFnSingle);
        log.info(
          "ReachingDefsPass produced " + String(snapshots.size) +
            " snapshots for " + irFnSingle.name,
        );
      } else {
        log.debug("Skipping ReachingDefs analysis");
      }
      let loops: any[] = [];
      if (useLoops) {
        const lp = new LoopRecoveryPass();
        loops = lp.analyze(irFnSingle) || [];
        try {
          log.info(
            "loops: " +
              JSON.stringify(
                (loops || []).map((l: any) => ({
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
        } catch (e) {}
      } else {
        log.debug("Skipping LoopRecovery analysis");
      }

      const structurer = new Structurer(r2);
      // pass snapshots and loops into structurer.structure as optional parameters
      const astFn = structurer.structure(irFnSingle, snapshots, loops);

      const typer = new TypePropagator({
        getFunctionType: (name) => r2.getFunctionType?.(name),
      });
      typer.propagate(astFn);

      const lang = (GlobalConfig.getString("reflow.lang") || "C").toLowerCase();
      let codegen: any;
      switch (lang) {
        case "c":
          codegen = new CCodeGenerator();
          break;
        case "python":
          codegen = new PythonCodeGenerator();
          break;
        default:
          log.warn(`Unknown language '${lang}', falling back to C`);
          codegen = new CCodeGenerator();
          break;
      }
      const code = codegen.generateFunction(astFn);

      // Handle different output formats based on options
      if (options.useJsonFormat) {
        // JSON format for codemeta annotations
        const jsonOutput = {
          name: irFnSingle.name,
          address: `0x${irFnSingle.addr.toString(16)}`,
          code: code,
        };
        console.log(JSON.stringify(jsonOutput, null, 2));
      } else if (options.showOffset) {
        // Show offset next to output
        const lines = code.split("\n");
        let outputWithOffset = "";
        for (let i = 0; i < lines.length; i++) {
          const offset = `0x${(irFnSingle.addr + i).toString(16)}`;
          outputWithOffset += `${offset} ${lines[i]}\n`;
        }
        console.log(outputWithOffset);
      } else if (options.addCHelpers) {
        // Add C helpers around the code
        console.log(
          `/* C helpers for function ${irFnSingle.name} @ 0x${
            irFnSingle.addr.toString(16)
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

      if (GlobalConfig.getBoolean("reflow.export") !== false) {
        const exporter = new R2Exporter(r2);
        exporter.exportFunction(astFn);
      } else {
        log.debug("Export to r2 disabled by config");
      }
    }
    return;
  }

  const irFunctions = irBuilder.buildProgramIR();

  for (const irFn of irFunctions) {
    log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);
    // Apply optimization passes selected by config
    const passNames = GlobalConfig.getList("reflow.passes");
    for (const p of passNames) {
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
    const useRD =
      GlobalConfig.getBoolean("reflow.analysis.reachingdefs") !== false;
    const useLoops = GlobalConfig.getBoolean("reflow.analysis.loops") !== false;
    let snapshots: any = new Map();
    if (useRD) {
      const rdPass = new ReachingDefsPass();
      snapshots = rdPass.analyze(irFn);
      log.info(
        "ReachingDefsPass produced " + String(snapshots.size) +
          " snapshots for " + irFn.name,
      );
    } else {
      log.debug("Skipping ReachingDefs analysis");
    }
    let loops: any[] = [];
    if (useLoops) {
      const lp = new LoopRecoveryPass();
      loops = lp.analyze(irFn) || [];
      try {
        log.info(
          "loops: " +
            JSON.stringify(
              (loops || []).map((l: any) => ({
                header: l.header,
                tail: l.tail,
                hasInit: !!l.initInst,
                hasCond: !!l.condInst,
                hasIter: !!l.iterInst,
              })),
            ),
        );
      } catch (e) {}
    } else {
      log.debug("Skipping LoopRecovery analysis");
    }

    const structurer = new Structurer(r2);
    // pass snapshots and loops into structurer.structure as optional parameters
    const astFn = structurer.structure(irFn, snapshots, loops);

    const typer = new TypePropagator({
      getFunctionType: (name) => r2.getFunctionType?.(name),
    });
    typer.propagate(astFn);

    const lang = (GlobalConfig.getString("reflow.lang") || "C").toLowerCase();
    let codegen: any;
    switch (lang) {
      case "c":
        codegen = new CCodeGenerator();
        break;
      case "python":
        codegen = new PythonCodeGenerator();
        break;
      default:
        log.warn(`Unknown language '${lang}', falling back to C`);
        codegen = new CCodeGenerator();
        break;
    }
    const code = codegen.generateFunction(astFn);

    // Handle different output formats based on options
    if (options.useJsonFormat) {
      // JSON format for codemeta annotations
      const jsonOutput = {
        name: irFn.name,
        address: `0x${irFn.addr.toString(16)}`,
        code: code,
      };
      console.log(JSON.stringify(jsonOutput, null, 2));
    } else if (options.showOffset) {
      // Show offset next to output
      const lines = code.split("\n");
      let outputWithOffset = "";
      for (let i = 0; i < lines.length; i++) {
        const offset = `0x${(irFn.addr + i).toString(16)}`;
        outputWithOffset += `${offset} ${lines[i]}\n`;
      }
      console.log(outputWithOffset);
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

    if (GlobalConfig.getBoolean("reflow.export") !== false) {
      const exporter = new R2Exporter(r2);
      exporter.exportFunction(astFn);
    } else {
      log.debug("Export to r2 disabled by config");
    }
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
        console.log(
          "Keys: reflow.debug=[debug|info|warn|error], reflow.lang=[C|python], reflow.passes=ConstProp,MemLift,DCE,...",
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

function handleConfigCommand(expr: string): void {
  const s = expr.trim();
  // No args: list all
  if (!s) {
    console.log(GlobalConfig.toListing());
    return;
  }
  // Query value: key or key?
  if (!s.includes("=")) {
    const key = s.endsWith("?") ? s.slice(0, -1) : s;
    if (!GlobalConfig.has(key)) {
      console.log(`Unknown key: ${key}`);
      return;
    }
    console.log(`${key} = ${GlobalConfig.getString(key)}`);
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
