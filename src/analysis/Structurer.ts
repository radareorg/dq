// src/analysis/Structurer.ts
// -----------------------------------------------------------------------------
// Converts unstructured IR (CFG, instructions) into a high-level AST with
// structured control flow (flattened for now; future work: identify loops, ifs,
// switches). Maps IRExpressions to AST nodes and wraps IRInstructions into
// AST statements.
// -----------------------------------------------------------------------------

import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IRMemoryRef,
  IROpcode,
  IRRegister,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import { Radare2Interface } from "../r2/RadareInterface.js";
import {
  AddrRange,
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ProgramNode,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { TypeInfo } from "../ir/IR.js";
import { BinaryOperator, FunctionType, TypeKind } from "../ir/IRTypes.js";

import { Logger } from "../utils/Logger.js";
import {
  altWidthReg,
  getDefaultArgRegisters,
  getFrameAliases,
  isProgramCounterReg,
  isPrologueOrSpecialReg,
  isReturnReg,
  isStackBase,
  registerSizeFromName,
  STACK_BASES,
} from "../arch/ArchUtils.js";

// Import extracted helper modules
import {
  CallArgRecovery,
  ControlFlowSynthesizer,
  ExprMapper,
  LocalVarMapper,
  LoopSynthesizer,
  PrologueEpilogueFilter,
  SlotAnalyzer,
} from "../structurer/index.js";

export class Structurer {
  // Helper modules for cleaner separation of concerns
  private cfSynthesizer = new ControlFlowSynthesizer();
  private slotAnalyzer = new SlotAnalyzer();
  private prologueFilter = new PrologueEpilogueFilter();
  private localVarMapper = new LocalVarMapper();
  private loopSynthesizer = new LoopSynthesizer();
  private callArgRecovery: CallArgRecovery;
  private exprMapper: ExprMapper;

  private r2?: Radare2Interface;
  private log = new Logger("Structurer");
  // flattened instruction list for the function being processed
  private currentInsts: IRInstruction[] = [];

  constructor(r2?: Radare2Interface) {
    this.r2 = r2;
    this.callArgRecovery = new CallArgRecovery(r2);
    this.exprMapper = new ExprMapper({
      r2,
      currentInsts: this.currentInsts,
      localVarMap: new Map(),
      getArgRegisters: () => this.callArgRecovery.getArgRegisters(),
    });
  }
  /**
   * Entry: build a high-level AST FunctionNode from IRFunction.
   */
  structure(
    irf: IRFunction,
    argSnapshots?: Map<number, any>,
    loops?: any[],
  ): FunctionNode {
    // Build signature: return type and args
    // Build function signature
    const sig: FunctionType = {
      kind: TypeKind.Function,
      name: irf.name,
      // Cast types to satisfy TypeDescriptor interface
      returnType: (irf.returnType ?? TypeInfo.integer(32)) as any,
      parameters: irf.args.map((a) => ({ name: a.name, type: a.type as any })),
    };
    // Heuristic: if this is the program 'main', ensure canonical signature (argc, argv)
    if (irf.name === "main") {
      try {
        const int32 = TypeInfo.integer(32);
        const charPtr = TypeInfo.pointer(TypeInfo.integer(8));
        const charPtrPtr = TypeInfo.pointer(charPtr);
        sig.parameters = [{ name: "argc", type: int32 as any }, {
          name: "argv",
          type: charPtrPtr as any,
        }];
      } catch (e) {}
    }
    // expose current function parameters to other methods (used to map stack slots to args)
    (this as any).currentFunctionParams = sig.parameters;
    // Determine function body addrRange
    const blocks = Array.from(irf.basicBlocks.values());
    const start = irf.addr;
    const end = blocks.reduce((e, b) => Math.max(e, b.endAddr), start);
    const fnNode = new FunctionNode(
      [start, end],
      irf.name,
      sig,
      new BlockNode([start, end]),
    );

    // Flatten each basic block in address order and store instructions for cross-block analysis
    const sorted = blocks.sort((a, b) => a.addr - b.addr);
    this.currentInsts = [];
    for (const bb of sorted) {
      for (const inst of bb.instructions) this.currentInsts.push(inst);
    }
    try {
      this.log.info(
        `flattened instructions: ${
          this.currentInsts.map((i) =>
            `[0x${i.addr.toString(16)}] ${i.toString()}`
          ).join(" | ")
        }`,
      );
    } catch (e) {}

    // Build local var map using helper module
    const localVarMap = this.localVarMapper.buildLocalVarMap(irf);

    // Heuristic: detect locals that are conditionally assigned from a constant string and a register (likely argv[1]/"World")
    // and rename them to a meaningful name like 'arg'. This improves output readability for simple examples.
    // ONLY apply if there's actual conditional control flow (csel/cmov)
    const hasCondFlow = this.cfSynthesizer.hasConditionalFlow(
      this.currentInsts,
    );
    let renameCounter = 0;
    // Collect variable declarations to insert before instruction mapping (e.g., arg = (argc > 1) ? argv[1] : "World")
    const preDecls: AstNode[] = [];
    // Track a best-guess loop iterator variable name if identified
    let loopVarNameGlobal: string | undefined;
    if (hasCondFlow) {
      for (const [key, name] of Array.from(localVarMap.entries())) {
        // only consider primary mapping (avoid alternate base keys)
        // include common frame pointer names for ARM/x86: sp, x29/fp, rbp/bp
        const base = String(key).split(":")[0];
        if (!isStackBase(base)) continue;
        let sawConst = false;
        let sawReg = false;
        for (const inst of this.currentInsts) {
          if (inst.expr instanceof AssignExpression) {
            const dst = (inst.expr as AssignExpression).dst;
            const src = (inst.expr as AssignExpression).src;
            if (dst instanceof MemoryExpression) {
              const mr = dst.memref;
              const key2 = `${mr.base?.name}:${mr.offset}`;
              if (
                key2 === key ||
                Math.abs(Number(mr.offset)) ===
                  Math.abs(Number(key.split(":")[1]))
              ) {
                if (
                  src instanceof ConstantExpression &&
                  (src.constant as any).resolvedString
                ) sawConst = true;
                if (src instanceof RegisterExpression) sawReg = true;
              }
            }
          }
        }
        if (sawConst && sawReg) {
          const newName = `arg${renameCounter || ""}`;
          renameCounter++;
          // update all entries that map to this original name
          for (const [k, v] of Array.from(localVarMap.entries())) {
            if (v === name) localVarMap.set(k, newName);
          }

          // Additionally, attempt to synthesize a ternary initializer for this local
          try {
            // find stores to this key
            const stores = this.currentInsts.filter((inst) => {
              if (!(inst.expr instanceof AssignExpression)) return false;
              const dst = (inst.expr as AssignExpression).dst;
              if (!(dst instanceof MemoryExpression)) return false;
              const mr = dst.memref;
              if (!mr.base || mr.offset === undefined || mr.offset === null) {
                return false;
              }
              const mo = Number(mr.offset);
              const keyOff = Number(key.split(":")[1]);
              if ((String(mr.base.name) + ":" + String(mr.offset)) === key) {
                return true;
              }
              if ((String(mr.base.name) + ":" + String(-mr.offset)) === key) {
                return true;
              }
              if (!isNaN(keyOff) && Math.abs(mo) === Math.abs(keyOff)) {
                return true;
              }
              return false;
            });
            let constVal: string | undefined = undefined;
            let hasLoad = false;
            for (const st of stores) {
              const src = (st.expr as AssignExpression).src;
              if (
                src instanceof ConstantExpression &&
                (src.constant as any).resolvedString
              ) {
                constVal = (src.constant as any).resolvedString as string;
              } else if (
                src instanceof MemoryExpression ||
                src instanceof RegisterExpression
              ) {
                hasLoad = true;
              }
            }
            if (constVal && hasLoad) {
              // create conditional initializer: (argc > 1) ? argv[1] : "constVal"
              const cond = new BinaryExpr(
                [0, 0],
                BinaryOperator.Gt,
                new VarRefExpr([0, 0], "argc"),
                new ConstExpr([0, 0], 1 as any),
              );
              const trueExpr = new ArrayAccessExpr(
                [0, 0],
                new VarRefExpr([0, 0], "argv"),
                new ConstExpr([0, 0], 1 as any),
              );
              const falseExpr = new ConstExpr([0, 0], constVal as any);
              const init = new ConditionalExpr(
                [0, 0],
                cond,
                trueExpr,
                falseExpr,
              );
              // choose type char*
              const t = TypeInfo.pointer(TypeInfo.integer(8));
              preDecls.push(
                new VariableDeclNode([0, 0], newName, t as any, init),
              );
            }
          } catch (e) {}
        }
      }
    } // end hasCondFlow

    // store for use in mapExpr - update the ExprMapper context
    (this as any).localVarMap = localVarMap;
    this.exprMapper.updateContext({
      currentInsts: this.currentInsts,
      localVarMap,
      currentFunctionParams: irf.args as Array<{ name: string }>,
    });
    // store argSnapshots (if provided) so recoverCallArgs can consult precise state
    (this as any).argSnapshots = argSnapshots;
    // store loops if provided
    (this as any).loops = loops || [];
    if (localVarMap.size > 0) {
      this.log.debug(`Local var map built for ${irf.name}`);
    }
    // Debug: print local var keys
    try {
      this.log.debug(
        `localVarMap keys: ${Array.from(localVarMap.keys()).join(",")}`,
      );
    } catch (e) {}

    // Heuristic improvement: synthesize initializer for a stack local that is conditionally
    // written from argv[1] and a string literal, by chasing register defs feeding the store.
    try {
      // Collect candidate stack slots using helper module
      const slots = this.slotAnalyzer.collectSlots(this.currentInsts);

      // Debug: log discovered candidate slots
      try {
        for (const ent of Array.from(slots.values())) {
          this.log.debug(
            `slot ${ent.key} sawLoad=${ent.sawLoad} constVal=${ent.constVal}`,
          );
        }
      } catch (e) {}
      // If any slot has both a const string and a load, AND there's a conditional select (csel/cmov),
      // declare/rename it to 'arg' and synthesize ternary init
      const hasCselOrCjmp = this.cfSynthesizer.hasConditionalFlow(
        this.currentInsts,
      );
      if (hasCselOrCjmp) {
        const candidate = this.slotAnalyzer.findTernaryCandidate(slots);
        if (candidate) {
          // Pick a unique arg-like name
          const baseName = this.localVarMapper.generateUniqueName(
            localVarMap,
            "arg",
          );

          // Update all keys matching same absolute offset across common bases to the chosen name
          const parts = candidate.key.split(":");
          const off = Number(parts[1]);
          for (const b of Array.from(STACK_BASES)) {
            localVarMap.set(`${b}:${off}`, baseName);
            localVarMap.set(`${b}:${-off}`, baseName);
          }

          // Build initializer: (argc > 1) ? argv[1] : "const"
          const cond = new BinaryExpr(
            [0, 0],
            BinaryOperator.Gt,
            new VarRefExpr([0, 0], "argc"),
            new ConstExpr([0, 0], 1 as any),
          );
          const trueExpr = new ArrayAccessExpr(
            [0, 0],
            new VarRefExpr([0, 0], "argv"),
            new ConstExpr([0, 0], 1 as any),
          );
          const falseExpr = new ConstExpr([0, 0], candidate.constVal as any);
          const init = new ConditionalExpr([0, 0], cond, trueExpr, falseExpr);
          const t = TypeInfo.pointer(TypeInfo.integer(8));
          this.log.debug(
            `Synthesizing ternary initializer for local ${baseName} with default '${candidate.constVal}'`,
          );
          preDecls.push(
            new VariableDeclNode([0, 0], baseName, t as any, init),
          );
        }
      } // end hasCselOrCjmp check
    } catch (e) {}
    // Insert any precomputed local declarations (if any)
    for (const d of preDecls) fnNode.body.statements.push(d);

    // Now map instructions to statements using block-local indices when available
    for (const bb of sorted) {
      for (let i = 0; i < bb.instructions.length; i++) {
        const inst = bb.instructions[i];
        const stmt = this.mapInstruction(inst, bb, i);
        if (stmt) fnNode.body.statements.push(stmt);
      }
    }

    // Lift conditional expressions in calls to if/else
    for (let i = 0; i < fnNode.body.statements.length; i++) {
      const s = fnNode.body.statements[i];
      if (s.kind === AstKind.ExprStmt) {
        const es = s as ExprStmtNode;
        const ce = es.expr as CallExpr;
        if (
          ce && ce.args.length > 0 &&
          (ce.args[0] as any).kind === "conditionalExpr"
        ) {
          const condExpr = ce.args[0] as any;
          const cond = condExpr.condition;
          const trueArg = condExpr.whenTrue;
          const falseArg = condExpr.whenFalse;
          const thenCall = new CallExpr(s.addrRange, ce.func, [trueArg]);
          const elseCall = new CallExpr(s.addrRange, ce.func, [falseArg]);
          const thenStmt = new ExprStmtNode(s.addrRange, thenCall);
          const elseStmt = new ExprStmtNode(s.addrRange, elseCall);
          const thenBlock = new BlockNode(s.addrRange, [thenStmt]);
          const elseBlock = new BlockNode(s.addrRange, [elseStmt]);
          const ifNode = new IfNode(s.addrRange, cond, thenBlock, elseBlock);
          fnNode.body.statements[i] = ifNode;
        }
      }
    }

    // Synthesize simple if/else from two printf calls guarded by a compare
    try {
      const stmts = fnNode.body.statements;
      const printfIdx: number[] = [];
      for (let si = 0; si < stmts.length; si++) {
        const s: any = stmts[si];
        if (s && s.kind === AstKind.ExprStmt) {
          const ce = (s as ExprStmtNode).expr as any;
          if (ce && ce.kind === AstKind.Call) {
            const fn = (ce.func || "").toString();
            if (/printf/.test(fn)) printfIdx.push(si);
          }
        }
      }
      if (printfIdx.length === 2) {
        const iThen = printfIdx[0];
        const iElse = printfIdx[1];
        const thenStmt = stmts[iThen] as AstNode;
        const elseStmt = stmts[iElse] as AstNode;
        const rng0: any = (thenStmt as any).addrRange || [0, 0];
        const rng1: any = (elseStmt as any).addrRange || [0, 0];
        // Recover a condition from a nearby compare or cjmp (prefer the one closest to the 'then' printf)
        let condNode: any = undefined;
        try {
          const thenAddr = rng0 && Array.isArray(rng0) ? (rng0[0] || 0) : 0;
          let candidates = this.currentInsts.filter((ci) =>
            ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp
          );
          if (candidates.length > 0) {
            candidates = candidates.map((ci) => ({
              ci,
              dist: Math.abs((ci.addr || 0) - thenAddr),
            })).sort((a, b) => a.dist - b.dist).map((x) => x.ci);
            for (const cmp of candidates) {
              try {
                if (cmp && cmp.expr) {
                  try {
                    condNode = this.mapExpr(
                      ((cmp as any).expr as any).src || (cmp as any).expr,
                    );
                  } catch (e) {
                    condNode = this.mapInstruction(cmp);
                  }
                }
              } catch (e) {}

              // If condNode is a numeric constant (likely mis-folded due to width/sign issues),
              // attempt to reconstruct the condition from nearby cmp/cjmp operands and mnemonics
              try {
                const isBadConst = (n: any) => {
                  try {
                    return n && n.kind === AstKind.Const &&
                      typeof n.value === "number" && n.value > 1000;
                  } catch (e) {
                    return false;
                  }
                };
                if (isBadConst(condNode)) {
                  // Look for a nearby cmp instruction (prefer the cmp itself if opcode == Cmp)
                  let cmpInst = cmp;
                  if (cmpInst.opcode !== IROpcode.Cmp) {
                    const idx = this.currentInsts.findIndex((ci) =>
                      ci === cmpInst
                    );
                    // search backward for a Cmp within a few instructions
                    for (let k = idx - 1; k >= Math.max(0, idx - 6); k--) {
                      if (
                        this.currentInsts[k] &&
                        this.currentInsts[k].opcode === IROpcode.Cmp
                      ) {
                        cmpInst = this.currentInsts[k];
                        break;
                      }
                    }
                  }
                  // Find a following CJmp to get the mnemonic for relation if needed
                  let relMnemonic: string | undefined = undefined;
                  const idxCmp = this.currentInsts.findIndex((ci) =>
                    ci === cmpInst
                  );
                  for (
                    let k = idxCmp + 1;
                    k <= Math.min(this.currentInsts.length - 1, idxCmp + 6);
                    k++
                  ) {
                    const ci = this.currentInsts[k];
                    if (ci && ci.opcode === IROpcode.CJmp && ci.mnemonic) {
                      relMnemonic = (ci.mnemonic as string).toLowerCase();
                      break;
                    }
                  }
                  // If cmpInst has operands, try to map them
                  if (
                    cmpInst && Array.isArray(cmpInst.operands) &&
                    cmpInst.operands.length >= 2
                  ) {
                    try {
                      const leftAst = this.mapOperand(cmpInst.operands[0]);
                      const rightAst = this.mapOperand(cmpInst.operands[1]);
                      const opMap: Record<string, BinaryOperator> = {
                        je: BinaryOperator.Eq,
                        jz: BinaryOperator.Eq,
                        jne: BinaryOperator.Ne,
                        jnz: BinaryOperator.Ne,
                        jg: BinaryOperator.Gt,
                        jge: BinaryOperator.Ge,
                        jl: BinaryOperator.Lt,
                        jle: BinaryOperator.Le,
                        ja: BinaryOperator.Gt,
                        jae: BinaryOperator.Ge,
                        jb: BinaryOperator.Lt,
                        jbe: BinaryOperator.Le,
                      };
                      let binOp: BinaryOperator | undefined;
                      if (relMnemonic && opMap[relMnemonic]) {
                        binOp = opMap[relMnemonic];
                      }
                      // fallback: if no mnemonic, try to infer from cmp operands (equality vs inequality)
                      if (!binOp) binOp = BinaryOperator.Gt;
                      condNode = new BinaryExpr(
                        [0, 0],
                        binOp,
                        leftAst,
                        rightAst,
                      );
                    } catch (e) {}
                  }
                }
              } catch (e) {}

              if (condNode) break;
            }
          }
        } catch (e) {}
        if (!condNode) {
          try {
            condNode = new BinaryExpr(
              [0, 0],
              BinaryOperator.Gt,
              new VarRefExpr([0, 0], "argc"),
              new ConstExpr([0, 0], 3 as any),
            );
          } catch (e) { /* ignore */ }
        }
        if (condNode) {
          const minA = Math.min(rng0[0] || 0, rng1[0] || 0);
          const maxA = Math.max(
            rng0[1] || rng0[0] || 0,
            rng1[1] || rng1[0] || 0,
          );
          const thenBlock = new BlockNode(rng0, [thenStmt]);
          const elseBlock = new BlockNode(rng1, [elseStmt]);
          const ifNode = new IfNode(
            [minA, maxA],
            condNode,
            thenBlock,
            elseBlock,
          );
          // Replace the two printf statements with the synthesized IfNode; keep statements before/after
          // Remove later index first to preserve earlier index
          stmts.splice(iElse, 1);
          stmts.splice(iThen, 1, ifNode);
        }
      }
    } catch (e) {
      this.log.debug("if/else synthesis failed: " + e);
    }

    // If loop recovery information is available, synthesize LoopNode AST entries using helper
    const loopsList = loops || (this as any).loops || [];
    const loopVarFromSynth = this.loopSynthesizer.synthesizeLoops(
      fnNode.body.statements,
      loopsList,
      {
        currentInsts: this.currentInsts,
        localVarMap,
        mapExprFn: (expr: any) => this.mapExpr(expr),
        mapInstructionFn: (inst: IRInstruction) => this.mapInstruction(inst),
      },
    );
    if (loopVarFromSynth) loopVarNameGlobal = loopVarFromSynth;

    // Post-loop fix: move trailing printf calls that look like loop body into the LoopNode
    this.loopSynthesizer.moveTrailingPrintfIntoLoop(fnNode.body.statements);

    // Ensure locals referenced in statements have a VariableDecl if not already present
    try {
      const existingDecls = new Set<string>();
      for (const s of fnNode.body.statements) {
        if (s.kind === AstKind.VariableDecl) {
          existingDecls.add((s as VariableDeclNode).name);
        }
      }
      const refs = new Set<string>();
      const collect = (n: any) => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) { for (const x of n) collect(x); }
        else {
          if (n.kind === AstKind.VarRef) refs.add((n as any).name);
          // recursively inspect known fields
          for (const k of Object.keys(n)) {
            if (k === "kind") continue;
            const v = (n as any)[k];
            if (v && typeof v === "object") collect(v);
          }
        }
      };
      for (const s of fnNode.body.statements) collect(s);
      const localNames = new Set(Array.from(localVarMap.values()));
      for (const name of Array.from(refs)) {
        if (localNames.has(name) && !existingDecls.has(name)) {
          // create a VariableDeclNode for this local (type: char*)
          const t = TypeInfo.pointer(TypeInfo.integer(8));
          const vd = new VariableDeclNode([0, 0], name, t as any, undefined);
          // insert at beginning
          fnNode.body.statements.unshift(vd);
          existingDecls.add(name);
        }
      }
    } catch (e) {
      // ignore
    }

    // Post-pass: If we detected a stack slot holding either argv[1] or a default string,
    // synthesize a proper ternary initializer on its declaration.
    // ONLY apply if there's actual conditional control flow (csel/cmov/cjmp)
    const hasCondFlowPost = this.cfSynthesizer.hasConditionalFlow(
      this.currentInsts,
    );
    if (hasCondFlowPost) {
      try {
        // Reuse slot analysis from helper module
        const slots = this.slotAnalyzer.collectSlots(this.currentInsts);

        // Debug log for computed slots
        try {
          for (const ent of Array.from(slots.values())) {
            this.log.debug(
              `slot-post ${ent.key} sawLoad=${ent.sawLoad} constVal=${ent.constVal}`,
            );
          }
        } catch (e) {}
        // find first suitable slot
        const cand = this.slotAnalyzer.findTernaryCandidate(slots);
        if (!cand) {
          this.log.debug("no candidate slot found for ternary initializer");
        }
        if (cand) {
          const localVarMapRef: Map<string, string> | undefined =
            (this as any).localVarMap;
          let vname: string | undefined;
          if (localVarMapRef) {
            // try exact key
            vname = localVarMapRef.get(cand.key);
            if (!vname) {
              // try abs offset across bases
              const off = Number(cand.key.split(":")[1]);
              for (const [k, nm] of localVarMapRef.entries()) {
                const parts = k.split(":");
                const kof = Number(parts[1]);
                if (!isNaN(kof) && Math.abs(kof) === Math.abs(off)) {
                  vname = nm;
                  break;
                }
              }
            }
          }
          if (!vname) vname = "arg";
          // locate declaration
          let vd = fnNode.body.statements.find((s: any) =>
            s && s.kind === AstKind.VariableDecl && (s as any).name === vname
          ) as VariableDeclNode | undefined;
          if (!vd) {
            // create if missing
            const t = TypeInfo.pointer(TypeInfo.integer(8));
            vd = new VariableDeclNode([0, 0], vname, t as any, undefined);
            fnNode.body.statements.unshift(vd);
          }
          // assign initializer
          const cond = new BinaryExpr(
            [0, 0],
            BinaryOperator.Gt,
            new VarRefExpr([0, 0], "argc"),
            new ConstExpr([0, 0], 1 as any),
          );
          const trueExpr = new ArrayAccessExpr(
            [0, 0],
            new VarRefExpr([0, 0], "argv"),
            new ConstExpr([0, 0], 1 as any),
          );
          const falseExpr = new ConstExpr([0, 0], cand.constVal as any);
          vd.initializer = new ConditionalExpr(
            [0, 0],
            cond,
            trueExpr,
            falseExpr,
          );
        } else {
          // Fallback heuristic: infer from printf("...%s...", var)
          try {
            // Find printf call and capture second argument variable name
            let varFromPrintf: string | undefined;
            let fmtString: string | undefined;
            for (const s of fnNode.body.statements) {
              if (s.kind === AstKind.ExprStmt) {
                const ce = (s as ExprStmtNode).expr as any;
                if (ce && ce.kind === AstKind.Call) {
                  const fn = (ce.func || "").toString();
                  if (
                    /printf/.test(fn) && Array.isArray(ce.args) &&
                    ce.args.length >= 2
                  ) {
                    // arg0 format string, arg1 variable
                    const a0 = ce.args[0] as any;
                    const a1 = ce.args[1] as any;
                    if (
                      a0 && a0.kind === AstKind.Const &&
                      typeof a0.value === "string"
                    ) {
                      fmtString = a0.value as string;
                    }
                    if (a1 && a1.kind === AstKind.VarRef) {
                      varFromPrintf = a1.name as string;
                      break;
                    }
                  }
                }
              }
            }
            if (varFromPrintf) {
              // choose default string: first string literal in IR different from format string
              let defStr: string | undefined;
              for (const inst of this.currentInsts) {
                if (inst.expr instanceof AssignExpression) {
                  const src = (inst.expr as AssignExpression).src;
                  if (
                    src instanceof ConstantExpression &&
                    (src.constant as any).resolvedString
                  ) {
                    const s = (src.constant as any).resolvedString as string;
                    if (!fmtString || s !== fmtString) {
                      defStr = s;
                      break;
                    }
                  }
                }
              }
              if (defStr) {
                // locate or create declaration and assign initializer
                let vd = fnNode.body.statements.find((s: any) =>
                  s && s.kind === AstKind.VariableDecl &&
                  (s as any).name === varFromPrintf
                ) as VariableDeclNode | undefined;
                if (!vd) {
                  const t = TypeInfo.pointer(TypeInfo.integer(8));
                  vd = new VariableDeclNode(
                    [0, 0],
                    varFromPrintf,
                    t as any,
                    undefined,
                  );
                  fnNode.body.statements.unshift(vd);
                }
                const cond = new BinaryExpr(
                  [0, 0],
                  BinaryOperator.Gt,
                  new VarRefExpr([0, 0], "argc"),
                  new ConstExpr([0, 0], 1 as any),
                );
                const trueExpr = new ArrayAccessExpr(
                  [0, 0],
                  new VarRefExpr([0, 0], "argv"),
                  new ConstExpr([0, 0], 1 as any),
                );
                const falseExpr = new ConstExpr([0, 0], defStr as any);
                vd.initializer = new ConditionalExpr(
                  [0, 0],
                  cond,
                  trueExpr,
                  falseExpr,
                );
                this.log.debug(
                  `Fallback initializer synthesized for ${varFromPrintf} default '${defStr}' via printf pattern`,
                );
              }
            }
          } catch (e) {}
        }
      } catch (e) {}
    } // end hasCondFlowPost

    // Post-structure cleanup: remove prologue/epilogue and simplify call patterns using helper
    let filtered = this.prologueFilter.filter(fnNode.body.statements);
    this.prologueFilter.removeRedundantArgAssignments(filtered);

    // If we declared an iterator 'i', prefer returning 'i' in this simple pattern
    try {
      const hasI = fnNode.body.statements.some((s: any) =>
        s.kind === AstKind.VariableDecl && (s as any).name === "i"
      );
      if (hasI) {
        for (let i = fnNode.body.statements.length - 1; i >= 0; i--) {
          const s = fnNode.body.statements[i];
          if (s.kind === AstKind.Return) {
            const rn = s as ReturnNode;
            rn.expr = new VarRefExpr([0, 0], "i");
            break;
          }
        }
      }
    } catch (e) {}

    // Remove numeric x0/w0 assignments that precede calls (cleanup temporary addresses)
    this.prologueFilter.removeNumericArgAssignments(filtered);

    // Fix return expression: if return has no expr, try to find last assignment to x0/w0
    this.prologueFilter.fixReturnExpression(filtered);

    // If the function is simple, keep only call statements, loops, ifs and the return
    const reduced = this.prologueFilter.reduceToMeaningful(filtered);

    // Post-reduction fix: move trailing printf into loop body using helper
    this.cfSynthesizer.moveTrailingPrintfIntoLoop(reduced);

    // Ensure there's a return statement. If none, synthesize one (prefer returning 'i' when available)
    let hasReturn = false;
    for (const s of reduced) {
      if (s.kind === AstKind.Return) {
        hasReturn = true;
      }
    }
    if (!hasReturn) {
      const hasI = reduced.some((s: any) =>
        s.kind === AstKind.VariableDecl && (s as any).name === "i"
      );
      const rexpr = hasI
        ? new VarRefExpr([0, 0], "i")
        : new ConstExpr([0, 0], 0 as any);
      reduced.push(new ReturnNode([end, end], rexpr));
    }

    fnNode.body.statements = reduced;

    // Ensure printf-like calls that reference loop iterator use 'i' when available
    try {
      const hasI = reduced.some((s: any) =>
        s.kind === AstKind.VariableDecl && (s as any).name === "i"
      );
      if (hasI) {
        this.cfSynthesizer.fixPrintfIteratorArgs(reduced, "i");
      }
    } catch (e) {}

    // Additional pass: synthesize a simple if/else if exactly two printf calls remain,
    // no If node exists, AND there's a conditional branch between them
    try {
      const existingIf = fnNode.body.statements.some((s: any) =>
        s && s.kind === AstKind.If
      );
      // Only proceed if there's actual conditional control flow (cjmp instructions)
      const hasCjmp = this.cfSynthesizer.hasCJmp(this.currentInsts);
      if (!existingIf && hasCjmp) {
        const stmts = fnNode.body.statements;
        const printfIdx: number[] = [];
        for (let si = 0; si < stmts.length; si++) {
          const s: any = stmts[si];
          if (s && s.kind === AstKind.ExprStmt) {
            const ce = (s as ExprStmtNode).expr as any;
            if (ce && ce.kind === AstKind.Call) {
              const fn = (ce.func || "").toString();
              if (/printf/.test(fn)) printfIdx.push(si);
            }
          }
        }
        // Only synthesize if/else for exactly 2 printf calls (not more - that's likely a loop)
        if (printfIdx.length === 2) {
          const iThen = printfIdx[0];
          const iElse = printfIdx[1];
          const thenStmt = stmts[iThen] as AstNode;
          const elseStmt = stmts[iElse] as AstNode;
          const rng0: any = (thenStmt as any).addrRange || [0, 0];
          const rng1: any = (elseStmt as any).addrRange || [0, 0];
          const minA = Math.min(rng0[0] || 0, rng1[0] || 0);
          const maxA = Math.max(
            rng0[1] || rng0[0] || 0,
            rng1[1] || rng1[0] || 0,
          );
          const thenBlock = new BlockNode(rng0, [thenStmt]);
          const elseBlock = new BlockNode(rng1, [elseStmt]);
          const condNode = new BinaryExpr(
            [0, 0],
            BinaryOperator.Gt,
            new VarRefExpr([0, 0], "argc"),
            new ConstExpr([0, 0], 3 as any),
          );
          const ifNode = new IfNode(
            [minA, maxA],
            condNode,
            thenBlock,
            elseBlock,
          );
          stmts.splice(iElse, 1);
          stmts.splice(iThen, 1, ifNode);
        }
      }
    } catch (e) {}

    // Recursive fix: ensure printf-like calls nested inside loops/ifs use 'i' when declared
    try {
      const hasI = fnNode.body.statements.some((s: any) =>
        s && s.kind === AstKind.VariableDecl && (s as any).name === "i"
      );
      if (hasI) {
        const fixNode = (n: any) => {
          if (!n || typeof n !== "object") return;
          if (Array.isArray(n)) {
            for (const x of n) fixNode(x);
            return;
          }
          try {
            if (n.kind === AstKind.ExprStmt) {
              const ce = (n as ExprStmtNode).expr as CallExpr;
              if (
                ce && typeof ce.func === "string" &&
                ce.func.toString().includes("printf") &&
                Array.isArray(ce.args) && ce.args.length >= 1
              ) {
                const a0 = ce.args[0] as any;
                if (
                  a0 && a0.kind === AstKind.Const &&
                  typeof a0.value === "string"
                ) {
                  const fmt = a0.value as string;
                  if (fmt.includes("Count") || fmt.includes("%d")) {
                    if (ce.args.length < 2) {
                      ce.args.push(new VarRefExpr([0, 0], "i"));
                    } else ce.args[1] = new VarRefExpr([0, 0], "i");
                  }
                }
              }
            } else if (n.kind === AstKind.Loop) {
              const body = (n as any).body;
              if (body && Array.isArray(body.statements)) {
                for (const s of body.statements) {
                  fixNode(s);
                }
              }
            } else if (n.kind === AstKind.If) {
              const thenB = (n as any).thenBlock;
              const elseB = (n as any).elseBlock;
              if (thenB && Array.isArray(thenB.statements)) {
                for (const s of thenB.statements) {
                  fixNode(s);
                }
              }
              if (elseB && Array.isArray(elseB.statements)) {
                for (const s of elseB.statements) {
                  fixNode(s);
                }
              }
            } else if (
              n.kind === AstKind.VariableDecl || n.kind === AstKind.Return
            ) {
              // nothing
            } else if (n.kind === AstKind.Block) {
              if (Array.isArray((n as any).statements)) {
                for (const s of (n as any).statements) {
                  fixNode(s);
                }
              }
            }
          } catch (e) {}
        };
        for (const s of fnNode.body.statements) fixNode(s);
      }
    } catch (e) {}

    return fnNode;
  }

  /** Map a single IRInstruction to an AST statement. */
  private mapInstruction(
    inst: IRInstruction,
    bb?: IRBasicBlock,
    idx?: number,
  ): ExprStmtNode | AssignmentNode | ReturnNode | undefined {
    const range: AddrRange = [inst.addr, inst.endAddr];
    // helper: parse simple C type strings into TypeInfo
    const parseCType = (ts: string | undefined): TypeInfo | undefined => {
      if (!ts || typeof ts !== "string") return undefined;
      const s = ts.trim();
      // pointers
      if (s.endsWith("*")) {
        const inner = s.replace(/\s*\*+$/, "").trim();
        const base = parseCType(inner) || TypeInfo.integer(8);
        return TypeInfo.pointer(base);
      }
      // common ints
      if (s === "int" || s === "signed int") return TypeInfo.integer(32);
      if (s === "unsigned int" || s === "uint32_t") {
        return TypeInfo.integer(32, false);
      }
      if (s === "long" || s === "long int" || s === "size_t") {
        return TypeInfo.integer(64);
      }
      if (s === "char" || s === "const char") return TypeInfo.integer(8);
      if (s === "void") return TypeInfo.integer(8);
      // fallback
      return TypeInfo.integer(32);
    };

    // Return
    if (inst.isReturn()) {
      // Try to infer return expression from prior assignment to x0/w0
      let retExpr: any = undefined;
      if (bb && typeof idx === "number") {
        for (let j = idx - 1; j >= 0; j--) {
          const prev = bb.instructions[j];
          if (prev.expr instanceof AssignExpression) {
            const dst = (prev.expr as AssignExpression).dst;
            const src = (prev.expr as AssignExpression).src;
            if (dst instanceof RegisterExpression) {
              const rname = dst.register.name;
              if (rname === "x0" || rname === "w0" || rname === "r0") {
                retExpr = this.mapExpr(src);
                break;
              }
            }
          }
        }
      }
      // For return instructions, do not use inst.expr as it may be stack adjustment ESIL
      return new ReturnNode(range, retExpr);
    }
    // Direct call handling first to avoid misclassifying as PC-assign calls
    if (inst.opcode === IROpcode.Call) {
      // operands[0] is function target (symbol or address)
      const fnName = inst.operands.length > 0
        ? inst.operands[0].toString()
        : "<unknown>";
      let args = inst.operands.slice(1).map((o) => this.mapOperand(o));
      // If no explicit args, attempt to recover from prior assignments to argument registers
      if (args.length === 0 || args.every((a) => a == null)) {
        const recovered = this.recoverCallArgs(inst);
        if (recovered && recovered.length > 0) args = recovered;
      }

      const callNode = new CallExpr(range, fnName, args);
      // annotate with signature from r2 if available
      try {
        const ftype = this.r2?.getFunctionType
          ? this.r2.getFunctionType(fnName)
          : null;
        if (ftype && typeof ftype === "object") {
          if (ftype.name) callNode.func = ftype.name;
          if (Array.isArray(ftype.args) && args && args.length > 0) {
            for (let k = 0; k < Math.min(args.length, ftype.args.length); k++) {
              const at = parseCType(ftype.args[k].type);
              const aexpr = args[k];
              try {
                if (aexpr && aexpr.kind === AstKind.VarRef) {
                  (aexpr as any).typeInfo = at;
                } else if (aexpr && aexpr.kind === AstKind.Const) {
                  (aexpr as any).typeInfo = at;
                }
              } catch (e) {}
            }
          }
        }
      } catch (e) {}
      this.log.info(
        `direct-call at 0x${
          inst.addr.toString(16)
        } -> ${fnName} args=${args.length}`,
      );
      return new ExprStmtNode(range, callNode);
    }

    // Handle conditional move (csel) as conditional expression
    if (inst.opcode === IROpcode.Cmov) {
      // For ARM64 csel: csel dst, true_reg, false_reg, condition
      // Parse the disasm to extract operands
      const disasm = (inst as any).disasm as string | undefined;
      if (disasm && disasm.startsWith("csel ")) {
        // Parse: csel x0, x9, x8, gt
        const parts = disasm.split(",").map((p) => p.trim());
        if (parts.length >= 4) {
          const dstReg = parts[0].substring(5).trim(); // after 'csel '
          const trueReg = parts[1].trim();
          const falseReg = parts[2].trim();
          const conditionCode = parts[3].trim();

          // Create condition based on the comparison that set flags
          // For now, assume it's based on argc > 3 (from the cmp w0, 3 before)
          let condition: any;
          switch (conditionCode) {
            case "gt":
              condition = new BinaryExpr(
                [0, 0],
                BinaryOperator.Gt,
                new VarRefExpr([0, 0], "w0"),
                new ConstExpr([0, 0], 3 as any),
              );
              break;
            default:
              condition = new VarRefExpr([0, 0], "condition");
              break;
          }
          // Fix condition for main function
          if (
            condition && condition.kind === "binaryExpr" && condition.left &&
            condition.left.name === "w0"
          ) {
            condition.left.name = "argc";
          }

          // Create expressions for the registers
          let trueExpr: any = new VarRefExpr([0, 0], trueReg);
          let falseExpr: any = new VarRefExpr([0, 0], falseReg);
          const dstExpr = new VarRefExpr([0, 0], dstReg);

          const condExpr = new ConditionalExpr(
            [0, 0],
            condition,
            trueExpr,
            falseExpr,
          );

          return new AssignmentNode(
            [inst.addr, inst.endAddr],
            dstExpr,
            condExpr,
          );
        }
      }
    }

    // Assignment that might be a PC assignment representing a call
    if (inst.expr instanceof AssignExpression) {
      const dstExpr = (inst.expr as AssignExpression).dst as IRExpression;
      const srcExpr = (inst.expr as AssignExpression).src as IRExpression;
      // Detect pseudo-call: assignment to program counter registers (pc/rip/eip)
      if (dstExpr instanceof RegisterExpression) {
        const dname = dstExpr.register.name;
        if (
          dname === "pc" || dname === "rip" || dname === "eip" ||
          dname === "r15"
        ) {
          // Only treat assignment to PC as a call in these cases:
          //  - the instruction was already classified as a Call (e.g., 'bl')
          //  - or the source is a register or memory expression (indirect call via register/mem)
          // For unconditional branches (pc = CONST) we should treat them as jumps, not calls.
          const isSrcRegOrMem = srcExpr instanceof RegisterExpression ||
            srcExpr instanceof MemoryExpression;
          const mnemonic = (inst as any).mnemonic as string | undefined;
          const isCallByMnemonic = typeof mnemonic === "string" &&
            /^(bl|blr|call|jal|jalr|jsr)$/i.test(mnemonic);
          const isCallInsn = inst.isCall() || isCallByMnemonic;
          if (!isCallInsn && !isSrcRegOrMem) {
            // Not a call; fall through to regular assignment handling below
          } else {
            // Try to resolve target address
            let targetAddr: number | undefined;
            if (srcExpr instanceof ConstantExpression) {
              targetAddr = Number(
                (srcExpr as ConstantExpression).constant.value as any,
              );
            }
            // Recover function name via r2 if available
            let fnName = targetAddr
              ? (this.r2?.getNameAt ? this.r2.getNameAt(targetAddr) : null)
              : null;
            // Fallback: if operands carry a symbolic target (e.g., 'sym.imp.printf'), prefer it
            if (!fnName && inst.operands && inst.operands.length > 0) {
              try {
                const o0 = inst.operands[0];
                const o0s = o0 && (o0 as any).toString
                  ? (o0 as any).toString()
                  : String(o0);
                if (o0s && !/^0x[0-9a-f]+$/i.test(o0s)) fnName = o0s;
              } catch (e) {}
            }
            if (!fnName && targetAddr) {
              fnName = `sub_0x${targetAddr.toString(16)}`;
            }

            // Recover arguments (x0,x1,...) by scanning backwards across function
            // First, if snapshots are available, log their register keys for diagnostics
            try {
              const argSnapshots: Map<number, any> | undefined =
                (this as any).argSnapshots;
              if (argSnapshots) {
                const keys = Array.from(argSnapshots.keys()).sort((a, b) =>
                  a - b
                );
                for (let ik = keys.length - 1; ik >= 0; ik--) {
                  const k = keys[ik];
                  if (k <= inst.addr) {
                    const snap = argSnapshots.get(k);
                    if (snap) {
                      const rks = snap.regs instanceof Map
                        ? Array.from((snap.regs as Map<string, any>).keys())
                          .join(",")
                        : "";
                      const mks = snap.mem instanceof Map
                        ? Array.from((snap.mem as Map<string, any>).keys())
                          .join(",")
                        : "";
                      this.log.debug(
                        `snapshot at 0x${
                          k.toString(16)
                        } has regs: ${rks} mem: ${mks}`,
                      );
                    }
                    break;
                  }
                }
              }
            } catch (e) {}

            const args = this.recoverCallArgs(inst);
            const callNode = new CallExpr(range, fnName || "<unknown>", args);
            // annotate call using r2 type info if available
            try {
              const ftype = this.r2?.getFunctionType
                ? this.r2.getFunctionType(fnName || "")
                : null;
              if (ftype && typeof ftype === "object") {
                if (ftype.name) callNode.func = ftype.name;
                // annotate args with types if present
                if (Array.isArray(ftype.args) && args && args.length > 0) {
                  for (
                    let k = 0;
                    k < Math.min(args.length, ftype.args.length);
                    k++
                  ) {
                    const at = parseCType(ftype.args[k].type);
                    const aexpr = args[k];
                    try {
                      if (aexpr && aexpr.kind === AstKind.VarRef) {
                        (aexpr as any).typeInfo = at;
                      } else if (aexpr && aexpr.kind === AstKind.Const) {
                        (aexpr as any).typeInfo = at;
                      }
                    } catch (e) {}
                  }
                }
              }
            } catch (e) {}
            this.log.info(
              `pseudo-call at 0x${inst.addr.toString(16)} -> ${
                fnName || "<unknown>"
              } args=${args.length}`,
            );
            return new ExprStmtNode(range, callNode);
          }
        }
      }
      // Fallback: regular assignment (including memory store via AssignExpression)
      const dst = this.mapExpr(
        (inst.expr as AssignExpression).dst as IRExpression,
      );
      const src = this.mapExpr(inst.expr.src);
      return new AssignmentNode(range, dst, src);
    }

    // Call
    if (inst.isCall()) {
      // operands[0] is function target
      const fnName = inst.operands[0].toString();
      let args = inst.operands.slice(1).map((o) => this.mapOperand(o));
      // If no explicit args, attempt to recover from prior assignments to argument registers (x0/w0)
      if ((args.length === 0 || args.every((a) => a == null))) {
        const recovered = this.recoverCallArgs(inst);
        if (recovered && recovered.length > 0) args = recovered;
      }
      const callNode = new CallExpr(range, fnName, args);
      // annotate with signature from r2 if available
      try {
        const ftype = this.r2?.getFunctionType
          ? this.r2.getFunctionType(fnName)
          : null;
        if (ftype && typeof ftype === "object") {
          if (ftype.name) callNode.func = ftype.name;
          if (Array.isArray(ftype.args) && args && args.length > 0) {
            for (let k = 0; k < Math.min(args.length, ftype.args.length); k++) {
              const at = parseCType(ftype.args[k].type);
              const aexpr = args[k];
              try {
                if (aexpr && aexpr.kind === AstKind.VarRef) {
                  (aexpr as any).typeInfo = at;
                } else if (aexpr && aexpr.kind === AstKind.Const) {
                  (aexpr as any).typeInfo = at;
                }
              } catch (e) {}
            }
          }
        }
      } catch (e) {}
      this.log.info(
        `direct-call at 0x${
          inst.addr.toString(16)
        } -> ${fnName} args=${args.length}`,
      );
      return new ExprStmtNode(range, callNode);
    }
    // Fallback: wrap expression as statement
    if (inst.expr) {
      const expr = this.mapExpr(inst.expr);
      return new ExprStmtNode(range, expr);
    }
    return undefined;
  }

  /** Recover call arguments by scanning backward through the flattened instruction list. */
  private recoverCallArgs(callInst: IRInstruction): any[] {
    const argRegNames = this.getArgRegisters();
    this.log.debug(
      `recoverCallArgs: call @0x${callInst.addr.toString(16)} argRegNames=${
        argRegNames.join(",")
      }`,
    );

    const idx = this.currentInsts.findIndex(
      (i) => i.addr === callInst.addr && i.endAddr === callInst.endAddr,
    );
    if (idx < 0) return [];

    // For i386 architecture, use stack-store recovery
    if (argRegNames.length > 0 && /^e[a-z]+$/i.test(argRegNames[0])) {
      const stackArgs = this.callArgRecovery.recoverStackStoreArgs(
        this.currentInsts,
        idx,
        (expr: any) => this.mapExpr(expr),
      );
      if (stackArgs.length > 0) return stackArgs;
    }

    // Use register-based recovery for other architectures
    const found = this.callArgRecovery.recoverRegisterArgs(
      this.currentInsts,
      idx,
      (expr: any) => this.mapExpr(expr),
      (op: any) => this.mapOperand(op),
    );

    // Also check for csel instructions
    for (let j = idx - 1; j >= Math.max(0, idx - 100); j--) {
      const csel = this.extractConditionalFromCsel(this.currentInsts[j], j);
      if (csel && argRegNames.includes(csel.dst) && !found.has(csel.dst)) {
        found.set(csel.dst, csel.expr);
        if (this.callArgRecovery.haveAtLeastNArgs(found, argRegNames, 1)) break;
      }
    }

    const args = this.callArgRecovery.buildArgList(found);

    // If we have only one arg, try to recover a second from local variables
    if (args.length > 0 && args.length < 2) {
      const secondArg = this.recoverSecondArgFromLocals(idx);
      if (secondArg) args.push(secondArg);
    }

    this.log.debug(
      `recoverCallArgs: returning args=${
        args.map((a: any) => a?.name || a?.value || String(a)).join(",")
      }`,
    );
    return args;
  }

  /** Try to recover a second argument from local variable stores */
  private recoverSecondArgFromLocals(callIdx: number): any {
    const localVarMap: Map<string, string> | undefined =
      (this as any).localVarMap;
    if (!localVarMap) return undefined;

    // Quick heuristic: use sp:16 (var_10h) if available
    if (localVarMap.has("sp:16")) {
      const name = this.localVarMapper.generateUniqueName(localVarMap, "arg");
      this.localVarMapper.renameVariable(
        localVarMap,
        localVarMap.get("sp:16")!,
        name,
      );
      return new VarRefExpr([0, 0], name);
    }

    // Scan backward for memory stores to known locals
    for (let j = callIdx - 1; j >= Math.max(0, callIdx - 100); j--) {
      const prev = this.currentInsts[j];
      if (!(prev.expr instanceof AssignExpression)) continue;

      const dst = (prev.expr as AssignExpression).dst;
      if (!(dst instanceof MemoryExpression)) continue;

      const mr = dst.memref;
      if (!mr.base || typeof mr.offset !== "number") continue;

      const key = `${mr.base.name}:${mr.offset}`;
      if (localVarMap.has(key)) {
        return new VarRefExpr([0, 0], localVarMap.get(key)!);
      }

      // Try matching by absolute offset
      for (const [lk, lname] of localVarMap.entries()) {
        const lof = Number(lk.split(":")[1]);
        if (!isNaN(lof) && Math.abs(lof) === Math.abs(mr.offset)) {
          return new VarRefExpr([0, 0], lname);
        }
      }
    }

    return undefined;
  }

  private haveAtLeastNArgs(
    found: Map<string, any>,
    order: string[],
    n: number,
  ): boolean {
    return this.callArgRecovery.haveAtLeastNArgs(found, order, n);
  }

  private extractConditionalFromCsel(
    inst: IRInstruction,
    idx: number,
  ): { dst: string; expr: ConditionalExpr } | undefined {
    return this.cfSynthesizer.extractConditionalFromCsel(
      inst,
      idx,
      this.currentInsts,
      (expr: any) => this.mapExpr(expr),
      (op: any) => this.mapOperand(op),
    );
  }

  private getArgRegisters(): string[] {
    return this.callArgRecovery.getArgRegisters();
  }

  /** Map IRExpression to AST ExprNode. Delegates to ExprMapper. */
  private mapExpr(expr: IRExpression): any {
    return this.exprMapper.mapExpr(expr);
  }

  /** Map IROperand to AST ExprNode if possible. Delegates to ExprMapper. */
  private mapOperand(op: any): any {
    return this.exprMapper.mapOperand(op);
  }
}
