import {
  AssignExpression,
  ConstantExpression,
  IRBasicBlock,
  IRConstant,
  IRFunction,
  IRInstruction,
  IROpcode,
  RegisterExpression,
} from "../ir/IR.js";
import {
  AddrRange,
  AstKind,
  AstNode,
  BlockNode,
  BreakNode,
  SwitchCase,
  SwitchNode,
  VarRefExpr,
} from "../ast/HighLevelAST.js";
import { Logger } from "../utils/Logger.js";

export interface SwitchSynthContext {
  mapOperandFn: (op: any) => any;
}

export class SwitchSynthesizer {
  private log = new Logger("SwitchSynthesizer");

  synthesizeSwitches(
    stmts: AstNode[],
    irf: IRFunction,
    ctx: SwitchSynthContext,
  ): boolean {
    const blocks = Array.from(irf.basicBlocks.values()).sort((a, b) =>
      a.addr - b.addr
    );

    for (const bb of blocks) {
      if (!bb.switchOp || bb.switchOp.cases.length < 2) continue;
      if (bb.switchOp.confidence !== "high") {
        this.log.debug(
          `switch skipped @0x${bb.addr.toString(16)}: confidence=${
            bb.switchOp.confidence || "unknown"
          }`,
        );
        continue;
      }
      this.log.debug(
        `switch candidate @0x${
          bb.addr.toString(16)
        } cases=${bb.switchOp.cases.length} provenance=${
          (bb.switchOp.provenance || []).join(",") || "unknown"
        }`,
      );
      const sw = bb.switchOp;
      const caseTargets = new Set(sw.cases.map((c) => c.jump));
      const caseBlocks = Array.from(caseTargets)
        .map((addr) => blocks.find((b) => b.addr === addr))
        .filter((b): b is IRBasicBlock => !!b);
      if (caseBlocks.length !== caseTargets.size) {
        this.log.debug("switch skipped: not all case targets map to blocks");
        continue;
      }

      const join = this.findCommonJoin(caseBlocks, blocks);
      if (!join) {
        this.log.debug("switch skipped: no common join");
        continue;
      }

      const defaultAddr = this.resolveDefaultAddr(
        bb,
        blocks,
        caseTargets,
        sw.defaultAddr,
      );
      const regionTargets = new Set([bb.addr, ...caseTargets]);
      if (defaultAddr !== undefined) {
        regionTargets.add(defaultAddr);
      }
      const stmtRegion = this.findStatementRegion(stmts, blocks, regionTargets);
      if (!stmtRegion) {
        this.log.debug("switch skipped: no statement region");
        continue;
      }

      const cases = sw.cases
        .slice()
        .sort((a, b) => a.value - b.value)
        .map((c) => {
          const body = this.statementsForCase(stmts, blocks, c.jump, join.addr);
          this.addBreakIfNeeded(body, join.addr);
          return new SwitchCase(
            this.rangeForStatements(body, c.jump),
            c.value,
            new BlockNode(this.rangeForStatements(body, c.jump), body),
          );
        });

      if (defaultAddr !== undefined) {
        const body = this.statementsForCase(
          stmts,
          blocks,
          defaultAddr,
          join.addr,
        );
        if (body.length > 0) {
          this.addBreakIfNeeded(body, join.addr);
          cases.push(
            new SwitchCase(
              this.rangeForStatements(body, defaultAddr),
              "default",
              new BlockNode(
                this.rangeForStatements(body, defaultAddr),
                body,
              ),
            ),
          );
        }
      }

      const switchNode = new SwitchNode(
        [bb.addr, join.addr],
        this.recoverSwitchExpr(bb, ctx),
        cases,
      );
      stmts.splice(
        stmtRegion.startIdx,
        stmtRegion.endIdx - stmtRegion.startIdx + 1,
        switchNode,
      );
      this.log.debug(
        `switch synthesized @0x${bb.addr.toString(16)} cases=${cases.length}`,
      );
      return true;
    }

    return false;
  }

