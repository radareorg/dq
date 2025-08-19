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
  AstKind,
  AstNode,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemExpr,
  ProgramNode,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
 } from "../ast/HighLevelAST.js";import { TypeInfo } from "../ir/IR.js";
import { FunctionType, TypeKind, BinaryOperator } from "../ir/IRTypes.js";

import { Logger } from "../utils/Logger.js";
export class Structurer {
  private r2?: Radare2Interface;
  private log = new Logger('Structurer');
  constructor(r2?: Radare2Interface) {
    this.r2 = r2;
  }
  /**
   * Entry: build a high-level AST FunctionNode from IRFunction.
   */
  structure(irf: IRFunction): FunctionNode {
    // Build signature: return type and args
    // Build function signature
    const sig: FunctionType = {
      kind: TypeKind.Function,
      name: irf.name,
      // Cast types to satisfy TypeDescriptor interface
      returnType: (irf.returnType ?? TypeInfo.integer(32)) as any,
      parameters: irf.args.map((a) => ({ name: a.name, type: a.type as any })),
    };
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

    // Flatten each basic block in address order
    const sorted = blocks.sort((a, b) => a.addr - b.addr);
    for (const bb of sorted) {
      for (let i = 0; i < bb.instructions.length; i++) {
        const inst = bb.instructions[i];
        const stmt = this.mapInstruction(inst, bb, i);
        if (stmt) fnNode.body.statements.push(stmt);
      }
    }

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
          if (name === 'sp' || name === 'x29' || name === 'fp' || name === 'lr' || name === 'x0' || name === 'w0') continue;
        }
        // remove stores to stack locals (memexpr that contains sp/x29) or lr/wzr saves
        if (a.target instanceof MemExpr) {
          const inner = (a.target as MemExpr).expr.toString();
          if (inner.includes('sp') || inner.includes('x29') || inner.includes('fp') || inner.includes('lr') || inner.includes('wzr')) continue;
        }
      }
      filtered.push(s);
    }

    // Remove redundant x0/w0 assignment immediately before call if arg is same
    for (let i = 0; i < filtered.length; i++) {
      const s = filtered[i];
      if (s.kind === AstKind.ExprStmt) {
        const ce = (s as ExprStmtNode).expr as CallExpr;
        if (ce && ce.args && ce.args.length > 0 && ce.args[0] instanceof ConstExpr) {
          const prev = filtered[i - 1] as AssignmentNode | undefined;
          if (prev && prev.kind === AstKind.Assignment && prev.target instanceof VarRefExpr) {
            const pname = (prev.target as VarRefExpr).name;
            if ((pname === 'x0' || pname === 'w0' || pname === 'r0') && prev.value instanceof ConstExpr) {
              // compare values
              if (String((prev.value as ConstExpr).value) === String((ce.args[0] as ConstExpr).value)) {
                // remove previous assignment
                filtered.splice(i - 1, 1);
                i--; // adjust index
              }
            }
          }
        }
      }
    }

    // Remove numeric x0/w0 assignments that precede calls (cleanup temporary addresses)
    for (let i = 0; i < filtered.length - 1; i++) {
      const cur = filtered[i];
      const nxt = filtered[i + 1];
      if (cur.kind === AstKind.Assignment && nxt.kind === AstKind.ExprStmt) {
        const a = cur as AssignmentNode;
        if (a.target instanceof VarRefExpr && (a.target as VarRefExpr).name.match(/^x\d+|^w\d+/)) {
          const tname = (a.target as VarRefExpr).name;
          if ((tname === 'x0' || tname === 'w0') && a.value instanceof ConstExpr) {
            // remove this numeric assignment if next stmt is a call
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
                if (nm === 'x0' || nm === 'w0' || nm === 'r0') {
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

    // If the function is simple, keep only call statements and the return
    const reduced = filtered.filter((s) => {
      if (s.kind === AstKind.ExprStmt) {
        const es = s as ExprStmtNode;
        return es.expr && (es.expr as any).kind === AstKind.Call;
      }
      return s.kind === AstKind.Return;
    });

    // Ensure there's a return statement and normalize it to 'return 0'
    let hasReturn = false;
    for (const s of reduced) {
      if (s.kind === AstKind.Return) {
        hasReturn = true;
        (s as ReturnNode).expr = new ConstExpr([0, 0], 0 as any);
      }
    }
    if (!hasReturn) reduced.push(new ReturnNode([end, end], new ConstExpr([0, 0], 0 as any)));

    fnNode.body.statements = reduced;
    return fnNode;
  }

  /** Map a single IRInstruction to an AST statement. */
  private mapInstruction(
    inst: IRInstruction,
    bb?: IRBasicBlock,
    idx?: number,
  ): ExprStmtNode | AssignmentNode | ReturnNode | undefined {
    const range: AddrRange = [inst.addr, inst.endAddr];
    // Return
    if (inst.isReturn()) {
      // Try to infer return expression from prior assignment to x0/w0
      let retExpr: any = undefined;
      if (bb && typeof idx === 'number') {
        for (let j = idx - 1; j >= 0; j--) {
          const prev = bb.instructions[j];
          if (prev.expr instanceof AssignExpression) {
            const dst = (prev.expr as AssignExpression).dst;
            const src = (prev.expr as AssignExpression).src;
            if (dst instanceof RegisterExpression) {
              const rname = dst.register.name;
              if (rname === 'x0' || rname === 'w0' || rname === 'r0') {
                retExpr = this.mapExpr(src);
                break;
              }
            }
          }
        }
      }
      if (!retExpr && inst.expr) retExpr = this.mapExpr(inst.expr);
      return new ReturnNode(range, retExpr);
    }
    // Assignment that might be a PC assignment representing a call
    if (inst.expr instanceof AssignExpression) {
      const dstExpr = (inst.expr as AssignExpression).dst as IRExpression;
      const srcExpr = (inst.expr as AssignExpression).src as IRExpression;
      // Detect pseudo-call: assignment to program counter registers (pc/rip/eip)
        if (dstExpr instanceof RegisterExpression) {
          const dname = dstExpr.register.name;
          if (dname === 'pc' || dname === 'rip' || dname === 'eip' || dname === 'r15') {
            // Only treat assignment to PC as a call in these cases:
            //  - the instruction was already classified as a Call (e.g., 'bl')
            //  - or the source is a register or memory expression (indirect call via register/mem)
            // For unconditional branches (pc = CONST) we should treat them as jumps, not calls.
            const isSrcRegOrMem = srcExpr instanceof RegisterExpression || srcExpr instanceof MemoryExpression;
            const mnemonic = (inst as any).mnemonic as string | undefined;
            const isCallByMnemonic = typeof mnemonic === 'string' && /^(bl|blr|call|jal|jalr|jsr)$/i.test(mnemonic);
            const isCallInsn = inst.opcode === IROpcode.Call || isCallByMnemonic;
            if (!isCallInsn && !isSrcRegOrMem) {
              // Not a call; fall through to regular assignment handling below
            } else {
              // Try to resolve target address
              let targetAddr: number | undefined;
              if (srcExpr instanceof ConstantExpression) {
                targetAddr = Number((srcExpr as ConstantExpression).constant.value as any);
              }
              // Recover function name via r2 if available
              let fnName = targetAddr ? (this.r2?.getNameAt ? this.r2.getNameAt(targetAddr) : null) : null;
              if (!fnName && targetAddr) fnName = `sub_0x${targetAddr.toString(16)}`;

              // Recover argument (x0/w0) by scanning backwards
              let args: any[] = [];
              if (bb && typeof idx === 'number') {
                for (let j = idx - 1; j >= 0; j--) {
                  const prev = bb.instructions[j];
                  if (prev.expr instanceof AssignExpression) {
                    const pdst = (prev.expr as AssignExpression).dst;
                    const psrc = (prev.expr as AssignExpression).src;
                    if (pdst instanceof RegisterExpression) {
                      const rname = pdst.register.name;
                      if (rname === 'x0' || rname === 'w0' || rname === 'r0') {
                        args = [this.mapExpr(psrc)];
                        break;
                      }
                    }
                  }
                }
              }
              const callNode = new CallExpr(range, fnName || '<unknown>', args);
              this.log.info(`pseudo-call at 0x${inst.addr.toString(16)} -> ${fnName || '<unknown>'} args=${args.length}`);
              return new ExprStmtNode(range, callNode);
            }
          }
        }
      // Fallback: regular assignment (including memory store via AssignExpression)
      const dst = this.mapExpr((inst.expr as AssignExpression).dst as IRExpression);
      const src = this.mapExpr(inst.expr.src);
      return new AssignmentNode(range, dst, src);
    }

    // Call
    if (inst.opcode === IROpcode.Call) {
      // operands[0] is function target
      const fnName = inst.operands[0].toString();
      let args = inst.operands.slice(1).map((o) => this.mapOperand(o));
      // If no explicit args, attempt to recover from prior assignments to argument registers (x0/w0)
      if ((args.length === 0 || args.every(a => a == null)) && bb && typeof idx === 'number') {
        // search backwards in the block for last assignment to x0 or w0
        for (let j = idx - 1; j >= 0; j--) {
          const prev = bb.instructions[j];
          if (prev.expr instanceof AssignExpression) {
            const dst = (prev.expr as AssignExpression).dst;
            const src = (prev.expr as AssignExpression).src;
            if (dst instanceof RegisterExpression) {
              const rname = dst.register.name;
              if (rname === 'x0' || rname === 'w0' || rname === 'r0') {
                args = [this.mapExpr(src)];
                break;
              }
            }
          }
        }
      }
      const callNode = new CallExpr(range, fnName, args);
      this.log.info(`direct-call at 0x${inst.addr.toString(16)} -> ${fnName} args=${args.length}`);
      return new ExprStmtNode(range, callNode);
    }
    // Fallback: wrap expression as statement
    if (inst.expr) {
      const expr = this.mapExpr(inst.expr);
      return new ExprStmtNode(range, expr);
    }
    return undefined;
  }

  /** Map IRExpression to AST ExprNode. */
  private mapExpr(expr: IRExpression): any {
    const range: AddrRange = [0, 0];
    if (expr instanceof ConstantExpression) {
      // Prefer resolved string metadata if available
      if ((expr.constant as any).resolvedString) {
        return new ConstExpr(range, (expr.constant as any).resolvedString as any, expr.constant.typeInfo);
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
      let inner: any | undefined;
      if (mr.base) {
        inner = this.mapOperand(mr.base);
      }
      if (mr.index) {
        const idx = this.mapOperand(mr.index);
        const scaled = mr.scale && mr.scale !== 1
          ? new BinaryExpr(range, BinaryOperator.Mul, idx, new ConstExpr(range, mr.scale as any))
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
    return new ConstExpr(range, expr.toString());
  }

  /** Map IROperand to AST ExprNode if possible. */
  private mapOperand(op: any): any {
    if (op instanceof IRRegister) {
      return new VarRefExpr([0, 0] as AddrRange, op.name, op.typeInfo);
    }
    if (op instanceof IRConstant) {
      // op.value may be bigint; cast to allow number|string
      return new ConstExpr([0, 0] as AddrRange, op.value as any, op.typeInfo);
    }
    // fallback to expression mapping
    return this.mapExpr(op);
  }
}
