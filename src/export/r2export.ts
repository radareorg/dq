// src/export/r2export.ts
// -----------------------------------------------------------------------------
// Exports decompiler results (names, types, comments) back to radare2 via r2pipe
// Commands used: afn, afs, afvn, afvt, CCu
// -----------------------------------------------------------------------------

import { Radare2Interface } from "../r2/RadareInterface.ts";
import { FunctionNode, VariableDeclNode } from "../ast/HighLevelAST.ts";
import { FunctionType } from "../ir/IRTypes.ts";
import { Logger } from "../utils/Logger.ts";

export class R2Exporter {
  private log = new Logger("R2Export");
  constructor(private r2: Radare2Interface) {}

  /**
   * Export all metadata for a function: rename, signature, variables, comments
   */
  exportFunction(fn: FunctionNode): void {
    const entry = fn.addrRange[0];
    const addrHex = `0x${entry.toString(16)}`;

    // 1. Rename function
    this.log.info(`Renaming function at ${addrHex} -> ${fn.name}`);
    this.exec(`afn ${fn.name} ${addrHex}`);

    // 2. Set function signature
    const sig = this.formatSignature(fn.signature as FunctionType);
    this.log.info(`Setting signature at ${addrHex}: ${sig}`);
    this.exec(`afs ${addrHex} ${sig}`);

    // 3. Variables: find all VariableDeclNode in function body. Only the
    // declarations backed by a variable r2 tracks (afvj names) can be
    // exported; synthesized register declarations (w22, x8, ...) have no
    // r2 counterpart and afvn/afvt on them just print errors.
    const r2VarNames = this.functionVarNames(addrHex);
    const varDecls: VariableDeclNode[] = [];
    this.collectVariables(fn.body, varDecls);
    for (const vd of varDecls) {
      const vaddr = vd.addrRange[0];
      // Skip variables with invalid addresses (not properly tracked during structuring)
      if (vaddr === 0) {
        this.log.debug(`Skipping var ${vd.name} with invalid address`);
        continue;
      }
      if (!r2VarNames.has(vd.name)) {
        this.log.debug(`Skipping ${vd.name}: not an r2 function variable`);
        continue;
      }
      this.log.info(`Setting var type of ${vd.name}: ${vd.typeDesc.name}`);
      this.exec(`afvt ${vd.name} ${vd.typeDesc.name} @ ${addrHex}`);
    }

    // 4. Annotations/comments: traverse AST and emit CCu
    this.collectAnnotations(fn, (text, [start]) => {
      const hex = `0x${start.toString(16)}`;
      this.log.info(`Comment at ${hex}: ${text}`);
      this.exec(`CCu ${JSON.stringify(text)} @ ${hex}`);
    });
  }

  /** Names of the function's variables as r2 knows them (afvj). */
  private functionVarNames(addrHex: string): Set<string> {
    const names = new Set<string>();
    try {
      const runcmd = (this.r2 as any).cmd as (c: string) => string;
      if (typeof runcmd !== "function") return names;
      const vars = JSON.parse(runcmd.call(this.r2, `afvj @ ${addrHex}`));
      for (const kind of ["bp", "sp", "reg", "stack"]) {
        for (const v of vars?.[kind] ?? []) {
          if (typeof v?.name === "string") names.add(v.name);
        }
      }
    } catch (e) {
      this.log.debug("afvj failed: " + e);
    }
    return names;
  }

  /** Execute a radare2 command via underlying interface */
  private exec(cmd: string): void {
    // @ts-ignore: casting to access raw cmd
    const runcmd = (this.r2 as any).cmd as (c: string) => string;
    if (typeof runcmd === "function") {
      runcmd.call(this.r2, cmd);
    } else {
      this.log.error("Underlying Radare2Interface has no cmd method");
    }
  }

  /** Format FunctionType into radare2 signature string */
  private formatSignature(sig: FunctionType): string {
    const ret = sig.returnType.name;
    const args = sig.parameters.map((a) => `${a.type.name} ${a.name}`).join(
      ", ",
    );
    return `${ret} ${sig.name}(${args})`;
  }

  /** Recursively collect VariableDeclNode from AST */
  private collectVariables(node: any, out: VariableDeclNode[]): void {
    if (node instanceof VariableDeclNode) {
      out.push(node);
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (Array.isArray(val)) val.forEach((v) => this.collectVariables(v, out));
      else if (typeof val === "object" && val !== null && "kind" in val) {
        this.collectVariables(val, out);
      }
    }
  }

  /** Recursively collect annotations and invoke callback(text, addrRange) */
  private collectAnnotations(
    node: any,
    cb: (text: string, range: [number, number]) => void,
  ): void {
    if (node.annotation) {
      cb(node.annotation, node.addrRange);
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if (Array.isArray(val)) {
        val.forEach((v) => this.collectAnnotations(v, cb));
      } else if (typeof val === "object" && val !== null && "kind" in val) {
        this.collectAnnotations(val, cb);
      }
    }
  }
}