  private findCommonJoin(
    caseBlocks: IRBasicBlock[],
    blocks: IRBasicBlock[],
  ): IRBasicBlock | undefined {
    const counts = new Map<IRBasicBlock, number>();
    const byAddr = new Map(blocks.map((b) => [b.addr, b]));

    for (const bb of caseBlocks) {
      for (const succ of bb.successors) {
        counts.set(succ, (counts.get(succ) || 0) + 1);
      }
      const jumpTarget = this.terminalJumpTarget(bb);
      const jumpBlock = jumpTarget !== undefined
        ? byAddr.get(jumpTarget)
        : undefined;
      if (jumpBlock) {
        counts.set(jumpBlock, (counts.get(jumpBlock) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .filter(([, count]) => count >= 2)
      .sort((a, b) => b[1] - a[1] || a[0].addr - b[0].addr)[0]?.[0];
  }

  private terminalJumpTarget(bb: IRBasicBlock): number | undefined {
    const lastJump = [...bb.instructions].reverse().find((inst) =>
      inst.opcode === IROpcode.Jmp
    );
    if (!lastJump) return undefined;

    const operand = lastJump.operands?.[0];
    if (operand instanceof IRConstant) return Number(operand.value);

    const expr = lastJump.expr;
    if (expr instanceof AssignExpression) {
      const dst = expr.dst;
      const src = expr.src;
      if (
        dst instanceof RegisterExpression &&
        ["pc", "rip", "eip"].includes(dst.register.name) &&
        src instanceof ConstantExpression
      ) {
        return Number(src.constant.value);
      }
    }

    return undefined;
  }

  private resolveDefaultAddr(
    switchBlock: IRBasicBlock,
    blocks: IRBasicBlock[],
    caseTargets: Set<number>,
    r2DefaultAddr?: number,
  ): number | undefined {
    if (
      r2DefaultAddr !== undefined && Number.isFinite(r2DefaultAddr) &&
      blocks.some((b) => b.addr === r2DefaultAddr)
    ) {
      return r2DefaultAddr;
    }

    for (const pred of switchBlock.predecessors) {
      const targets = Array.from(pred.successors)
        .map((s) => s.addr)
        .filter((addr) => addr !== switchBlock.addr && !caseTargets.has(addr));
      if (targets.length === 1 && blocks.some((b) => b.addr === targets[0])) {
        return targets[0];
      }
    }
    return undefined;
  }

  private findStatementRegion(
    stmts: AstNode[],
    blocks: IRBasicBlock[],
    regionTargets: Set<number>,
  ): { startIdx: number; endIdx: number } | undefined {
    const idx: number[] = [];
    for (let i = 0; i < stmts.length; i++) {
      const blockAddr = this.findContainingBlockAddr(blocks, stmts[i]);
      if (blockAddr !== undefined && regionTargets.has(blockAddr)) {
        idx.push(i);
      }
    }
    if (!idx.length) return undefined;
    return { startIdx: Math.min(...idx), endIdx: Math.max(...idx) };
  }

  private statementsForCase(
    stmts: AstNode[],
    blocks: IRBasicBlock[],
    caseAddr: number,
    joinAddr: number,
  ): AstNode[] {
    const out: AstNode[] = [];
    for (const stmt of stmts) {
      const block = this.findContainingBlock(blocks, stmt);
      if (!block || block.addr !== caseAddr) continue;
      if (joinAddr > caseAddr && stmt.addrRange[0] >= joinAddr) continue;
      out.push(stmt);
    }
    return out;
  }

  private addBreakIfNeeded(stmts: AstNode[], joinAddr: number): void {
    const last = stmts[stmts.length - 1];
    if (
      last && (last.kind === AstKind.Break ||
        last.kind === AstKind.Continue ||
        last.kind === AstKind.Return)
    ) {
      return;
    }
    stmts.push(new BreakNode([joinAddr, joinAddr]));
  }

  private findContainingBlockAddr(
    blocks: IRBasicBlock[],
    stmt: AstNode,
  ): number | undefined {
    return this.findContainingBlock(blocks, stmt)?.addr;
  }

  private findContainingBlock(
    blocks: IRBasicBlock[],
    stmt: AstNode,
  ): IRBasicBlock | undefined {
    const addr = stmt.addrRange[0];
    if (addr === 0) return undefined;
    return blocks
      .filter((b) => addr >= b.addr && addr <= b.endAddr)
      .sort((a, b) => b.addr - a.addr)[0];
  }

  private recoverSwitchExpr(
    bb: IRBasicBlock,
    ctx: SwitchSynthContext,
  ): AstNode {
    const indexReg = this.findSwitchIndexRegister(bb);
    if (indexReg) {
      const prior = this.findPriorRegisterAssignment(bb, indexReg);
      if (prior?.operands?.[1]) {
        const mapped = ctx.mapOperandFn(prior.operands[1]);
        if (mapped && !this.isMalformedSwitchExpr(mapped)) {
          return this.normalizeArgcVar(mapped);
        }
      }
      return new VarRefExpr([bb.addr, bb.endAddr], this.normalizeReg(indexReg));
    }

    const tableIndexReg = this.findTableIndexRegister(bb);
    if (tableIndexReg) {
      const prior = this.findPriorRegisterAssignment(bb, tableIndexReg);
      if (prior?.operands?.[1]) {
        const mapped = ctx.mapOperandFn(prior.operands[1]);
        if (mapped && !this.isMalformedSwitchExpr(mapped)) {
          return this.normalizeArgcVar(mapped);
        }
      }
      return new VarRefExpr(
        [bb.addr, bb.endAddr],
        this.normalizeReg(tableIndexReg),
      );
    }

    for (const inst of bb.instructions) {
      if (inst.opcode !== IROpcode.Assign || !inst.operands?.length) continue;
      const src = inst.operands[1];
      if (!src) continue;
      const mapped = ctx.mapOperandFn(src);
      if (mapped && !this.isMalformedSwitchExpr(mapped)) {
        return this.normalizeArgcVar(mapped);
      }
    }
    return new VarRefExpr([bb.addr, bb.endAddr], "argc");
  }

  private findSwitchIndexRegister(bb: IRBasicBlock): string | undefined {
    const cmp = bb.instructions.find((inst) => inst.opcode === IROpcode.Cmp);
    const reg = cmp?.operands?.find((op: any) => typeof op?.name === "string");
    return (reg as any)?.name;
  }

  private findTableIndexRegister(bb: IRBasicBlock): string | undefined {
    for (const inst of bb.instructions) {
      if (!inst.mnemonic?.startsWith("ldr")) continue;
      const names = inst.operands
        .map((op: any) => typeof op?.name === "string" ? op.name : "")
        .filter(Boolean);
      const openIdx = names.findIndex((name) => name.includes("["));
      if (openIdx < 0) continue;

      for (let i = openIdx + 1; i < names.length; i++) {
        const name = this.cleanRegisterToken(names[i]);
        if (this.isGeneralRegister(name)) return name;
      }
    }
    return undefined;
  }

  private cleanRegisterToken(name: string): string {
    return name.replace(/[\[\],]/g, "");
  }

  private isGeneralRegister(name: string): boolean {
    return /^(?:[wx]\d+|[er]?[abcd]x|[er]?[sd]i|[er]?[sb]p|r\d+d?)$/.test(
      name,
    );
  }

  private findPriorRegisterAssignment(
    bb: IRBasicBlock,
    regName: string,
  ): IRInstruction | undefined {
    const names = new Set([regName, this.aliasWidth(regName)]);
    const candidates = Array.from(bb.predecessors)
      .flatMap((pred) => pred.instructions)
      .filter((inst) => inst.addr < bb.addr)
      .sort((a, b) => b.addr - a.addr);

    return candidates.find((inst: any) =>
      inst.opcode === IROpcode.Assign &&
      typeof inst.operands?.[0]?.name === "string" &&
      names.has(inst.operands[0].name)
    );
  }

  private aliasWidth(regName: string): string {
    if (/^w\d+$/.test(regName)) return "x" + regName.slice(1);
    if (/^x\d+$/.test(regName)) return "w" + regName.slice(1);
    return regName;
  }

  private normalizeArgcVar(expr: any): any {
    if (expr?.kind === AstKind.VarRef) {
      const name = (expr as VarRefExpr).name;
      if (["w0", "x0", "r0", "eax"].includes(name)) {
        return new VarRefExpr(expr.addrRange || [0, 0], "argc");
      }
    }
    return expr;
  }

  private isMalformedSwitchExpr(expr: any): boolean {
    if (expr?.kind === AstKind.VarRef) {
      return (expr as VarRefExpr).name.includes("[") ||
        (expr as VarRefExpr).name.includes("]");
    }
    return false;
  }

  private normalizeReg(regName: string): string {
    if (["w0", "x0", "r0", "eax"].includes(regName)) return "argc";
    return regName;
  }

  private rangeForStatements(stmts: AstNode[], fallback: number): AddrRange {
    if (!stmts.length) return [fallback, fallback];
    let start = Number.MAX_SAFE_INTEGER;
    let end = 0;
    for (const stmt of stmts) {
      start = Math.min(start, stmt.addrRange[0]);
      end = Math.max(end, stmt.addrRange[1]);
    }
    return [start, end];
  }
}
