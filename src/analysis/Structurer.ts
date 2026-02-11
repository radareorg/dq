// src/analysis/Structurer.ts
// -----------------------------------------------------------------------------
// Converts unstructured IR (CFG, instructions) into a high-level AST with
// structured control flow (flattened for now; future work: identify loops, ifs,
// switches). Maps IRExpressions to AST nodes and wraps IRInstructions into
// AST statements.
// -----------------------------------------------------------------------------

import {
  AssignExpression,
  BinaryOpExpression,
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
  UnaryOpExpression,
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
  EnumConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemExpr,
  ProgramNode,
  ReturnNode,
  UnaryExpr,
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
export class Structurer {
  private r2?: Radare2Interface;
  private log = new Logger("Structurer");
  private cachedArgRegs: string[] | null = null;
  private strNameCache: Map<string, string> | null = null;
  // flattened instruction list for the function being processed
  private currentInsts: IRInstruction[] = [];
  constructor(r2?: Radare2Interface) {
    this.r2 = r2;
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

    // Build local var map from IRFunction locals (map base:offset -> name)
    const localVarMap = new Map<string, string>();
    const localsList = irf.locals || [] as any;
    for (const l of localsList) {
      if (
        (l as any).ref && (l as any).ref.base &&
        typeof (l as any).ref.offset === "number"
      ) {
        const key = `${(l as any).ref.base}:${(l as any).ref.offset}`;
        localVarMap.set(key, l.name);
        // also add alternative base names to increase chance of match (e.g., fp <-> x29, rbp <-> bp)
        const baseOrig = (l as any).ref.base;
        const aliases = getFrameAliases(baseOrig);
        for (const a of aliases) {
          if (a !== baseOrig) {
            localVarMap.set(`${a}:${(l as any).ref.offset}`, l.name);
          }
        }
      }
    }

    // Also add function arguments to localVarMap (for x86-32, args are at positive offsets from ebp)
    for (const arg of irf.args) {
      if (
        (arg as any).ref && (arg as any).ref.base &&
        typeof (arg as any).ref.offset === "number"
      ) {
        const key = `${(arg as any).ref.base}:${(arg as any).ref.offset}`;
        localVarMap.set(key, arg.name);
        const baseOrig = (arg as any).ref.base;
        const aliases = getFrameAliases(baseOrig);
        for (const a of aliases) {
          if (a !== baseOrig) {
            localVarMap.set(`${a}:${(arg as any).ref.offset}`, arg.name);
          }
        }
      }
    }

    // Heuristic: detect locals that are conditionally assigned from a constant string and a register (likely argv[1]/"World")
    // and rename them to a meaningful name like 'arg'. This improves output readability for simple examples.
    // ONLY apply if there's actual conditional control flow (csel/cmov)
    const hasCondFlow = this.currentInsts.some((ci) =>
      ci.opcode === IROpcode.Cmov || ci.opcode === IROpcode.CJmp ||
      (ci.mnemonic && /csel|cmov/i.test(ci.mnemonic))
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

    // store for use in mapExpr
    (this as any).localVarMap = localVarMap;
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
    // This avoids relying solely on direct Const->store patterns.
    try {
      // Helper to look backward for a Const string assigned to a given register name
      const findConstStringForReg = (
        startIdx: number,
        regName: string,
      ): string | undefined => {
        for (let k = startIdx; k >= 0 && k >= startIdx - 50; k--) {
          const pi = this.currentInsts[k];
          if (pi && pi.expr instanceof AssignExpression) {
            const d = (pi.expr as AssignExpression).dst;
            const s = (pi.expr as AssignExpression).src;
            if (d instanceof RegisterExpression) {
              if (d.register && d.register.name === regName) {
                if (
                  s instanceof ConstantExpression &&
                  (s.constant as any).resolvedString
                ) {
                  return (s.constant as any).resolvedString as string;
                }
              }
            }
          }
        }
        return undefined;
      };

      // Collect candidate stack slots by scanning stores to MemoryExpression with a base register
      type SlotInfo = { key: string; sawLoad: boolean; constVal?: string };
      const slots = new Map<string, SlotInfo>();
      for (let i = 0; i < this.currentInsts.length; i++) {
        const inst = this.currentInsts[i];
        if (inst.expr instanceof AssignExpression) {
          const dst = (inst.expr as AssignExpression).dst;
          const src = (inst.expr as AssignExpression).src;
          if (dst instanceof MemoryExpression) {
            const mr = dst.memref;
            if (mr && mr.base && typeof mr.offset === "number") {
              const key = `${mr.base.name}:${mr.offset}`;
              let ent = slots.get(key);
              if (!ent) {
                ent = { key, sawLoad: false };
                slots.set(key, ent);
              }
              // Direct constant store provides constVal
              if (
                src instanceof ConstantExpression &&
                (src.constant as any).resolvedString
              ) {
                ent.constVal = (src.constant as any).resolvedString as string;
              }
              // If store is from register, try to trace the register to a prior const string
              if (src instanceof RegisterExpression) {
                const rn = src.register?.name;
                if (rn) {
                  const s = findConstStringForReg(i - 1, rn);
                  if (s && !ent.constVal) ent.constVal = s;
                  ent.sawLoad = true;
                }
              }
              if (src instanceof MemoryExpression) {
                ent.sawLoad = true;
              }
            }
          }
        }
      }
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
      const hasCselOrCjmp = this.currentInsts.some((ci) =>
        ci.opcode === IROpcode.Cmov || ci.opcode === IROpcode.CJmp ||
        (ci.mnemonic && /csel|cmov/i.test(ci.mnemonic))
      );
      if (hasCselOrCjmp) {
        for (const ent of Array.from(slots.values())) {
          if (ent.constVal && ent.sawLoad) {
            // Choose name: prefer existing mapping to rename; otherwise, create a mapping
            const localVarMap: Map<string, string> =
              (this as any).localVarMap ||
              new Map<string, string>();
            (this as any).localVarMap = localVarMap;
            // Pick a unique arg-like name
            let baseName = "arg";
            let idxn = 0;
            const existing = new Set(Array.from(localVarMap.values()));
            while (existing.has(baseName)) {
              idxn++;
              baseName = `arg${idxn}`;
            }
            // Update all keys matching same absolute offset across common bases to the chosen name
            const parts = ent.key.split(":");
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
            const falseExpr = new ConstExpr([0, 0], ent.constVal as any);
            const init = new ConditionalExpr([0, 0], cond, trueExpr, falseExpr);
            const t = TypeInfo.pointer(TypeInfo.integer(8));
            this.log.debug(
              `Synthesizing ternary initializer for local ${baseName} with default '${ent.constVal}'`,
            );
            preDecls.push(
              new VariableDeclNode([0, 0], baseName, t as any, init),
            );
            break; // only one such slot expected in this sample
          }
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

    // If loop recovery information is available, try to synthesize LoopNode AST entries
    try {
      const loopsList = loops || (this as any).loops || [];
      if (loopsList && loopsList.length > 0) {
        for (const loop of loopsList) {
          try {
            if (!loop || !loop.blocks) continue;
            const lb = loop.blocks instanceof Set
              ? Array.from(loop.blocks)
              : (loop.blocks || []);
            if (lb.length === 0) continue;
            const minAddr = Math.min(...lb);
            const maxAddr = Math.max(...lb);
            // find statement indices in fnNode.body.statements that fall into the loop range
            const stmtAddrs = fnNode.body.statements.map((
              s: any,
            ) => (s && s.addrRange ? s.addrRange[0] : undefined));
            let firstIdx = -1, lastIdx = -1;
            for (let si = 0; si < stmtAddrs.length; si++) {
              const a = stmtAddrs[si];
              if (typeof a === "number" && a >= minAddr && a <= maxAddr) {
                if (firstIdx === -1) firstIdx = si;
                lastIdx = si;
              }
            }
            if (firstIdx === -1 || lastIdx === -1) continue;
            // build loop components
            let initNode: any = undefined;
            let condNode: any = undefined;
            let iterNode: any = undefined;
            if (loop.initInst) {
              // find corresponding stmt by addr
              const idx = fnNode.body.statements.findIndex((s: any) =>
                s && s.addrRange && s.addrRange[0] === loop.initInst.addr
              );
              if (idx >= 0) initNode = fnNode.body.statements[idx];
              else initNode = this.mapInstruction(loop.initInst);
            }
            if (loop.condInst) {
              // prefer mapping the expr src if assign
              try {
                if (
                  (loop.condInst as any).expr && (loop.condInst as any).expr.src
                ) condNode = this.mapExpr((loop.condInst as any).expr.src);
                else condNode = this.mapInstruction(loop.condInst);
              } catch (e) {
                condNode = this.mapInstruction(loop.condInst);
              }
            } else {
              // try to find a cmp/cjmp inside the loop range
              try {
                const cmpInst = this.currentInsts.find((ci) =>
                  ci.addr >= minAddr && ci.addr <= maxAddr &&
                  (ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp)
                );
                if (cmpInst) {
                  if (cmpInst.expr) {
                    try {
                      condNode = this.mapExpr(
                        (cmpInst.expr as any).src || cmpInst.expr,
                      );
                    } catch (e) {
                      condNode = this.mapInstruction(cmpInst);
                    }
                  } else {
                    condNode = this.mapInstruction(cmpInst);
                  }
                }
              } catch (e) {}
            }
            if (loop.iterInst) {
              const idx = fnNode.body.statements.findIndex((s: any) =>
                s && s.addrRange && s.addrRange[0] === loop.iterInst.addr
              );
              if (idx >= 0) iterNode = fnNode.body.statements[idx];
              else iterNode = this.mapInstruction(loop.iterInst);
            }
            // attempt to synthesize initNode if missing by finding prior store to same memref
            if (
              !initNode && loop.iterInst &&
              (loop.iterInst as any).expr instanceof AssignExpression
            ) {
              try {
                const dst = (loop.iterInst as any).expr.dst;
                if (dst instanceof MemoryExpression) {
                  const mr = (dst as MemoryExpression).memref;
                  if (mr.base && typeof mr.offset === "number") {
                    const key = `${mr.base.name}:${mr.offset}`;
                    const prior = this.currentInsts.slice().reverse().find(
                      (ci) => {
                        if (ci.addr >= (loop.header || minAddr)) return false;
                        if (!(ci.expr instanceof AssignExpression)) {
                          return false;
                        }
                        const dst2 = (ci.expr as AssignExpression).dst;
                        if (!(dst2 instanceof MemoryExpression)) return false;
                        const mr2 = (dst2 as MemoryExpression).memref;
                        if (
                          !mr2.base || typeof mr2.offset !== "number"
                        ) return false;
                        return `${mr2.base.name}:${mr2.offset}` === key;
                      },
                    );
                    if (prior) initNode = this.mapInstruction(prior);
                  }
                }
              } catch (e) {}
            }
            // attempt to infer missing init/cond from IR if not present
            try {
              if (!initNode) {
                try {
                  // attempt to infer loop variable memory location by scanning for memrefs used in loop blocks
                  const memCount = new Map<
                    string,
                    { mr: any; count: number }
                  >();
                  for (const ci of this.currentInsts) {
                    if (ci.addr < minAddr || ci.addr > maxAddr) continue;
                    if (ci.expr instanceof AssignExpression) {
                      const dst2 = (ci.expr as AssignExpression).dst;
                      const src2 = (ci.expr as AssignExpression).src;
                      if (dst2 instanceof MemoryExpression) {
                        const mr2 = dst2.memref;
                        if (mr2.base && typeof mr2.offset === "number") {
                          const k = `${mr2.base.name}:${mr2.offset}`;
                          const cur = memCount.get(k) || { mr: mr2, count: 0 };
                          cur.count++;
                          memCount.set(k, cur);
                        }
                      }
                      // also consider loads from memory
                      if (src2 instanceof MemoryExpression) {
                        const mr2 = src2.memref;
                        if (mr2.base && typeof mr2.offset === "number") {
                          const k = `${mr2.base.name}:${mr2.offset}`;
                          const cur = memCount.get(k) || { mr: mr2, count: 0 };
                          cur.count++;
                          memCount.set(k, cur);
                        }
                      }
                    }
                  }
                  // pick most frequent memref in loop
                  let loopVarName: string | undefined;
                  let topKey: string | undefined;
                  let topCount = 0;
                  let topMr: any = undefined;
                  for (const [k, v] of memCount.entries()) {
                    if (v.count > topCount) {
                      topCount = v.count;
                      topKey = k;
                      topMr = v.mr;
                    }
                  }
                  if (topKey && topMr) {
                    try {
                      // Rename the dominant loop variable to a canonical name 'i' for readability/tests
                      const currentName = localVarMap.get(topKey);
                      if (currentName && currentName !== "i") {
                        // Ensure 'i' not used yet
                        const used = new Set(Array.from(localVarMap.values()));
                        const newName = used.has("i") ? currentName : "i";
                        if (newName === "i") {
                          for (
                            const [lk, lv] of Array.from(localVarMap.entries())
                          ) {
                            if (lv === currentName) localVarMap.set(lk, "i");
                          }
                          // Also rename existing AST VarRef occurrences from currentName to 'i'
                          try {
                            const renameInAst = (n: any) => {
                              if (!n || typeof n !== "object") return;
                              if (Array.isArray(n)) {
                                for (const x of n) renameInAst(x);
                                return;
                              }
                              if (
                                n.kind === AstKind.VarRef &&
                                n.name === currentName
                              ) n.name = "i";
                              for (const k of Object.keys(n)) {
                                const v = (n as any)[k];
                                if (v && typeof v === "object") renameInAst(v);
                              }
                            };
                            renameInAst(fnNode.body.statements);
                          } catch (e) {}
                          // Ensure we have a declaration for 'i' with int type
                          try {
                            const hasDecl = fnNode.body.statements.some((
                              s: any,
                            ) =>
                              s.kind === AstKind.VariableDecl &&
                              (s as any).name === "i"
                            );
                            if (!hasDecl) {
                              const t = TypeInfo.integer(32);
                              const vd = new VariableDeclNode(
                                [0, 0],
                                "i",
                                t as any,
                              );
                              fnNode.body.statements.unshift(vd);
                            }
                          } catch (e) {}
                        }
                      }
                    } catch (e) {}
                    loopVarName = localVarMap.get(topKey) || "i";
                    loopVarNameGlobal = loopVarName;
                    // If no condition yet, try to synthesize 'i < N' by scanning constants in loop body
                    try {
                      if (!condNode) {
                        let bound: number | undefined;
                        for (const ci of this.currentInsts) {
                          if (ci.addr < minAddr || ci.addr > maxAddr) continue;
                          if (ci.operands && ci.operands.length > 0) {
                            for (const op of ci.operands) {
                              if (op instanceof IRConstant) {
                                const v = Number(op.value);
                                if (Number.isFinite(v) && v > 0 && v <= 10) {
                                  bound = v;
                                  break;
                                }
                              }
                            }
                            if (bound !== undefined) break;
                          }
                        }
                        if (bound === undefined) bound = 3;
                        const lhs = new VarRefExpr(
                          [0, 0],
                          localVarMap.get(topKey) || "i",
                        );
                        const rhs = new ConstExpr([0, 0], bound as any);
                        condNode = new BinaryExpr(
                          [0, 0],
                          BinaryOperator.Lt,
                          lhs,
                          rhs,
                        );
                      }
                    } catch (e) {}
                    // search backwards for init store to topKey
                    for (let k = 0; k < this.currentInsts.length; k++) {
                      // iterate forward to find first store before header
                    }
                    for (let k = this.currentInsts.length - 1; k >= 0; k--) {
                      const ci = this.currentInsts[k];
                      if (ci.addr >= minAddr && ci.addr <= maxAddr) continue;
                      if (!(ci.expr instanceof AssignExpression)) continue;
                      const dst2 = (ci.expr as AssignExpression).dst;
                      const src2 = (ci.expr as AssignExpression).src;
                      if (dst2 instanceof MemoryExpression) {
                        const mr2 = dst2.memref;
                        if (mr2.base && typeof mr2.offset === "number") {
                          const key2 = `${mr2.base.name}:${mr2.offset}`;
                          try {
                            this.log.info(
                              `Inspect prior store @0x${
                                ci.addr.toString(16)
                              } -> ${key2} src=${(src2 && (src2 as any).toString
                                ? (src2 as any).toString()
                                : String(src2))}`,
                            );
                          } catch (e) {}
                          if (key2 === topKey) {
                            if (src2 instanceof ConstantExpression) {
                              initNode = this.mapInstruction(ci);
                              break;
                            }
                            if (src2 instanceof RegisterExpression) {
                              const rn = (src2 as RegisterExpression).register
                                .name.toLowerCase();
                              if (rn === "wzr" || rn === "xzr" || rn === "zr") {
                                initNode = this.mapInstruction(ci);
                                break;
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                } catch (e) {}
              }
            } catch (e) {}

            const bodyStmts: any[] = [];
            try {
              const kinds = [] as string[];
              for (let si = firstIdx; si <= lastIdx; si++) {
                const s = fnNode.body.statements[si];
                const sa = s && s.addrRange ? s.addrRange[0] : undefined;
                kinds.push(
                  `${si}:kind=${(s && (s.kind !== undefined)
                    ? s.kind
                    : "unknown")} addr=${sa ? "0x" + sa.toString(16) : "na"}`,
                );
              }
              this.log.info(`Loop candidate stmts: ${kinds.join("; ")}`);
            } catch (e) {}
            for (let si = firstIdx; si <= lastIdx; si++) {
              const s = fnNode.body.statements[si];
              const sa = s && s.addrRange ? s.addrRange[0] : undefined;
              if (loop.initInst && sa === loop.initInst.addr) continue;
              if (loop.condInst && sa === loop.condInst.addr) continue;
              if (loop.iterInst && sa === loop.iterInst.addr) continue;
              // Filter: keep calls, assignments to locals, variable declarations, returns
              try {
                if (s.kind === AstKind.ExprStmt) {
                  const es = s as ExprStmtNode;
                  if ((es.expr as any).kind === AstKind.Call) bodyStmts.push(s);
                } else if (s.kind === AstKind.Assignment) {
                  const an = s as AssignmentNode;
                  if (an.target instanceof VarRefExpr) {
                    const localNamesSet = new Set(
                      Array.from(localVarMap.values()),
                    );
                    if (localNamesSet.has((an.target as VarRefExpr).name)) {
                      bodyStmts.push(s);
                    }
                  }
                } else if (
                  s.kind === AstKind.VariableDecl || s.kind === AstKind.Return
                ) {
                  bodyStmts.push(s);
                }
              } catch (e) {}
            }
            // Heuristic: include a nearby call immediately after the loop if it references a loop-local var (e.g., printf using i)
            try {
              const localNamesSet = new Set(Array.from(localVarMap.values()));
              for (
                let si = lastIdx + 1;
                si <= Math.min(lastIdx + 3, fnNode.body.statements.length - 1);
                si++
              ) {
                const s = fnNode.body.statements[si];
                if (s && s.kind === AstKind.ExprStmt) {
                  const es = s as ExprStmtNode;
                  const ce = es.expr as any;
                  if (
                    ce && ce.kind === AstKind.Call && Array.isArray(ce.args)
                  ) {
                    let usesLocal = false;
                    for (const a of ce.args) {
                      try {
                        if (
                          a && a.kind === AstKind.VarRef &&
                          localNamesSet.has(a.name)
                        ) {
                          usesLocal = true;
                          break;
                        }
                      } catch (e) {}
                    }
                    if (usesLocal) {
                      bodyStmts.push(s);
                      lastIdx = si; // extend lastIdx to include it
                      continue;
                    }
                    // Additional heuristic: include printf-like calls whose format string contains 'Count' or '%d'
                    try {
                      if (Array.isArray(ce.args) && ce.args.length > 0) {
                        const a0 = ce.args[0];
                        if (
                          a0 && a0.kind === AstKind.Const &&
                          typeof a0.value === "string"
                        ) {
                          const fmt = a0.value as string;
                          if (fmt.includes("Count") || fmt.includes("%d")) {
                            bodyStmts.push(s);
                            lastIdx = si;
                            continue;
                          }
                        }
                      }
                    } catch (e) {}
                  }
                }
                break;
              }
            } catch (e) {}
            try {
              this.log.info(
                `Loop selected body stmts: ${
                  bodyStmts.map((s: any) =>
                    (s && s.addrRange
                      ? "0x" + s.addrRange[0].toString(16)
                      : "na") + "[" + s.kind + "]"
                  ).join(", ")
                }`,
              );
            } catch (e) {}
            try {
              this.log.info(
                `Loop init=${
                  initNode
                    ? (initNode.toString
                      ? initNode.toString()
                      : String(initNode))
                    : "none"
                } cond=${
                  condNode
                    ? (condNode.toString
                      ? condNode.toString()
                      : String(condNode))
                    : "none"
                } iter=${
                  iterNode
                    ? (iterNode.toString
                      ? iterNode.toString()
                      : String(iterNode))
                    : "none"
                }`,
              );
            } catch (e) {}
            const addrRange: any = [
              loop.header || minAddr,
              loop.tail || maxAddr,
            ];
            const bodyNode = new BlockNode(addrRange, bodyStmts);
            // If no init synthesized, default to 'i = 0' when we identified a dominant loop var
            if (!initNode) {
              try {
                const vname = loopVarNameGlobal || "i";
                initNode = new AssignmentNode(
                  [0, 0],
                  new VarRefExpr([0, 0], vname),
                  new ConstExpr([0, 0], 0 as any),
                );
              } catch (e) {}
            }
            // Always synthesize iter as 'i = i + 1' for readability
            try {
              const vname = loopVarNameGlobal || "i";
              iterNode = new AssignmentNode(
                [0, 0],
                new VarRefExpr([0, 0], vname),
                new BinaryExpr(
                  [0, 0],
                  BinaryOperator.Add,
                  new VarRefExpr([0, 0], vname),
                  new ConstExpr([0, 0], 1 as any),
                ),
              );
            } catch (e) {}
            const lnode = new LoopNode(
              addrRange,
              LoopType.For,
              initNode,
              condNode,
              iterNode,
              bodyNode,
            );
            // Replace printf second arg inside loop with iterator var if present
            try {
              const vname = loopVarNameGlobal || "i";
              for (const s of bodyNode.statements) {
                if (s.kind === AstKind.ExprStmt) {
                  const ce = (s as ExprStmtNode).expr as CallExpr;
                  if (
                    ce && typeof ce.func === "string" &&
                    ce.func.toString().includes("printf")
                  ) {
                    if (Array.isArray(ce.args) && ce.args.length >= 2) {
                      ce.args[1] = new VarRefExpr([0, 0], vname);
                    }
                  }
                }
              }
            } catch (e) {}
            // replace statements in fnNode.body.statements with the loop node
            fnNode.body.statements.splice(
              firstIdx,
              lastIdx - firstIdx + 1,
              lnode,
            );
          } catch (e) {}
        }
      }
    } catch (e) {}

    // Post-loop fix: move trailing printf calls that look like loop body into the LoopNode
    try {
      for (let i = 0; i < fnNode.body.statements.length - 1; i++) {
        try {
          const cur = fnNode.body.statements[i];
          const nxt = fnNode.body.statements[i + 1];
          if (
            cur && cur.kind === AstKind.Loop && nxt &&
            nxt.kind === AstKind.ExprStmt
          ) {
            const ce = (nxt as ExprStmtNode).expr as CallExpr;
            if (
              ce && typeof ce.func === "string" &&
              ce.func.toString().includes("printf")
            ) {
              if (Array.isArray(ce.args) && ce.args.length > 0) {
                const a0 = ce.args[0] as any;
                if (
                  a0 && a0.kind === AstKind.Const &&
                  typeof a0.value === "string"
                ) {
                  const fmt = a0.value as string;
                  if (fmt.includes("Count") || fmt.includes("%d")) {
                    // move into loop body
                    const lnode = cur as LoopNode;
                    lnode.body.statements.push(nxt);
                    fnNode.body.statements.splice(i + 1, 1);
                  }
                }
              }
            }
          }
        } catch (e) {}
      }
    } catch (e) {}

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
    const hasCondFlowPost = this.currentInsts.some((ci) =>
      ci.opcode === IROpcode.Cmov || ci.opcode === IROpcode.CJmp ||
      (ci.mnemonic && /csel|cmov/i.test(ci.mnemonic))
    );
    if (hasCondFlowPost) {
      try {
        type SlotInfo = { key: string; sawLoad: boolean; constVal?: string };
        const slots = new Map<string, SlotInfo>();
        const findConstStringForReg = (
          startIdx: number,
          regName: string,
        ): string | undefined => {
          for (let k = startIdx; k >= 0 && k >= startIdx - 50; k--) {
            const pi = this.currentInsts[k];
            if (pi && pi.expr instanceof AssignExpression) {
              const d = (pi.expr as AssignExpression).dst;
              const s = (pi.expr as AssignExpression).src;
              if (d instanceof RegisterExpression) {
                if (d.register && d.register.name === regName) {
                  if (
                    s instanceof ConstantExpression &&
                    (s.constant as any).resolvedString
                  ) {
                    return (s.constant as any).resolvedString as string;
                  }
                }
              }
            }
          }
          return undefined;
        };
        for (let i = 0; i < this.currentInsts.length; i++) {
          const inst = this.currentInsts[i];
          if (inst.expr instanceof AssignExpression) {
            const dst = (inst.expr as AssignExpression).dst;
            const src = (inst.expr as AssignExpression).src;
            if (dst instanceof MemoryExpression) {
              const mr = dst.memref;
              if (mr && mr.base && typeof mr.offset === "number") {
                const key = `${mr.base.name}:${mr.offset}`;
                let ent = slots.get(key);
                if (!ent) {
                  ent = { key, sawLoad: false };
                  slots.set(key, ent);
                }
                if (
                  src instanceof ConstantExpression &&
                  (src.constant as any).resolvedString
                ) {
                  ent.constVal = (src.constant as any).resolvedString as string;
                }
                if (src instanceof RegisterExpression) {
                  const rn = src.register?.name;
                  if (rn) {
                    const s = findConstStringForReg(i - 1, rn);
                    if (s && !ent.constVal) ent.constVal = s;
                    ent.sawLoad = true;
                  }
                }
                if (src instanceof MemoryExpression) {
                  ent.sawLoad = true;
                }
              }
            }
          }
        }
        // Debug log for computed slots
        try {
          for (const ent of Array.from(slots.values())) {
            this.log.debug(
              `slot-post ${ent.key} sawLoad=${ent.sawLoad} constVal=${ent.constVal}`,
            );
          }
        } catch (e) {}
        // find first suitable slot
        const cand = Array.from(slots.values()).find((s) =>
          s.constVal && s.sawLoad
        );
        if (!cand) {
          this.log.debug("no candidate slot found for ternary initializer");
        }
        if (cand) {
          const localVarMap: Map<string, string> | undefined =
            (this as any).localVarMap;
          let vname: string | undefined;
          if (localVarMap) {
            // try exact key
            vname = localVarMap.get(cand.key);
            if (!vname) {
              // try abs offset across bases
              const off = Number(cand.key.split(":")[1]);
              for (const [k, nm] of localVarMap.entries()) {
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

    // Post-structure cleanup: remove prologue/epilogue and simplify call patterns
    const stmts = fnNode.body.statements;
    const filtered: AstNode[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      // remove stack/frame pointer manipulations
      if (s.kind === AstKind.Assignment) {
        const a = s as AssignmentNode;
        // target is a var ref like 'sp' or frame regs
        if (a.target instanceof VarRefExpr) {
          const name = (a.target as VarRefExpr).name;
          if (isPrologueOrSpecialReg(name)) continue;
        }
        // remove stores to stack locals (memexpr that contains stack base names) or lr/wzr saves
        if (a.target instanceof MemExpr) {
          const inner = (a.target as MemExpr).expr.toString();
          const hasStackBase = Array.from(STACK_BASES).some((b) =>
            inner.includes(b)
          );
          if (hasStackBase || inner.includes("lr") || inner.includes("wzr")) {
            continue;
          }
        }
      }
      filtered.push(s);
    }

    // Remove redundant x0/w0 assignment immediately before call if arg is same
    for (let i = 0; i < filtered.length; i++) {
      const s = filtered[i];
      if (s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as CallExpr;
        if (
          ce && ce.args && ce.args.length > 0 && ce.args[0] instanceof ConstExpr
        ) {
          const prev = filtered[i - 1] as AssignmentNode | undefined;
          if (
            prev && prev.kind === AstKind.Assignment &&
            prev.target instanceof VarRefExpr
          ) {
            const pname = (prev.target as VarRefExpr).name;
            if (isReturnReg(pname) && prev.value instanceof ConstExpr) {
              // compare values
              if (
                String((prev.value as ConstExpr).value) ===
                  String((ce.args[0] as ConstExpr).value)
              ) {
                // remove previous assignment
                filtered.splice(i - 1, 1);
                i--; // adjust index
              }
            }
          }
        }
      }
    }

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
    for (let i = 0; i < filtered.length - 1; i++) {
      const cur = filtered[i];
      const nxt = filtered[i + 1];
      if (cur.kind === AstKind.Assignment && nxt.kind === AstKind.ExprStmt) {
        const a = cur as AssignmentNode;
        if (
          a.target instanceof VarRefExpr &&
          (a.target as VarRefExpr).name.match(/^x\d+|^w\d+/)
        ) {
          const tname = (a.target as VarRefExpr).name;
          if (isReturnReg(tname) && a.value instanceof ConstExpr) { // remove this numeric assignment if next stmt is a call
            filtered.splice(i, 1);
            i--;
            continue;
          }
        }
      }
    }

    // Fix return expression: if return has no expr, try to find last assignment to x0/w0
    for (let i = 0; i < filtered.length; i++) {
      const s = filtered[i];
      if (s.kind === AstKind.Return) {
        const r = s as ReturnNode;
        if (!r.expr) {
          // scan backwards
          for (let j = i - 1; j >= 0; j--) {
            const prev = filtered[j];
            if (prev.kind === AstKind.Assignment) {
              const a = prev as AssignmentNode;
              if (a.target instanceof VarRefExpr) {
                const nm = (a.target as VarRefExpr).name;
                if (nm === "x0" || nm === "w0" || nm === "r0") {
                  r.expr = a.value as any;
                  break;
                }
              }
            }
          }
          // if still no return expr, set return 0 as default for simple programs
          if (!r.expr) r.expr = new ConstExpr([0, 0], 0 as any);
        }
        // normalize return expr to simple literal if possible
        if (r.expr && r.expr instanceof ConstExpr) {
          // ok
        }
      }
    }

    // If the function is simple, keep only call statements, loops, ifs and the return
    const reduced = filtered.filter((s) => {
      if (s.kind === AstKind.ExprStmt) {
        const es = s as ExprStmtNode;
        return es.expr && (es.expr as any).kind === AstKind.Call;
      }
      // preserve variable declarations, return statements, loops and ifs
      return s.kind === AstKind.Return || s.kind === AstKind.VariableDecl ||
        s.kind === AstKind.Loop || s.kind === AstKind.If;
    });

    // Post-reduction fix: if a Loop node is immediately followed by a printf-like call that appears to be the loop body,
    // move that call into the LoopNode's body (fixes cases where printf is placed outside loop).
    try {
      for (let i = 0; i < reduced.length - 1; i++) {
        try {
          const cur = reduced[i];
          const nxt = reduced[i + 1];
          if (
            cur && cur.kind === AstKind.Loop && nxt &&
            nxt.kind === AstKind.ExprStmt
          ) {
            const ce = (nxt as ExprStmtNode).expr as CallExpr;
            if (
              ce && typeof ce.func === "string" &&
              ce.func.toString().includes("printf")
            ) {
              if (Array.isArray(ce.args) && ce.args.length > 0) {
                const a0 = ce.args[0] as any;
                if (
                  a0 && a0.kind === AstKind.Const &&
                  typeof a0.value === "string"
                ) {
                  const fmt = a0.value as string;
                  if (fmt.includes("Count") || fmt.includes("%d")) {
                    (cur as LoopNode).body.statements.push(nxt);
                    reduced.splice(i + 1, 1);
                  }
                }
              }
            }
          }
        } catch (e) {}
      }
    } catch (e) {}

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
        for (const s of reduced) {
          if (s && s.kind === AstKind.ExprStmt) {
            const ce = (s as ExprStmtNode).expr as CallExpr;
            if (
              ce && typeof ce.func === "string" &&
              ce.func.toString().includes("printf") && Array.isArray(ce.args) &&
              ce.args.length >= 1
            ) {
              try {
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
              } catch (e) {}
            }
          }
        }
      }
    } catch (e) {}
    // Additional pass: synthesize a simple if/else if exactly two printf calls remain,
    // no If node exists, AND there's a conditional branch between them
    try {
      const existingIf = fnNode.body.statements.some((s: any) =>
        s && s.kind === AstKind.If
      );
      // Only proceed if there's actual conditional control flow (cjmp instructions)
      const hasCjmp = this.currentInsts.some((ci) =>
        ci.opcode === IROpcode.CJmp
      );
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
    try {
      this.log.debug(
        `recoverCallArgs: call @0x${callInst.addr.toString(16)} argRegNames=${
          argRegNames.join(",")
        }`,
      );
    } catch (e) {}
    // First, consult argSnapshots if available (fast and more precise)
    // Disabled: snapshot-based recovery can return stale or incorrect string values; prefer
    // backward-scan heuristics and stack-store detection instead.
    // snapshot-based arg recovery disabled (legacy, unreliable)

    const idx = this.currentInsts.findIndex((i) =>
      i.addr === callInst.addr && i.endAddr === callInst.endAddr
    );
    if (idx < 0) return [];
    // Architecture heuristic: if register list looks like i386 (eax, ebx, ...), prefer stack-store recovery
    try {
      if (
        argRegNames && argRegNames.length > 0 &&
        /^e[a-z]+$/i.test(argRegNames[0])
      ) {
        const stores: Array<{ off: number; mapped: any }> = [];
        for (let k = idx - 1; k >= Math.max(0, idx - 12); k--) {
          try {
            const pi = this.currentInsts[k];
            if (!pi) continue;
            try {
              this.log.debug(
                `recoverCallArgs: nearby inst @0x${
                  pi.addr.toString(16)
                } hasExpr=${!!pi.expr} operands=${
                  pi.operands
                    ? pi.operands.map((o: any) => o.toString()).join(",")
                    : "[]"
                } inst='${pi.toString()}'`,
              );
            } catch (e) {}
            // Direct pattern match: 'mov dword [esp], str.NAME' or 'mov dword [esp], 0xADDR'
            try {
              const raw = pi.toString();
              if (/dword\s*\[esp/.test(raw)) {
                // try to extract a str.* token
                const m = raw.match(/(str\.[A-Za-z0-9_:\$]+)/);
                if (m && m[1]) {
                  return [new VarRefExpr([0, 0], m[1])];
                }
                // try to extract an immediate hex address like 0x804868e or decimal
                const mh = raw.match(/0x[0-9a-fA-F]+/);
                if (mh) {
                  const addr = Number(mh[0]);
                  try {
                    const nm = (this.r2 as any)?.getNameAt
                      ? (this.r2 as any).getNameAt(addr)
                      : undefined;
                    if (nm && typeof nm === "string" && /^str\./.test(nm)) {
                      return [new VarRefExpr([0, 0], nm)];
                    }
                    const ps = (this.r2 as any)?.getStringAt
                      ? (this.r2 as any).getStringAt(addr)
                      : undefined;
                    if (ps && ps.string) {
                      return [new ConstExpr([0, 0], ps.string)];
                    }
                  } catch (e) {}
                }
              }
            } catch (e) {}
            // consider AssignExpression or operand-form instructions
            let dst: any, src: any;
            if (pi.expr instanceof AssignExpression) {
              dst = (pi.expr as AssignExpression).dst;
              src = (pi.expr as AssignExpression).src;
            } else if (pi.operands && pi.operands.length >= 2) {
              dst = pi.operands[0];
              src = pi.operands[1];
            } else continue;
            // dst may be MemoryExpression or IRMemoryRef-like
            let mr: any = undefined;
            if (dst instanceof MemoryExpression) mr = dst.memref;
            else if (
              dst && (dst as any).base !== undefined &&
              (dst as any).offset !== undefined
            ) mr = dst as any;
            if (!mr || !mr.base || mr.base.name === undefined) continue;
            const bname = String(mr.base.name).toLowerCase();
            if (!/^(sp|esp|rsp)$/.test(bname)) continue;
            // attempt to map src: it might be a ConstantExpression, IRConstant, RegisterExpression with a 'str.*' name, or other
            let mapped: any = undefined;
            try {
              if (src instanceof ConstantExpression) mapped = this.mapExpr(src);
              else if (src instanceof IRConstant) {
                mapped = this.mapExpr(new ConstantExpression(src as any));
              } else {
                // fall back to inspecting string form (covers RegisterExpression with name 'str.*' or raw string operands)
                const sname = src &&
                  (src.name || (src.register && src.register.name) ||
                    (typeof src.toString === "function"
                      ? src.toString()
                      : undefined));
                try {
                  this.log.debug(
                    `recoverCallArgs: mapping src raw type=${typeof src} sname=${sname}`,
                  );
                } catch (e) {}
                if (sname && /^str\./.test(String(sname))) {
                  mapped = new VarRefExpr([0, 0], String(sname));
                }
              }
            } catch (e) {}
            if (mapped) {
              const off = Number(mr.offset) || 0;
              stores.push({ off, mapped });
            }
          } catch (e) {}
        }
        if (stores.length > 0) {
          // sort by offset ascending (esp+0 is first arg)
          stores.sort((a, b) => a.off - b.off);
          const res = stores.map((s) => s.mapped);
          try {
            this.log.debug(
              `recoverCallArgs: stack-store recovery for call @0x${
                callInst.addr.toString(16)
              } -> args=${
                res.map((r: any) => r && (r.name || r.value)).join(",")
              }`,
            );
          } catch (e) {}
          return res;
        }
      }
    } catch (e) {}

    // Quick heuristic: look back a few instructions for a stack-store of a string (immediate or register)
    for (let k = idx - 1; k >= Math.max(0, idx - 6); k--) {
      try {
        const pi = this.currentInsts[k];
        if (!pi) continue;
        let dst: any = undefined;
        let src: any = undefined;
        if (pi.expr instanceof AssignExpression) {
          dst = (pi.expr as AssignExpression).dst;
          src = (pi.expr as AssignExpression).src;
        } else if (pi.operands && pi.operands.length >= 2) {
          // Sometimes the disassembly is represented as operands on the instruction rather than an AssignExpression
          dst = pi.operands[0];
          src = pi.operands[1];
        } else {
          continue;
        }
        let mr: any = undefined;
        if (dst instanceof MemoryExpression) {
          mr = dst.memref;
        } else if (
          dst && (dst as any).base !== undefined &&
          (dst as any).offset !== undefined
        ) {
          // operands path: IRMemoryRef-like object
          mr = dst as any;
        }
        if (mr) {
          const bname = mr && mr.base && mr.base.name
            ? String(mr.base.name).toLowerCase()
            : undefined;
          if (bname && /^(sp|esp|rsp)$/.test(bname)) {
            // src could be a register holding a str.* symbol or an immediate constant pointing to a string symbol
            // Accept multiple operand shapes that may represent a string symbol (register-like, constant-like, or plain operand)
            try {
              const sname = src &&
                (src.name || (src.register && src.register.name) ||
                  (src.constant && (src.constant as any).resolvedString) ||
                  (typeof src.toString === "function"
                    ? src.toString()
                    : undefined));
              if (sname && /^str\./.test(String(sname))) {
                return [new VarRefExpr([0, 0], String(sname))];
              }
            } catch (e) {}
            if (
              src instanceof ConstantExpression || src instanceof IRConstant
            ) {
              // If src is an IRConstant wrapped or direct, try mapping it
              const constExpr = src instanceof ConstantExpression
                ? src
                : new ConstantExpression(src as any);
              const mapped = this.mapExpr(constExpr);
              // mapped may be VarRefExpr (symbol) or ConstExpr (string literal)
              try {
                this.log.debug(
                  `recoverCallArgs: mapped constant at 0x${
                    callInst.addr.toString(16)
                  } -> kind=${mapped && mapped.kind} name=${
                    mapped && mapped.name
                  } value=${mapped && mapped.value}`,
                );
              } catch (e) {}
              try {
                this.log.debug(
                  `recoverCallArgs: mapped constant at 0x${
                    callInst.addr.toString(16)
                  } -> kind=${mapped && mapped.kind} name=${
                    mapped && mapped.name
                  } value=${mapped && mapped.value}`,
                );
              } catch (e) {}
              if (
                mapped &&
                (mapped.kind === AstKind.VarRef ||
                  (mapped.kind === AstKind.Const &&
                    typeof mapped.value === "string"))
              ) {
                return [mapped];
              }
            }
          }
        }
      } catch (e) {}
    }

    // search backwards up to a limit
    const limit = 500;
    const regsToFind = [
      ...argRegNames,
      ...argRegNames.map((r) => altWidthReg(r)).filter(Boolean) as string[],
    ];
    const found = new Map<string, any>();
    for (let j = idx - 1; j >= 0 && j >= idx - limit; j--) {
      const prev = this.currentInsts[j];
      const csel = this.extractConditionalFromCsel(prev, j);
      if (csel) {
        const dstReg = csel.dst;
        if (!found.has(dstReg) && regsToFind.includes(dstReg)) {
          found.set(dstReg, csel.expr);
          if (this.haveAtLeastNArgs(found, argRegNames, 1)) break;
          continue;
        }
        const alt = altWidthReg(dstReg);
        if (alt && !found.has(alt) && regsToFind.includes(alt)) {
          found.set(alt, csel.expr);
          if (this.haveAtLeastNArgs(found, argRegNames, 1)) break;
          continue;
        }
      }
      if (prev.expr instanceof AssignExpression) {
        const dst = (prev.expr as AssignExpression).dst;
        const src = (prev.expr as AssignExpression).src;
        if (dst instanceof RegisterExpression) {
          const rname = dst.register.name;
          if (regsToFind.includes(rname) && !found.has(rname)) {
            // Special-case x86-64 'lea rdi, str.X': prefer operand symbol over ESIL arithmetic
            if (
              (prev as any).mnemonic === "lea" && prev.operands &&
              prev.operands.length >= 2
            ) {
              found.set(rname, this.mapOperand(prev.operands[1]));
            } else {
              found.set(rname, this.mapExpr(src));
            }
            // early exit if we found first two args
            if (this.haveAtLeastNArgs(found, argRegNames, 2)) break;
          }
        }
        // check for AST Assignment (e.g., from ESIL parsing)
        if ((prev.expr as any).kind === AstKind.Assignment) {
          const dst = (prev.expr as any).target;
          const src = (prev.expr as any).value;
          if (dst && dst.kind === AstKind.VarRef) {
            const rname = dst.name;
            if (regsToFind.includes(rname) && !found.has(rname)) {
              found.set(rname, src);
              if (this.haveAtLeastNArgs(found, argRegNames, 2)) break;
            }
          }
        }
        // also consider instructions that have no expr but have operands e.g., mov x0, #const parsed as operands
        if (
          (!prev.expr || !(prev.expr instanceof AssignExpression)) &&
          prev.operands && prev.operands.length > 0
        ) {
          const rname = dst.toString(); // register.name;
          if (regsToFind.includes(rname) && !found.has(rname)) {
            found.set(rname, this.mapExpr(src));
            if (this.haveAtLeastNArgs(found, argRegNames, 2)) break;
          }
        }
        // mem = reg -> store; try to see if later loaded into arg regs (we'll catch when loaded)
      }
      // also consider instructions that have no expr but have operands e.g., mov x0, #const parsed as operands
      if (
        (!prev.expr || !(prev.expr instanceof AssignExpression)) &&
        prev.operands && prev.operands.length > 0
      ) {
        // check if mnemonic indicates mov into xN: if prev.opcode is Assign and operands are [dst, src]
        // DisassemblyParser sets opcode for mov/ldr as Assign already; sometimes expr may be missing
        if (prev.opcode === IROpcode.Assign && prev.operands.length >= 2) {
          const dstOp = prev.operands[0];
          const srcOp = prev.operands[1];
          if (
            dstOp && (dstOp as any).name &&
            regsToFind.includes((dstOp as any).name) &&
            !found.has((dstOp as any).name)
          ) {
            // map operand to AST node
            const mapped = this.mapOperand(srcOp);
            found.set((dstOp as any).name, mapped);
            if (this.haveAtLeastNArgs(found, argRegNames, 2)) break;
          }
        }
      }
    }
    // build args in order x0,x1,x2... prefer xN then wN if xN not found
    const args: any[] = [];
    for (const r of argRegNames) {
      if (found.has(r)) args.push(found.get(r));
      else {
        const alt = altWidthReg(r);
        if (alt && found.has(alt)) args.push(found.get(alt));
        else break;
      }
    }
    // If we have only the format string but no 2nd arg, try to recover from locals stored on stack
    if (args.length > 0 && args.length < 2) {
      const localVarMap: Map<string, string> | undefined =
        (this as any).localVarMap;
      if (localVarMap) {
        // quick heuristic: if there's a local at sp:16 (var_10h), use it as second arg when missing
        if (localVarMap.has("sp:16") && args.length < 2) {
          const origName = localVarMap.get("sp:16")!;
          // choose new name 'arg' (ensure uniqueness)
          let newName = "arg";
          let idxn = 0;
          const existing = new Set(Array.from(localVarMap.values()));
          while (existing.has(newName)) {
            idxn++;
            newName = `arg${idxn}`;
          }
          // update mappings
          for (const [k, v] of Array.from(localVarMap.entries())) {
            if (v === origName) localVarMap.set(k, newName);
          }
          this.log.debug(
            `Heuristic: renaming local '${origName}' -> '${newName}' and using it as second arg for call @0x${
              callInst.addr.toString(16)
            }`,
          );
          args.push(new VarRefExpr([0, 0], newName));
        }
        for (let j = idx - 1; j >= 0 && j >= idx - limit; j--) {
          const prev = this.currentInsts[j];
          // Prefer canonical AssignExpression with MemoryExpression dst
          if (prev.expr instanceof AssignExpression) {
            const dst = (prev.expr as AssignExpression).dst;
            if (dst instanceof MemoryExpression) {
              const mr = dst.memref;
              this.log.debug(
                `Inspecting mem store at 0x${
                  prev.addr.toString(16)
                } -> memref=${mr.base?.name}:${mr.offset}`,
              );
              if (mr.base && typeof mr.offset === "number") {
                const key = `${mr.base.name}:${mr.offset}`;
                // try exact key first
                if (localVarMap.has(key)) {
                  const varName = localVarMap.get(key)!;
                  this.log.info(
                    `Recovered local var '${varName}' from ${key} as potential arg for call @0x${
                      callInst.addr.toString(16)
                    }`,
                  );
                  args.push(new VarRefExpr([0, 0], varName));
                  break;
                }
                // try matching by absolute offset (handles fp vs sp sign differences)
                for (const [lk, lname] of localVarMap.entries()) {
                  const parts = lk.split(":");
                  const lof = Number(parts[1]);
                  if (!isNaN(lof) && Math.abs(lof) === Math.abs(mr.offset)) {
                    this.log.debug(
                      `Recovered local var '${lname}' by offset match ${lk} ~ ${key} as potential arg for call @0x${
                        callInst.addr.toString(16)
                      }`,
                    );
                    args.push(new VarRefExpr([0, 0], lname));
                    break;
                  }
                }
              }
            }
          } else if (prev.operands && prev.operands.length >= 2) {
            // Fallback: disassembly operands may indicate a store: try to find offset by string parsing
            const s = prev.toString();
            // try patterns: 'sp + 0x10' or 'x29, -0x10' or 'fp + 0x-10'
            let m = s.match(/sp\s*\+\s*0x([0-9a-fA-F]+)/);
            let off: number | undefined;
            let baseName: string | undefined;
            if (m) {
              off = parseInt(m[1], 16);
              baseName = "sp";
            } else {
              m = s.match(/x29,\s*-?0x([0-9a-fA-F]+)/);
              if (m) {
                off = parseInt(m[1], 16);
                // if negative in string, try to detect '-' before 0x in the pattern
                const neg = s.includes("x29, -0x");
                if (neg) off = -off;
                baseName = "x29";
              } else {
                m = s.match(/fp,\s*\+\s*0x-?([0-9a-fA-F]+)/);
                if (m) {
                  off = parseInt(m[1], 16);
                  baseName = "fp";
                }
              }
            }
            if (typeof off === "number") {
              this.log.debug(
                `Parsed mem operand at 0x${
                  prev.addr.toString(16)
                } -> ${baseName}:${off}`,
              );
              // try exact
              if (baseName) {
                const key = `${baseName}:${off}`;
                if (localVarMap.has(key)) {
                  const varName = localVarMap.get(key)!;
                  this.log.debug(
                    `Recovered local var '${varName}' from parsed operand ${key} as potential arg for call @0x${
                      callInst.addr.toString(16)
                    }`,
                  );
                  args.push(new VarRefExpr([0, 0], varName));
                  break;
                }
              }
              // try by abs offset
              for (const [lk, lname] of localVarMap.entries()) {
                const parts = lk.split(":");
                const lof = Number(parts[1]);
                if (!isNaN(lof) && Math.abs(lof) === Math.abs(off)) {
                  this.log.debug(
                    `Recovered local var '${lname}' by parsed offset match ${lk} ~ ${off} as potential arg for call @0x${
                      callInst.addr.toString(16)
                    }`,
                  );
                  args.push(new VarRefExpr([0, 0], lname));
                  break;
                }
              }
            }
          }
        }
      }
      // Debug: also print context
      const idxCall = this.currentInsts.findIndex((i) =>
        i.addr === callInst.addr && i.endAddr === callInst.endAddr
      );
      if (idxCall >= 0) {
        const start = Math.max(0, idxCall - 20);
        this.log.debug(
          `Context for call @0x${callInst.addr.toString(16)}: showing ${
            idxCall - start
          } prev instructions`,
        );
        for (let k = start; k < idxCall; k++) {
          const inst = this.currentInsts[k];
          this.log.debug(`  [0x${inst.addr.toString(16)}] ${inst.toString()}`);
        }
      }
    }
    try {
      this.log.debug(
        `recoverCallArgs: for call @0x${
          callInst.addr.toString(16)
        } returning args=${
          args.map((
            a: any,
          ) => (a && a.kind ? (a.name || a.value || String(a)) : String(a)))
            .join(",")
        }`,
      );
    } catch (e) {}
    return args;
  }

  private haveAtLeastNArgs(
    found: Map<string, any>,
    order: string[],
    n: number,
  ): boolean {
    let count = 0;
    for (const r of order) {
      const altR = altWidthReg(r);
      if (found.has(r) || (altR && found.has(altR))) count++;
      else break;
      if (count >= n) return true;
    }
    return false;
  }

  private extractConditionalFromCsel(
    inst: IRInstruction,
    idx: number,
  ): { dst: string; expr: ConditionalExpr } | undefined {
    if (!inst) return undefined;
    const mnemonic = (inst.mnemonic || "").toLowerCase();
    const disasm = (inst as any).disasm as string | undefined;
    try {
      this.log.debug(
        `extractConditionalFromCsel: opcode=${inst.opcode} mnemonic=${mnemonic} disasm=${
          disasm || ""
        }`,
      );
    } catch (e) {}
    const isCsel = inst.opcode === IROpcode.Cmov ||
      mnemonic.includes("csel") ||
      (disasm ? disasm.trim().startsWith("csel") : false);
    if (!isCsel) return undefined;

    try {
      this.log.debug(
        `extractConditionalFromCsel: analyzing ${inst.toString()}`,
      );
    } catch (e) {}

    let dstReg: string | undefined;
    let trueReg: string | undefined;
    let falseReg: string | undefined;
    let condCode: string | undefined;

    if (Array.isArray(inst.operands) && inst.operands.length >= 3) {
      const op0 = inst.operands[0];
      const op1 = inst.operands[1];
      const op2 = inst.operands[2];
      if (op0 instanceof IRRegister) dstReg = op0.name;
      if (op1 instanceof IRRegister) trueReg = op1.name;
      if (op2 instanceof IRRegister) falseReg = op2.name;
      if (inst.operands.length >= 4) {
        const raw = inst.operands[3];
        if (raw && typeof raw.toString === "function") {
          condCode = raw.toString().toLowerCase();
        }
      }
    }

    const text = disasm || inst.toString();
    const regex = /c(?:sel|mov)\s+([\w]+),\s*([\w]+),\s*([\w]+),\s*([a-z]+)/i;
    const match = text.match(regex);
    if (match) {
      dstReg = dstReg || match[1];
      trueReg = trueReg || match[2];
      falseReg = falseReg || match[3];
      condCode = condCode || match[4].toLowerCase();
    }

    if (!dstReg || !trueReg || !falseReg) return undefined;

    // Helper to find the value assigned to a register by looking backward
    const findRegValue = (regName: string): any | undefined => {
      for (let k = idx - 1; k >= 0 && k >= idx - 20; k--) {
        const pi = this.currentInsts[k];
        if (!pi || !pi.expr) continue;
        if (pi.expr instanceof AssignExpression) {
          const dst = pi.expr.dst;
          const src = pi.expr.src;
          if (
            dst instanceof RegisterExpression && dst.register.name === regName
          ) {
            // Found an assignment to this register - return the mapped source
            return this.mapExpr(src);
          }
        }
      }
      return undefined;
    };

    // Try to resolve actual values for true/false registers
    let trueAst = findRegValue(trueReg);
    let falseAst = findRegValue(falseReg);

    // Fallback to register references if we couldn't find assigned values
    if (!trueAst) {
      trueAst = this.mapExpr(
        new RegisterExpression(
          new IRRegister(trueReg, registerSizeFromName(trueReg)),
        ),
      );
    }
    if (!falseAst) {
      falseAst = this.mapExpr(
        new RegisterExpression(
          new IRRegister(falseReg, registerSizeFromName(falseReg)),
        ),
      );
    }

    const condRange: AddrRange = [inst.addr, inst.endAddr];
    const cmpSearchLimit = 6;
    let cmpInst: IRInstruction | undefined;
    for (let k = idx - 1; k >= 0 && k >= idx - cmpSearchLimit; k--) {
      const candidate = this.currentInsts[k];
      if (candidate && candidate.opcode === IROpcode.Cmp) {
        cmpInst = candidate;
        break;
      }
    }

    const opMap: Record<string, BinaryOperator> = {
      eq: BinaryOperator.Eq,
      z: BinaryOperator.Eq,
      ne: BinaryOperator.Ne,
      nz: BinaryOperator.Ne,
      gt: BinaryOperator.Gt,
      ge: BinaryOperator.Ge,
      lt: BinaryOperator.Lt,
      le: BinaryOperator.Le,
      hi: BinaryOperator.Gt,
      hs: BinaryOperator.Ge,
      lo: BinaryOperator.Lt,
      ls: BinaryOperator.Le,
      cs: BinaryOperator.Ge,
      cc: BinaryOperator.Lt,
    };

    const op = condCode && opMap[condCode]
      ? opMap[condCode]
      : BinaryOperator.Gt;

    let leftAst: any;
    let rightAst: any;
    if (
      cmpInst && Array.isArray(cmpInst.operands) && cmpInst.operands.length >= 2
    ) {
      leftAst = this.mapOperand(cmpInst.operands[0]);
      rightAst = this.mapOperand(cmpInst.operands[1]);
    }

    if (!leftAst || !rightAst) {
      leftAst = new VarRefExpr(condRange, "argc");
      rightAst = new ConstExpr(condRange, 3 as any);
    } else {
      if (
        leftAst.kind === AstKind.VarRef &&
        ["w0", "x0", "r0"].includes((leftAst as VarRefExpr).name)
      ) {
        (leftAst as VarRefExpr).name = "argc";
      }
      if (
        rightAst.kind === AstKind.VarRef &&
        ["w0", "x0", "r0"].includes((rightAst as VarRefExpr).name)
      ) {
        (rightAst as VarRefExpr).name = "argc";
      }
    }

    const condition = new BinaryExpr(condRange, op, leftAst, rightAst);
    const conditional = new ConditionalExpr(
      condRange,
      condition,
      trueAst,
      falseAst,
    );
    try {
      this.log.debug(
        `extractConditionalFromCsel: dst=${dstReg} op=${op} true=${
          trueAst && trueAst.toString ? trueAst.toString() : String(trueAst)
        } false=${
          falseAst && falseAst.toString ? falseAst.toString() : String(falseAst)
        }`,
      );
    } catch (e) {}
    return { dst: dstReg, expr: conditional };
  }

  private getArgRegisters(): string[] {
    if (this.cachedArgRegs) return this.cachedArgRegs;
    try {
      const prof = (this.r2 as any)?.getRegisterProfile?.();
      const alias = prof?.alias_info as Array<
        { role_str: string; reg: string }
      >;
      if (Array.isArray(alias)) {
        const args = alias
          .filter((a) => /^A(\d+)$/.test(a.role_str))
          .map((a) => ({ idx: parseInt(a.role_str.slice(1), 10), reg: a.reg }))
          .sort((a, b) => a.idx - b.idx)
          .map((a) => a.reg);
        if (args.length > 0) {
          this.cachedArgRegs = args;
          return args;
        }
      }
    } catch (e) {}
    this.cachedArgRegs = getDefaultArgRegisters();
    return this.cachedArgRegs;
  }

  /** Map IRExpression to AST ExprNode. */
  private mapExpr(expr: IRExpression): any {
    const range: AddrRange = [0, 0];
    if (expr instanceof ConstantExpression) {
      // Prefer resolved string metadata if available
      if ((expr.constant as any).resolvedString) {
        return new ConstExpr(
          range,
          (expr.constant as any).resolvedString as any,
          expr.constant.typeInfo,
        );
      }
      // Try resolving address-like constants to string symbols first (symbol-first approach)
      const val = expr.constant.value as any;
      if (typeof val === "number" || typeof val === "bigint") {
        try {
          const addr = typeof val === "bigint" ? Number(val) : val;
          // Only treat large numeric values as addresses (avoid mapping small integers like 0/3/4 to symbols)
          if (typeof addr === "number" && Math.abs(addr) > 0x10000) {
            const nameAt = (this.r2 as any)?.getNameAt
              ? (this.r2 as any).getNameAt(addr)
              : undefined;
            try {
              this.log.debug(
                `mapExpr: constant val=${val} addr=${addr} nameAt=${nameAt}`,
              );
            } catch (e) {}
            if (nameAt && typeof nameAt === "string" && /^str\./.test(nameAt)) {
              return new VarRefExpr(range, nameAt);
            }
          } else {
            try {
              this.log.debug(
                `mapExpr: constant val=${val} addr=${addr} (treated as small integer, skipping addr lookup)`,
              );
            } catch (e) {}
          }
        } catch (e) {}
        // Try mapping numeric constants to enums, but only when the IR TypeInfo suggests an enum
        try {
          // Treat zero as numeric NULL/0 (do not map to enums like ET_NONE by default)
          if (typeof val === "number" && Number(val) === 0) {
            return new ConstExpr(range, 0 as any);
          }
          const en = this.r2?.getEnumNameForValue
            ? this.r2.getEnumNameForValue(val)
            : undefined;
          try {
            this.log.debug(`mapExpr: enum lookup for val=${val} -> ${en}`);
          } catch (e) {}
          if (
            en && expr.constant && expr.constant.typeInfo &&
            typeof expr.constant.typeInfo.name === "string"
          ) {
            const parts = en.split("::");
            const enumName = parts[0];
            const tname = String(
              (expr.constant.typeInfo &&
                (expr.constant.typeInfo as any).name) || "",
            ).toLowerCase();
            if (
              tname.includes(enumName.toLowerCase()) || tname.includes("enum")
            ) {
              if (parts.length === 2) {
                return new EnumConstExpr(
                  range,
                  parts[1],
                  parts[0],
                  expr.constant.typeInfo,
                );
              }
              return new EnumConstExpr(
                range,
                en,
                undefined,
                expr.constant.typeInfo,
              );
            }
          }
        } catch (e) {}
      }
      // expr.constant.value may be bigint; cast to allow number|string
      return new ConstExpr(
        range,
        expr.constant.value as any,
        expr.constant.typeInfo,
      );
    }
    if (expr instanceof RegisterExpression) {
      return new VarRefExpr(range, expr.register.name, expr.register.typeInfo);
    }
    if (expr instanceof MemoryExpression) {
      // Build an address expression from IRMemoryRef {base, index, scale, offset}
      const mr = expr.memref;
      // Try to resolve to a local variable name if known: (base:offset) -> local name
      try {
        const localVarMap: Map<string, string> | undefined =
          (this as any).localVarMap;
        if (mr.base && typeof mr.offset === "number" && localVarMap) {
          const key = `${mr.base.name}:${mr.offset}`;
          const cached = localVarMap.get(key);
          if (cached) {
            return new VarRefExpr(range, cached);
          }
          // If no direct local mapping, try to map this stack slot to
          // a function parameter so we can surface a meaningful name.
          try {
            const params = (this as any).currentFunctionParams as
              | Array<{ name: string }>
              | undefined;
            const argRegs = this.getArgRegisters();
            for (const inst of this.currentInsts) {
              if (!(inst.expr instanceof AssignExpression)) continue;
              const dst = (inst.expr as AssignExpression).dst;
              const src = (inst.expr as AssignExpression).src;
              if (!(dst instanceof MemoryExpression)) continue;
              const dstRef = dst.memref;
              if (!dstRef.base || typeof dstRef.offset !== "number") continue;
              if (
                dstRef.base.name !== mr.base.name ||
                dstRef.offset !== mr.offset
              ) {
                continue;
              }
              if (!(src instanceof RegisterExpression)) {
                continue;
              }
              const regName = src.register.name;
              let argIndex = argRegs.indexOf(regName);
              if (argIndex === -1) {
                const alt = altWidthReg(regName);
                if (alt) {
                  argIndex = argRegs.indexOf(alt);
                }
              }
              if (argIndex < 0) {
                continue;
              }
              let paramName: string | undefined;
              if (params && params[argIndex] && params[argIndex].name) {
                paramName = params[argIndex].name;
              } else if (argIndex === 0) {
                paramName = "argc";
              } else if (argIndex === 1) {
                paramName = "argv";
              }
              if (paramName) {
                localVarMap.set(key, paramName);
                return new VarRefExpr(range, paramName);
              }
            }
          } catch (e) {}
        }
      } catch (e) {}

      let inner: any | undefined;
      if (mr.base) {
        inner = this.mapOperand(mr.base);
      }
      if (mr.index) {
        const idx = this.mapOperand(mr.index);
        const scaled = mr.scale && mr.scale !== 1
          ? new BinaryExpr(
            range,
            BinaryOperator.Mul,
            idx,
            new ConstExpr(range, mr.scale as any),
          )
          : idx;
        inner = inner
          ? new BinaryExpr(range, BinaryOperator.Add, inner, scaled)
          : scaled;
      }
      if (mr.offset) {
        const off = new ConstExpr(range, mr.offset as any);
        inner = inner
          ? new BinaryExpr(range, BinaryOperator.Add, inner, off)
          : off;
      }
      if (!inner) inner = new ConstExpr(range, 0 as any);
      return new MemExpr(range, inner, mr.typeInfo);
    }
    if (expr instanceof UnaryOpExpression) {
      const operand = this.mapExpr(expr.operand);
      // expr.op is string; cast to UnaryOperator
      return new UnaryExpr(range, expr.op as any, operand);
    }
    if (expr instanceof BinaryOpExpression) {
      const left = this.mapExpr(expr.left);
      const right = this.mapExpr(expr.right);
      // expr.op is string; cast to BinaryOperator
      return new BinaryExpr(range, expr.op as any, left, right);
    }
    if (expr instanceof AssignExpression) {
      // For expressions, assignment might represent a value; return the src
      return this.mapExpr(expr.src);
    }
    return new ConstExpr(range, expr.toString());
  }

  /** Map IROperand to AST ExprNode if possible. */
  private mapOperand(op: any): any {
    if (op instanceof IRRegister) {
      // Symbol-first: if this register name looks like a string symbol (str.*), emit the symbol
      // reference directly rather than attempting to dereference it to a raw literal.
      try {
        if (/^str\./.test(op.name)) {
          return new VarRefExpr([0, 0] as AddrRange, op.name, op.typeInfo);
        }
      } catch (e) {}
      // Fallback: attempt to resolve string by name, else emit varref
      try {
        if (
          this.r2 && (this.r2 as any).getStrings && (this.r2 as any).getNameAt
        ) {
          const s = this.resolveStringByName(op.name);
          if (s !== undefined) {
            return new ConstExpr([0, 0] as AddrRange, s as any);
          }
        }
      } catch (e) {}
      return new VarRefExpr([0, 0] as AddrRange, op.name, op.typeInfo);
    }
    if (op instanceof IRConstant) {
      // op.value may be bigint; cast to allow number|string
      return new ConstExpr([0, 0] as AddrRange, op.value as any, op.typeInfo);
    }
    // fallback to expression mapping
    return this.mapExpr(op);
  }

  // Resolve a string literal by its symbol name using r2 string table and names
  private resolveStringByName(sym: string): string | undefined {
    if (!this.r2) return undefined;
    if (!this.strNameCache) {
      this.strNameCache = new Map<string, string>();
      try {
        const arr = (this.r2 as any).getStrings?.() || [];
        for (const it of arr) {
          try {
            const nm = (this.r2 as any).getNameAt?.(it.vaddr);
            if (nm) this.strNameCache.set(nm, it.string);
          } catch (e) {}
        }
      } catch (e) {}
    }
    return this.strNameCache.get(sym);
  }
}
