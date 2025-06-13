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

const log = new Logger("main");

/**
 * Orchestrates the decompilation pipeline for a given function address or file.
 * @param target  If empty, uses the current radare2 seek; otherwise a file path or address.
 */
function runDecompiler(target: string): void {
  // 1. Open binary or use current file
  const r2 = new Radare2Client();
  /*
  if (target) {
    r2.openBinary(target);
  } else {
    const currentFile = r2pipe.r2.cmd('o?');
    r2.openBinary(currentFile);
  }

  // 2. Perform analysis in radare2
  r2.analyzeAll();
 */

  // 3. Build IR for all functions
  const irBuilder = new IRBuilder(r2);
  const irFunctions = irBuilder.buildProgramIR();

  for (const irFn of irFunctions) {
    log.info(`Decompiling function ${irFn.name} @ 0x${irFn.addr.toString(16)}`);

    // 4. Structure IR -> AST
    const structurer = new Structurer();
    const astFn = structurer.structure(irFn);

    // 5. Type inference
    const typer = new TypePropagator();
    typer.propagate(astFn);

    // 6. Code generation (C backend)
    const gen = new CCodeGenerator();
    const code = gen.generateFunction(astFn);

    // 7. Print code to console
    console.log(code);

    // 8. Export names/types/comments back to radare2
    const exporter = new R2Exporter(r2);
    exporter.exportFunction(astFn);
  }
}

/**
 * Callback for radare2 plugin commands.
 * Supports `pdk [target]` to decompile.
 */
function onCommand(cmd: string): boolean {
  if (!cmd.startsWith("pdk")) {
    return false;
  }
  return pdq(cmd.slice(3).trim());
}
function pdq(arg: string): boolean {
  //r2.cmd("e cfg.json.num=string");
  switch (arg[0]) {
    case " ":
      //parseAmount(+arg);
      console.error("TODO");
      break;
    case "i":
      console.error("TODO");
      //parseAmount(1);
      break;
    case "c":
      // Decompile with C helpers around
      try {
        runDecompiler(arg.slice(1).trim());
        // Additional C helpers logic would be added here
      } catch (err: any) {
        log.error(err.stack || err);
      }
      break;
    case "o":
      // Show associated offset next to decompiled output
      try {
        runDecompiler(arg.slice(1).trim());
        // Logic to display offsets would be added here
      } catch (err: any) {
        log.error(err.stack || err);
      }
      break;
    case "j":
      // Output in JSON format for codemeta annotations
      try {
        // Logic to generate JSON output would be added here
        runDecompiler(arg.slice(1).trim());
      } catch (err: any) {
        log.error(err.stack || err);
      }
      break;
    case "f":
    case undefined:
    case "":
      try {
        runDecompiler(arg);
      } catch (err: any) {
        log.error(err.stack || err);
      }
      break;
    case "e":
      /*
            ep.reset();
            ep.parse(arg.slice(1).trim(), r2.cmd("?v $$"));
            console.log(ep.toString());
	   */
      break;
    case "t":
      /*
            testComplex();
            testBasic();
            testConditional();
            testLoop();
            console.log(ep.toString());
            console.log("---");
            console.log(ep.toEsil());
	   */
      break;
    case "?":
      console.log(
        "Usage: pdk[?coj] - reflow, the esil based decompiler for radare2",
      );
      console.log("| pdk            : decompile current function");
      console.log("| pdkc           : pseudo-decompile with C helpers around");
      console.log("| pdko           : show associated offset next to decompiled output");
      console.log("| pdkj           : in json format for codemeta annotations (used by frontends like iaito)");
      console.log("| pdki 100       : decompile 100 instructions");
      console.log("| pdke 1,rax,:=  : decompile given esil expression");
      break;
  }
  return true;
}

// Register plugin with radare2
plugin.unload("core", "pdk");
plugin.register("core", () => ({
  name: "pdk",
  desc: "TypeScript-based C decompiler plugin",
  call: onCommand,
}));
