// src/main.ts
// Plugin entry point integrating with radare2 via r2plugin

import * as r2pipe from './r2pipe.js';
import plugin from './r2plugin.js';
import { Radare2Client } from './r2/Radare2Client';
import { IRBuilder } from './analysis/IRBuilder';
import { Structurer } from './analysis/Structurer';
import { TypePropagator } from './analysis/TypePropagator';
import { CCodeGenerator } from './codegen/CCodeGenerator';
import { R2Exporter } from './export/r2export';
import { Logger } from './utils/Logger';

const log = new Logger('main');

/**
 * Orchestrates the decompilation pipeline for a given function address or file.
 * @param target  If empty, uses the current radare2 seek; otherwise a file path or address.
 */
async function runDecompiler(target: string) {
  // 1. Open binary or use current file
  const r2 = new Radare2Client();
  if (target) {
    await r2.openBinary(target);
  } else {
    const currentFile = await new Promise<string>(res =>
      r2pipe.r2 // open('', (err: any, r2p: any) => r2p.cmd('o?', res))
    );
    await r2.openBinary(currentFile);
  }

  // 2. Perform analysis in radare2
  await r2.analyzeAll();

  // 3. Build IR for all functions
  const irBuilder = new IRBuilder(r2);
  const irFunctions = await irBuilder.buildProgramIR();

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
    await exporter.exportFunction(astFn);
  }
}

/**
 * Callback for radare2 plugin commands.
 * Supports `pdc [target]` to decompile.
 */
function onCommand(cmd: string): boolean {
  if (!cmd.startsWith('pdk')) {
    return false;
  }
  const arg = cmd.slice(3).trim();
  runDecompiler(arg).catch((err: any) => log.error(err.stack || err));
  return true;
}

// Register plugin with radare2
plugin.unload('core', 'pdk');
plugin.plugin('core', () => ({
  name: 'pdk',
  desc: 'TypeScript-based C decompiler plugin',
  call: onCommand,
}));

