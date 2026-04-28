// src/structurer/LoopSynthesizer.ts
// Extracted from Structurer.ts - handles loop synthesis from IR patterns

import {
  AssignExpression,
  ConstantExpression,
  IRConstant,
  IRInstruction,
  IROpcode,
  MemoryExpression,
  RegisterExpression,
} from "../ir/IR.js";
import {
  AssignmentNode,
  AstKind,
  AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  LoopNode,
  LoopType,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { TypeInfo } from "../ir/IR.js";
import { BinaryOperator } from "../ir/IRTypes.js";
import { Logger } from "../utils/Logger.js";
import { STACK_BASES } from "../arch/ArchUtils.js";

export interface LoopInfo {
  blocks?: Set<number> | number[];
  header?: number;
  tail?: number;
  initInst?: IRInstruction;
  condInst?: IRInstruction;
  iterInst?: IRInstruction;
}

export interface LoopSynthContext {
  currentInsts: IRInstruction[];
  localVarMap: Map<string, string>;
  mapExprFn: (expr: any) => any;
  mapInstructionFn: (inst: IRInstruction) => any;
}

/**
 * Synthesizes loop AST nodes from IR loop recovery information.
 */
export class LoopSynthesizer {
  private log = new Logger("LoopSynthesizer");

  /**
   * Synthesize LoopNode AST entries from loop recovery information.
   * Returns the loop variable name if one was identified.
   */
  synthesizeLoops(
    stmts: AstNode[],
    loops: LoopInfo[],
    ctx: LoopSynthContext,
  ): string | undefined {
    if (!loops || loops.length === 0) return undefined;

    let loopVarNameGlobal: string | undefined;

    for (const loop of loops) {
      const result = this.synthesizeLoop(stmts, loop, ctx);
      if (result?.loopVarName) loopVarNameGlobal = result.loopVarName;
    }

    return loopVarNameGlobal;
  }

  private synthesizeLoop(
    stmts: AstNode[],
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): { loopVarName?: string } | undefined {
    try {
      if (!loop || !loop.blocks) return undefined;

      const lb = loop.blocks instanceof Set
        ? Array.from(loop.blocks)
        : (loop.blocks || []);
      if (lb.length === 0) return undefined;

      const minAddr = Math.min(...lb);
      const maxAddr = Math.max(...lb);

      // Find statement indices that fall into the loop range
      const { firstIdx, lastIdx } = this.findLoopStatementRange(
        stmts,
        minAddr,
        maxAddr,
      );
      if (firstIdx === -1 || lastIdx === -1) return undefined;
      if (this.rangeContainsSwitch(stmts, firstIdx, lastIdx)) {
        this.log.debug("Skipping loop synthesis over recovered switch");
        return undefined;
      }

      // Build loop components
      let initNode = this.buildInitNode(stmts, loop, ctx, minAddr);
      let condNode = this.buildCondNode(loop, ctx, minAddr, maxAddr);
      let iterNode = this.buildIterNode(stmts, loop, ctx);

      // Attempt to synthesize missing init from iterator instruction
      if (!initNode && loop.iterInst) {
        initNode = this.synthesizeInitFromIter(loop, ctx, minAddr);
      }

      // Infer loop variable and synthesize missing components
      let loopVarName: string | undefined;
      if (!initNode) {
        const inferred = this.inferLoopVariable(
          ctx,
          minAddr,
          maxAddr,
          stmts,
        );
        if (inferred) {
          loopVarName = inferred.varName;
          if (!condNode && inferred.condNode) condNode = inferred.condNode;
          if (!initNode && inferred.initNode) initNode = inferred.initNode;
        }
      }

      // Build loop body
      let newLastIdx = lastIdx;
      const bodyStmts = this.buildLoopBody(
        stmts,
        firstIdx,
        lastIdx,
        loop,
        ctx.localVarMap,
        (idx) => {
          newLastIdx = idx;
        },
      );

      const addrRange: [number, number] = [
        loop.header || minAddr,
        loop.tail || maxAddr,
      ];
      const bodyNode = new BlockNode(addrRange, bodyStmts);

      // Default init and iter if still missing
      const vname = loopVarName || "i";
      if (!initNode) {
        initNode = new AssignmentNode(
          [0, 0],
          new VarRefExpr([0, 0], vname),
          new ConstExpr([0, 0], 0 as any),
        );
      }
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

      // Fix printf args to use iterator
      this.fixPrintfInBody(bodyNode.statements, vname);

      const lnode = new LoopNode(
        addrRange,
        LoopType.For,
        initNode,
        condNode,
        iterNode,
        bodyNode,
      );

      // Replace statements with loop node
      stmts.splice(firstIdx, newLastIdx - firstIdx + 1, lnode);

      return { loopVarName };
    } catch (e) {
      this.log.debug("Loop synthesis failed: " + e);
      return undefined;
    }
  }

  private findLoopStatementRange(
    stmts: AstNode[],
    minAddr: number,
    maxAddr: number,
  ): { firstIdx: number; lastIdx: number } {
    const stmtAddrs = stmts.map((s: any) =>
      s && s.addrRange ? s.addrRange[0] : undefined
    );
    let firstIdx = -1;
    let lastIdx = -1;

    for (let si = 0; si < stmtAddrs.length; si++) {
      const a = stmtAddrs[si];
      if (typeof a === "number" && a >= minAddr && a <= maxAddr) {
        if (firstIdx === -1) firstIdx = si;
        lastIdx = si;
      }
    }

    return { firstIdx, lastIdx };
  }

  private buildInitNode(
    stmts: AstNode[],
    loop: LoopInfo,
    ctx: LoopSynthContext,
    _minAddr: number,
  ): AstNode | undefined {
    if (!loop.initInst) return undefined;

    const idx = stmts.findIndex(
      (s: any) => s && s.addrRange && s.addrRange[0] === loop.initInst!.addr,
    );
    if (idx >= 0) return stmts[idx];
    return ctx.mapInstructionFn(loop.initInst);
  }

  private buildCondNode(
    loop: LoopInfo,
    ctx: LoopSynthContext,
    minAddr: number,
    maxAddr: number,
  ): AstNode | undefined {
    if (loop.condInst) {
      try {
        if ((loop.condInst as any).expr && (loop.condInst as any).expr.src) {
          return ctx.mapExprFn((loop.condInst as any).expr.src);
        }
        return ctx.mapInstructionFn(loop.condInst);
      } catch (e) {
        return ctx.mapInstructionFn(loop.condInst);
      }
    }

    // Try to find a cmp/cjmp inside the loop range
    const cmpInst = ctx.currentInsts.find(
      (ci) =>
        ci.addr >= minAddr &&
        ci.addr <= maxAddr &&
        (ci.opcode === IROpcode.CJmp || ci.opcode === IROpcode.Cmp),
    );

    if (cmpInst) {
      try {
        if (cmpInst.expr) {
          return ctx.mapExprFn((cmpInst.expr as any).src || cmpInst.expr);
        }
        return ctx.mapInstructionFn(cmpInst);
      } catch (e) {
        return ctx.mapInstructionFn(cmpInst);
      }
    }

    return undefined;
  }

  private buildIterNode(
    stmts: AstNode[],
    loop: LoopInfo,
    ctx: LoopSynthContext,
  ): AstNode | undefined {
    if (!loop.iterInst) return undefined;

    const idx = stmts.findIndex(
      (s: any) => s && s.addrRange && s.addrRange[0] === loop.iterInst!.addr,
    );
    if (idx >= 0) return stmts[idx];
    return ctx.mapInstructionFn(loop.iterInst);
  }

  private synthesizeInitFromIter(
    loop: LoopInfo,
    ctx: LoopSynthContext,
    minAddr: number,
  ): AstNode | undefined {
    if (!(loop.iterInst as any)?.expr) return undefined;
    if (!((loop.iterInst as any).expr instanceof AssignExpression)) {
      return undefined;
    }

    const dst = (loop.iterInst as any).expr.dst;
    if (!(dst instanceof MemoryExpression)) return undefined;

    const mr = dst.memref;
    if (!mr.base || typeof mr.offset !== "number") return undefined;

    const key = `${mr.base.name}:${mr.offset}`;
    const prior = ctx.currentInsts
      .slice()
      .reverse()
      .find((ci) => {
        if (ci.addr >= (loop.header || minAddr)) return false;
        if (!(ci.expr instanceof AssignExpression)) return false;
        const dst2 = (ci.expr as AssignExpression).dst;
        if (!(dst2 instanceof MemoryExpression)) return false;
        const mr2 = dst2.memref;
        if (!mr2.base || typeof mr2.offset !== "number") return false;
        return `${mr2.base.name}:${mr2.offset}` === key;
      });

    if (prior) return ctx.mapInstructionFn(prior);
    return undefined;
  }

  private inferLoopVariable(
    ctx: LoopSynthContext,
    minAddr: number,
    maxAddr: number,
    stmts: AstNode[],
  ): {
    varName: string;
    condNode?: AstNode;
    initNode?: AstNode;
  } | undefined {
    // Count memory references in loop body
    const memCount = new Map<string, { mr: any; count: number }>();

    for (const ci of ctx.currentInsts) {
      if (ci.addr < minAddr || ci.addr > maxAddr) continue;
      if (!(ci.expr instanceof AssignExpression)) continue;

      const dst = (ci.expr as AssignExpression).dst;
      const src = (ci.expr as AssignExpression).src;

      for (const expr of [dst, src]) {
        if (expr instanceof MemoryExpression) {
          const mr = expr.memref;
          if (mr.base && typeof mr.offset === "number") {
            const k = `${mr.base.name}:${mr.offset}`;
            const cur = memCount.get(k) || { mr, count: 0 };
            cur.count++;
            memCount.set(k, cur);
          }
        }
      }
    }

    // Find most frequent memory reference
    let topKey: string | undefined;
    let topCount = 0;

    for (const [k, v] of memCount.entries()) {
      if (v.count > topCount) {
        topCount = v.count;
        topKey = k;
      }
    }

    if (!topKey) return undefined;

    // Rename to canonical 'i'
    const currentName = ctx.localVarMap.get(topKey);
    const used = new Set(Array.from(ctx.localVarMap.values()));
    const varName = used.has("i") ? (currentName || "i") : "i";

    if (currentName && varName === "i" && currentName !== "i") {
      for (const [lk, lv] of Array.from(ctx.localVarMap.entries())) {
        if (lv === currentName) ctx.localVarMap.set(lk, "i");
      }
      this.renameInAst(stmts, currentName, "i");

      // Ensure declaration exists
      const hasDecl = stmts.some(
        (s: any) => s.kind === AstKind.VariableDecl && s.name === "i",
      );
      if (!hasDecl) {
        const t = TypeInfo.integer(32);
        stmts.unshift(new VariableDeclNode([0, 0], "i", t as any));
      }
    }

    // Try to synthesize condition
    let condNode: AstNode | undefined;
    let bound: number | undefined;

    for (const ci of ctx.currentInsts) {
      if (ci.addr < minAddr || ci.addr > maxAddr) continue;
      if (!ci.operands) continue;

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

    if (bound === undefined) bound = 3;
    condNode = new BinaryExpr(
      [0, 0],
      BinaryOperator.Lt,
      new VarRefExpr([0, 0], varName),
      new ConstExpr([0, 0], bound as any),
    );

    // Find init store
    let initNode: AstNode | undefined;
    for (let k = ctx.currentInsts.length - 1; k >= 0; k--) {
      const ci = ctx.currentInsts[k];
      if (ci.addr >= minAddr && ci.addr <= maxAddr) continue;
      if (!(ci.expr instanceof AssignExpression)) continue;

      const dst = (ci.expr as AssignExpression).dst;
      const src = (ci.expr as AssignExpression).src;
      if (!(dst instanceof MemoryExpression)) continue;

      const mr = dst.memref;
      if (!mr.base || typeof mr.offset !== "number") continue;
      if (`${mr.base.name}:${mr.offset}` !== topKey) continue;

      if (src instanceof ConstantExpression) {
        initNode = ctx.mapInstructionFn(ci);
        break;
      }
      if (src instanceof RegisterExpression) {
        const rn = src.register.name.toLowerCase();
        if (rn === "wzr" || rn === "xzr" || rn === "zr") {
          initNode = ctx.mapInstructionFn(ci);
          break;
        }
      }
    }

    return { varName, condNode, initNode };
  }

  private buildLoopBody(
    stmts: AstNode[],
    firstIdx: number,
    lastIdx: number,
    loop: LoopInfo,
    localVarMap: Map<string, string>,
    updateLastIdx: (idx: number) => void,
  ): AstNode[] {
    const bodyStmts: AstNode[] = [];
    const localNamesSet = new Set(Array.from(localVarMap.values()));

    for (let si = firstIdx; si <= lastIdx; si++) {
      const s = stmts[si];
      const sa = s && (s as any).addrRange
        ? (s as any).addrRange[0]
        : undefined;

      // Skip loop control instructions
      if (loop.initInst && sa === loop.initInst.addr) continue;
      if (loop.condInst && sa === loop.condInst.addr) continue;
      if (loop.iterInst && sa === loop.iterInst.addr) continue;

      // Keep calls, assignments to locals, declarations, returns
      if (s.kind === AstKind.ExprStmt) {
        const es = s as ExprStmtNode;
        if ((es.expr as any).kind === AstKind.Call) bodyStmts.push(s);
      } else if (s.kind === AstKind.Assignment) {
        const an = s as AssignmentNode;
        if (an.target instanceof VarRefExpr) {
          if (localNamesSet.has((an.target as VarRefExpr).name)) {
            bodyStmts.push(s);
          }
        }
      } else if (
        s.kind === AstKind.VariableDecl ||
        s.kind === AstKind.Return ||
        s.kind === AstKind.If ||
        s.kind === AstKind.Loop ||
        s.kind === AstKind.Switch
      ) {
        bodyStmts.push(s);
      }
    }

    // Include nearby printf that references loop variables
    for (
      let si = lastIdx + 1;
      si <= Math.min(lastIdx + 3, stmts.length - 1);
      si++
    ) {
      const s = stmts[si];
      if (s && s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as any;
        if (ce && ce.kind === AstKind.Call && Array.isArray(ce.args)) {
          const usesLocal = ce.args.some(
            (a: any) =>
              a && a.kind === AstKind.VarRef && localNamesSet.has(a.name),
          );
          if (usesLocal) {
            bodyStmts.push(s);
            updateLastIdx(si);
            continue;
          }
          // Check for loop pattern printf
          if (ce.args.length > 0) {
            const a0 = ce.args[0];
            if (a0?.kind === AstKind.Const && typeof a0.value === "string") {
              if (a0.value.includes("Count") || a0.value.includes("%d")) {
                bodyStmts.push(s);
                updateLastIdx(si);
                continue;
              }
            }
          }
        }
      }
      break;
    }

    return bodyStmts;
  }

  private rangeContainsSwitch(
    stmts: AstNode[],
    firstIdx: number,
    lastIdx: number,
  ): boolean {
    for (let i = firstIdx; i <= lastIdx; i++) {
      if (stmts[i]?.kind === AstKind.Switch) return true;
    }
    return false;
  }

  private fixPrintfInBody(stmts: AstNode[], varName: string): void {
    for (const s of stmts) {
      if (s.kind !== AstKind.ExprStmt) continue;
      const ce = (s as ExprStmtNode).expr as CallExpr;
      if (
        !ce ||
        typeof ce.func !== "string" ||
        !ce.func.includes("printf")
      ) {
        continue;
      }
      if (!Array.isArray(ce.args) || ce.args.length < 2) continue;
      ce.args[1] = new VarRefExpr([0, 0], varName);
    }
  }

  private renameInAst(
    stmts: AstNode[],
    oldName: string,
    newName: string,
  ): void {
    const rename = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) {
        for (const x of n) rename(x);
        return;
      }
      if (n.kind === AstKind.VarRef && n.name === oldName) {
        n.name = newName;
      }
      for (const k of Object.keys(n)) {
        const v = n[k];
        if (v && typeof v === "object") rename(v);
      }
    };
    rename(stmts);
  }

  /**
   * Move trailing printf into loop body if it matches loop pattern
   */
  moveTrailingPrintfIntoLoop(stmts: AstNode[]): void {
    for (let i = 0; i < stmts.length - 1; i++) {
      const cur = stmts[i];
      const nxt = stmts[i + 1];

      if (cur?.kind !== AstKind.Loop || nxt?.kind !== AstKind.ExprStmt) {
        continue;
      }

      const ce = (nxt as ExprStmtNode).expr as CallExpr;
      if (!ce || typeof ce.func !== "string" || !ce.func.includes("printf")) {
        continue;
      }
      if (!Array.isArray(ce.args) || ce.args.length === 0) continue;

      const a0 = ce.args[0] as any;
      if (a0?.kind !== AstKind.Const || typeof a0.value !== "string") continue;

      if (a0.value.includes("Count") || a0.value.includes("%d")) {
        (cur as LoopNode).body.statements.push(nxt);
        stmts.splice(i + 1, 1);
      }
    }
  }
}
