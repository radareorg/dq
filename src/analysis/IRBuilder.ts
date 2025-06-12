// src/analysis/IRBuilder.ts
// -----------------------------------------------------------------------------
// Builds the IR (basic blocks, instructions, expressions) for each function
// by querying radare2 via r2pipe: disassembly, ESIL semantics, CFG, variables,
// and comments. Produces IRFunction instances ready for structuring and analysis.
// -----------------------------------------------------------------------------

import { Radare2Interface } from "../r2/RadareInterface.js";
import { RegisterProfile } from "../r2/RegisterProfile.js";
import { DisassemblyParser } from "./DisassemblyParser.js";
import { EsilParser } from "../r2/esil.js";
import {
  IRBasicBlock,
  IRFunction,
  IRInstruction,
  IRExpression,
  TypeInfo,
} from "../ir/IR.js";
import { Logger } from "../utils/Logger.js";

export class IRBuilder {
  private log = new Logger("IRBuilder");
  private regProfile!: RegisterProfile;
  private disasm = new DisassemblyParser();
  private esil = new EsilParser();

  constructor(private r2: Radare2Interface) {}

  /** Initialize register profile from radare2 once. */
  private init(): void {
    const rpj = this.r2.getRegisterProfile();
    this.regProfile = RegisterProfile.fromJson(rpj);
    this.log.info(
      "Loaded register profile with",
      this.regProfile.list().length,
      "registers",
    );
  }

  /**
   * Build IR for every function in the binary.
   * Runs global analysis, enumerates functions, then builds each one.
   */
  buildProgramIR(): IRFunction[] {
    this.init();
    this.r2.analyzeAll();
    const funcsMeta = this.r2.getFunctions();
    const irFuncs: IRFunction[] = [];
    for (const f of funcsMeta) {
      this.log.info(
        `Building IR for function ${f.name} @ 0x${f.addr.toString(16)}`,
      );
      const irf = this.buildFunction(f.name, f.addr, f.callconv);
      irFuncs.push(irf);
    }
    return irFuncs;
  }

  /**
   * Build IRFunction for one function: parse its CFG, instructions, ESIL,
   * attach expressions, variables, and comments.
   */
  private buildFunction(
    name: string,
    addr: number,
    callconv: string,
  ): IRFunction {
    // Create IRFunction with default return type 'int32'
    const fn = new IRFunction(name, addr, TypeInfo.integer(32));

    // 1) Fetch CFG
    const cfg = this.r2.getFunctionCFG(addr);

    // 2) Fetch comments
    const comments = this.r2.getComments();
    const commentMap = new Map<number, string>();
    for (const c of comments) {
      commentMap.set(c.addr, c.comment);
    }

    // 3) Build basic blocks and instructions
    for (const bbInfo of cfg.blocks) {
      const bb = fn.createBlock(bbInfo.addr);
      for (const insInfo of bbInfo.ops) {
        // Disassemble into IRInstruction
        const inst = this.disasm.parseOp(insInfo);

        // Attach ESIL-based expression if available
        if (insInfo.esil) {
          try {
            const expr = this.esil.parse(insInfo.esil);
            if (expr) {
              inst.expr = expr;
              this.log.debug(
                `Parsed ESIL for ${inst.addr.toString(16)}: ${insInfo.esil} -> ${expr.toString()}`,
              );
            } else {
              this.log.warn(
                `Failed to parse ESIL for ${inst.addr.toString(16)}: ${insInfo.esil}`,
              );
            }
          } catch (error) {
            this.log.error(
              `Error parsing ESIL at ${inst.addr.toString(16)}: ${error}`,
            );
          }
        }

        // Attach comment annotation
        if (commentMap.has(inst.addr)) {
          inst.annotation = commentMap.get(inst.addr);
        }
        bb.addInstruction(inst);
      }
    }

    // 4) Link CFG edges
    for (const bbInfo of cfg.blocks) {
      for (const succ of bbInfo.succs) {
        fn.addEdge(bbInfo.addr, succ);
      }
    }

    // 5) Fetch function variables (arguments & locals)
    const vars = this.r2.getFunctionVars(addr);
    for (const v of vars) {
      // Infer type (default int32 if none)
      const t = v.type ? new TypeInfo(v.type, 32) : TypeInfo.integer(32);
      if (v.kind === "arg") {
        fn.args.push({ name: v.name, type: t });
      } else {
        fn.locals.push({ name: v.name, type: t, addr });
      }
    }

    this.log.info(
      `Function ${name}: ${fn.basicBlocks.size} basic blocks, ${fn.args.length} args, ${fn.locals.length} locals`,
    );

    // Post-process the IR to resolve memory references and control flow
    this.postProcessIR(fn);

    return fn;
  }

  /**
   * Post-processes the IR to clean up and enhance memory references and control flow.
   * This is where we can make additional improvements to the IR based on pattern recognition.
   */
  private postProcessIR(fn: IRFunction): void {
    // Loop through all instructions to enhance memory references and control flow
    for (const bb of fn.basicBlocks.values()) {
      for (const inst of bb.instructions) {
        if (inst.expr) {
          // Additional processing can be done here
          // For example, resolving complex memory references or improving goto handling
        }
      }
    }

    this.log.debug(`Post-processed IR for function ${fn.name}`);
  }
}
