import {
  AbiProjectionExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  LoopNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  replaceVariableReads,
  rewriteExpressions,
  someAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";
import {
  AssignExpression,
  instructionExprs,
  instructionHasStateBarrier,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRRegister,
  RegisterExpression,
  TypeInfo,
} from "../ir/IR.ts";
import { isSwiftIndirectParameter, swiftParameterParts } from "./SwiftABI.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";

const paired = /^(?:Int|UInt|Int64|UInt64|Double)\?$/;

// Recover the optional result before liveness discards the tag. A local
// constant tag must be proved on every exit. The payload is the live x0,
// which may have been produced on a predecessor (e.g. a search hit).
export function recoverSwiftOptionalResult(
  fn: IRFunction,
  info: SwiftSymbolInfo,
): boolean {
  if (!paired.test(info.result ?? "") || info.result === "Double?") {
    return false;
  }
  const results = new Map<IRInstruction, ExprNode>();
  for (const block of fn.basicBlocks.values()) {
    let tag: number | undefined;
    for (const inst of block.instructions) {
      if (inst.isReturn()) {
        if (tag === undefined || inst.sourceReturn) return false;
        results.set(
          inst,
          new VarRefExpr([inst.addr, inst.endAddr], tag === 1 ? "nil" : "x0"),
        );
        continue;
      }
      if (
        inst.isCall() || instructionHasStateBarrier(inst) ||
        inst.unlifted?.length
      ) {
        tag = undefined;
        continue;
      }
      if (
        instructionExprs(inst).some((e) =>
          e instanceof AssignExpression &&
          e.dst instanceof RegisterExpression &&
          /^[wx]1$/.test(e.dst.register.name)
        )
      ) tag = undefined;
      const [dst, value] = inst.operands;
      if (dst instanceof IRRegister && /^[wx]1$/.test(dst.name)) {
        const n = inst.mnemonic === "mov" && value instanceof IRConstant
          ? Number(value.value)
          : undefined;
        tag = n === 0 || n === 1 ? n : undefined;
      }
    }
  }
  for (const [inst, result] of results) inst.sourceReturn = result;
  return !!results.size;
}

function projection(e: ExprNode): e is AbiProjectionExpr {
  return e instanceof AbiProjectionExpr && e.representation === "optional";
}

export function recoverSwiftParameters(
  fn: FunctionNode,
  info: SwiftSymbolInfo,
): void {
  if (info.kind === "closure") return;
  const params = fn.signature.parameters;
  const parts = swiftParameterParts(info.params, info.abiParams);
  const at = (index: number) =>
    params.find((p) => p.storage === "x" + index || p.storage === "w" + index);
  for (const [index, part] of parts.gpr.entries()) {
    if (part.part !== 0) continue;
    const type = info.params[part.param];
    const payload = at(index);
    if (!payload) continue;
    if (
      part.parts === 1 &&
      (isSwiftIndirectParameter(type) || /^\[.+\]$/.test(type))
    ) {
      payload.type = new TypeInfo(type, 64) as any;
      payload.weakType = false;
      continue;
    }
    const tag = at(index + 1);
    if (
      !paired.test(type) || part.parts !== 2 || !tag ||
      parts.gpr[index + 1]?.param !== part.param ||
      someAst(
        fn.body,
        (n) =>
          n instanceof AssignmentNode && n.target instanceof VarRefExpr &&
          [tag.name, payload.name].includes(n.target.name),
      )
    ) continue;
    payload.type = new TypeInfo(type, 72) as any;
    payload.weakType = false;
    fn.signature.parameters = fn.signature.parameters.filter((p) => p !== tag);
    for (const [word, name] of [payload.name, tag.name].entries()) {
      replaceVariableReads(
        fn.body,
        name,
        (read) =>
          new AbiProjectionExpr(
            read.addrRange,
            new VarRefExpr(read.addrRange, payload.name, payload.type),
            word,
            type,
            undefined,
            "optional",
          ),
      );
    }
  }
  rewriteExpressions(fn.body, (n) => {
    if (
      n instanceof CastExpr && projection(n.expr) && n.expr.word === 1 &&
      /^u?int\d+_t$/.test(n.toType.name)
    ) return n.expr;
    if (
      !(n instanceof BinaryExpr) || !projection(n.left) || n.left.word !== 1 ||
      !(n.right instanceof ConstExpr)
    ) return n;
    const value = Number(n.right.value);
    if (n.op === BinaryOperator.And && [255, 1].includes(value)) return n.left;
    if (
      (n.op === BinaryOperator.Eq || n.op === BinaryOperator.Ne) &&
      (value === 0 || value === 1)
    ) {
      return new BinaryExpr(
        n.addrRange,
        (value === 1) === (n.op === BinaryOperator.Eq)
          ? BinaryOperator.Eq
          : BinaryOperator.Ne,
        n.left.value,
        new VarRefExpr(n.addrRange, "nil"),
      );
    }
    return n;
  });
}

// A branch operand and the preceding assignment may refer to a single
// machine call. Reuse its saved result, even if structuring cloned the AST.
export function reuseSwiftBranchCalls(body: BlockNode): void {
  for (const [i, stmt] of body.statements.entries()) {
    if (stmt instanceof LoopNode) reuseSwiftBranchCalls(stmt.body);
    if (!(stmt instanceof IfNode)) continue;
    reuseSwiftBranchCalls(stmt.thenBlock);
    if (stmt.elseBlock) reuseSwiftBranchCalls(stmt.elseBlock);
    const prev = body.statements[i - 1];
    const name = prev instanceof VariableDeclNode
      ? prev.name
      : prev instanceof AssignmentNode && prev.target instanceof VarRefExpr
      ? prev.target.name
      : undefined;
    const call = prev instanceof VariableDeclNode
      ? prev.initializer
      : prev instanceof AssignmentNode
      ? prev.value
      : undefined;
    if (
      !name || !(call instanceof CallExpr) ||
      call.addrRange[1] <= call.addrRange[0]
    ) continue;
    stmt.condition = rewriteExpressions(
      stmt.condition,
      (n) =>
        n instanceof CallExpr && n.func === call.func &&
          n.addrRange[0] === call.addrRange[0] &&
          n.addrRange[1] === call.addrRange[1]
          ? new VarRefExpr(n.addrRange, name, n.typeInfo)
          : n,
    );
  }
}
