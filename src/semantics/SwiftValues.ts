import { type Snapshot, snapshotBefore } from "../passes/DefinitionState.ts";
import {
  AbiProjectionExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  FunctionNode,
  IfNode,
  LoopNode,
  MemberAccessExpr,
  ReturnNode,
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
  ConstantExpression,
  instructionHasStateBarrier,
  IRConstant,
  IRFunction,
  IRInstruction,
  IRRegister,
  someRegisterWrite,
  TypeInfo,
} from "../ir/IR.ts";
import { isSwiftIndirectParameter, swiftParameterParts } from "./SwiftABI.ts";
import type { SwiftSymbolInfo } from "./SwiftDemangler.ts";
import type { SwiftDirectValue } from "./SwiftDirect.ts";
import { swiftDirectScalar } from "./SwiftDirectResults.ts";

const paired = /^(?:Int|UInt|Int64|UInt64|Double)\?$/;

// Recover the optional result before liveness discards the tag. Use the
// merged entry fact, then follow local writes. The payload is the live x0,
// which may have been produced on a predecessor (e.g. a search hit).
export function recoverSwiftOptionalResult(
  fn: IRFunction,
  info: SwiftSymbolInfo,
  snapshots?: ReadonlyMap<number, Snapshot>,
): boolean {
  if (!paired.test(info.result ?? "") || info.result === "Double?") {
    return false;
  }
  const results = new Map<IRInstruction, ExprNode>();
  for (const block of fn.basicBlocks.values()) {
    const first = block.instructions[0];
    const entry = first && block.addr !== fn.addr && block.predecessors.size
      ? snapshotBefore(snapshots, first)?.regs.get("x1")
      : undefined;
    const initial = entry instanceof ConstantExpression
      ? Number(entry.constant.value)
      : undefined;
    let tag = initial === 0 || initial === 1 ? initial : undefined;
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
      if (!someRegisterWrite(inst, (name) => /^[wx]1$/.test(name))) continue;
      tag = undefined;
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
      payload.type = new TypeInfo(type, 64);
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
    payload.type = new TypeInfo(type, 72);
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

// Recognize a tag-guarded scalar return. Rebuild only the present arm, so
// even a machine select that reads undefined nil payload bits is safe.
export function recoverSwiftDirectParameter(
  fn: FunctionNode,
  layout: SwiftDirectValue,
  forwarded = false,
): boolean {
  const params = fn.signature.parameters;
  const [ret] = fn.body.statements;
  if (
    !layout.tag || layout.fields.length < 2 ||
    params.length < 2 || params.length > layout.fields.length + 1 ||
    new Set(params.map((p) => p.name)).size !== params.length ||
    new Set(params.map((p) => p.storage)).size !== params.length ||
    !params.slice(0, -1).every((p) =>
      layout.fields.some((f) => f.register === p.storage)
    ) ||
    params.at(-1)?.storage !== layout.tag || fn.body.statements.length !== 1 ||
    !(ret instanceof ReturnNode)
  ) return false;
  if (
    forwarded &&
    layout.fields.every((f, i) => params[i]?.storage === f.register) &&
    ret.expr instanceof CallExpr && ret.expr.args.length === 1 &&
    ret.expr.args[0] instanceof VarRefExpr &&
    ret.expr.args[0].name === params[0].name
  ) {
    params[0].type = new TypeInfo(
      layout.type,
      layout.fields.length * 64 + 8,
    );
    params[0].weakType = false;
    fn.signature.parameters = [params[0]];
    return true;
  }
  if (!(ret.expr instanceof ConditionalExpr)) return false;
  const choice = ret.expr, test = choice.condition;
  if (
    !(test instanceof BinaryExpr && test.right instanceof ConstExpr) ||
    (test.op !== BinaryOperator.Eq && test.op !== BinaryOperator.Ne) ||
    ![0, 1].includes(Number(test.right.value))
  ) return false;
  let tag = test.left;
  if (tag instanceof CastExpr && tag.registerTruncation) tag = tag.expr;
  if (
    tag instanceof BinaryExpr && tag.op === BinaryOperator.And &&
    tag.right instanceof ConstExpr && [255, 1].includes(Number(tag.right.value))
  ) tag = tag.left;
  if (!(tag instanceof VarRefExpr) || tag.name !== params.at(-1)?.name) {
    return false;
  }
  const nilFirst =
    (Number(test.right.value) === 1) === (test.op === BinaryOperator.Eq);
  const fallback = nilFirst ? choice.whenTrue : choice.whenFalse;
  if (!(fallback instanceof ConstExpr)) return false;
  const result = fn.signature.returnType.name;
  if (!/^(?:Double|U?Int(?:64)?)$/.test(result)) return false;
  const type = new TypeInfo(layout.type, layout.fields.length * 64 + 8);
  const input = new VarRefExpr(tag.addrRange, params[0].name, type);
  const payload = new AbiProjectionExpr(
    tag.addrRange,
    input,
    0,
    layout.type,
    new TypeInfo(layout.payload, type.size - 8),
    "optionalPayload",
  );
  function project(expr: ExprNode): ExprNode | undefined {
    if (expr instanceof VarRefExpr) {
      const storage = params.find((p) => p.name === expr.name)?.storage;
      const i = layout.fields.findIndex((f) => f.register === storage);
      const field = layout.fields[i];
      if (field?.type !== result) return;
      return new MemberAccessExpr(
        expr.addrRange,
        payload,
        field.name ?? String(i),
        new TypeInfo(result, 64),
      );
    }
    if (
      expr instanceof BinaryExpr && result === "Double" && expr.floating &&
      ["+", "-", "*", "/"].includes(expr.op)
    ) {
      const left = project(expr.left), right = project(expr.right);
      if (!left || !right) return;
      const op = new BinaryExpr(
        expr.addrRange,
        expr.op,
        left,
        right,
        TypeInfo.float(64),
      );
      op.floating = true;
      return op;
    }
  }
  const present = project(nilFirst ? choice.whenFalse : choice.whenTrue);
  if (!present) return false;
  const absent = swiftDirectScalar(fallback, result);
  if (!absent) return false;
  params[0].type = type;
  params[0].weakType = false;
  fn.signature.parameters = [params[0]];
  if (present instanceof MemberAccessExpr) {
    present.object = input;
    present.safeCall = true;
    present.typeInfo = new TypeInfo(result + "?", 72);
    ret.expr = new BinaryExpr(
      choice.addrRange,
      BinaryOperator.Coalesce,
      present,
      absent,
      fn.signature.returnType,
    );
    return true;
  }
  choice.condition = new BinaryExpr(
    test.addrRange,
    BinaryOperator.Eq,
    input,
    new VarRefExpr(test.addrRange, "nil"),
  );
  choice.whenTrue = absent;
  choice.whenFalse = present;
  return true;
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
