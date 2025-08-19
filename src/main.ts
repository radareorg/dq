// src/main.ts
// Plugin entry point integrating with radare2 via r2plugin

import plugin from "./r2plugin.js";
import { Radare2Client } from "./r2/Radare2Client.js";
import { IRBuilder } from "./analysis/IRBuilder.js";
import { Structurer } from "./analysis/Structurer.js";
import { TypePropagator } from "./analysis/TypePropagator.js";
import { CCodeGenerator } from "./codegen/CCodeGenerator.js";
import { R2Exporter } from "./export/r2export.js";
import { Logger } from "./utils/Logger.js";
import { ReachingDefsPass } from "./passes/ReachingDefsPass.js";
import { LoopRecoveryPass } from "./passes/LoopRecoveryPass.js";

const log = new Logger("main");

interface DecompilerOptions {
  target: string;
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
  // Preload radare2 type information (functions, structs, enums) so the decompiler
  // can use it when building IR and structuring.
  try {
    const ftypes = r2.getFunctionTypesJson?.();
    if (ftypes) log.info(`Loaded ${Array.isArray(ftypes)?ftypes.length:Object.keys(ftypes).length} function types`);
    const ftypesC = r2.getFunctionTypesC?.();
    if (ftypesC) log.debug(`Function types (C) length: ${ftypesC.length}`);
  } catch (e) { log.debug('Failed to load function types: ' + e); }
  try {
    const structs = r2.getStructsJson?.();
    if (structs) log.info(`Loaded struct metadata`);
    const structsC = r2.getStructsC?.();
    if (structsC) log.debug(`Structs (C) length: ${structsC.length}`);
  } catch (e) { log.debug('Failed to load structs: ' + e); }
  try {
    const enums = r2.getEnumsJson?.();
    if (enums) log.info(`Loaded enums metadata`);
    const enumsC = r2.getEnumsC?.();
    if (enumsC) log.debug(`Enums (C) length: ${enumsC.length}`);
  } catch (e) { log.debug('Failed to load enums: ' + e); }

  const irBuilder = new IRBuilder(r2);
  const irFunctions = irBuilder.buildProgramIR();

  for (const irFn of irFunctions) {
    log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);

    // Run argument recovery pass to compute snapshots used for call-arg recovery
    const rdPass = new ReachingDefsPass();
    const snapshots = rdPass.analyze(irFn);
    log.info('ReachingDefsPass produced ' + String(snapshots.size) + ' snapshots for ' + irFn.name);

    // Run loop recovery pass for diagnostics
    const lp = new LoopRecoveryPass();
    const loops = lp.analyze(irFn);
    try { log.info('loops: ' + JSON.stringify((loops || []).map((l:any)=>({header:l.header,tail:l.tail,hasInit:!!l.initInst,hasCond:!!l.condInst,hasIter:!!l.iterInst}))) ); } catch(e) {}

    const structurer = new Structurer(r2);
    // pass snapshots and loops into structurer.structure as optional parameters
    const astFn = structurer.structure(irFn, snapshots, loops);


    const typer = new TypePropagator();
    typer.propagate(astFn);

    const gen = new CCodeGenerator();
    const code = gen.generateFunction(astFn);
    
    // Handle different output formats based on options
    if (options.useJsonFormat) {
      // JSON format for codemeta annotations
      const jsonOutput = {
        name: irFn.name,
        address: `0x${irFn.addr.toString(16)}`,
        code: code
      };
      console.log(JSON.stringify(jsonOutput, null, 2));
    } else if (options.showOffset) {
      // Show offset next to output
      const lines = code.split('\n');
      let outputWithOffset = '';
      for (let i = 0; i < lines.length; i++) {
        const offset = `0x${(irFn.addr + i).toString(16)}`;
        outputWithOffset += `${offset} ${lines[i]}\n`;
      }
      console.log(outputWithOffset);
    } else if (options.addCHelpers) {
      // Add C helpers around the code
      console.log(`/* C helpers for function ${irFn.name} @ 0x${irFn.addr.toString(16)} */`);
      console.log('#include <stdint.h>');
      console.log('#include <stdlib.h>');
      console.log('\n');
      console.log(code);
      console.log('\n/* End of helpers */'); 
    } else {
      // Default output format
      console.log(code);
    }

    const exporter = new R2Exporter(r2);
    exporter.exportFunction(astFn);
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
        console.log(`Decompiling ${numInstructions} instructions (not yet implemented)`);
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
        console.log(`Decompiling ESIL expression: ${arg.slice(1).trim()} (not yet implemented)`);
        break;
      case "t":
        console.log("Running tests (not yet implemented)");
        break;
      case "f":
      case undefined:
      case "":
        runDecompiler({ target: arg });
        break;
      case "?":
        console.log(
          "Usage: pdq[?coj] - reflow, the esil based decompiler for radare2",
        );
        console.log("pdq            : decompile current function");
        console.log("pdqc           : pseudo-decompile with C helpers around");
        console.log("pdqo           : show associated offset next to decompiled output");
        console.log("pdqj           : in json format for codemeta annotations (used by frontends like iaito)");
        console.log("pdqi 100       : decompile 100 instructions");
        console.log("pdqe 1,rax,:=  : decompile given esil expression");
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

// Register plugin with radare2
plugin.unload("core", "pdq");
plugin.register("core", () => ({
  name: "pdq",
  desc: "TypeScript-based C decompiler plugin",
  call: onCommand,
}));
