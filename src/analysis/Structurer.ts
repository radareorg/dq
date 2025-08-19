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
} from "../ast/HighLevelAST.js";
import { TypeInfo } from "../ir/IR.js";
import { FunctionType, TypeKind, BinaryOperator } from "../ir/IRTypes.js";

export class Structurer {
  private r2?: Radare2Interface;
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
    // Assignment (including memory store via AssignExpression)
    if (inst.expr instanceof AssignExpression) {
      const dst = this.mapExpr(
        (inst.expr as AssignExpression).dst as IRExpression,
      );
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
      return new ExprStmtNode(range, new CallExpr(range, fnName, args));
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
