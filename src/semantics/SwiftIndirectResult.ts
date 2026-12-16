import {
  AssignmentNode,
  AstNode,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  GotoNode,
  IfNode,
  LoopNode,
  MemExpr,
  ReturnNode,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  containsObservableEffect,
  someAst,
  walkAst,
} from "../ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";
import { TypeInfo } from "../ir/IR.ts";
import { isSwiftIndirectParameter } from "./SwiftABI.ts";
import { swiftValueWitnessField } from "./SwiftRuntime.ts";

function initializer(
  previous: AstNode | undefined,
  stmt: AstNode,
  slot: string,
): CallExpr | undefined {
  const call = stmt instanceof AssignmentNode
    ? stmt.value
    : stmt instanceof ExprStmtNode
    ? stmt.expr
    : undefined;
  if (
    !(call instanceof CallExpr) || call.callee || !/^x\d+$/.test(call.func) ||
    call.args.length !== 3 ||
    !(call.args[0] instanceof VarRefExpr) || call.args[0].name !== slot ||
    !(previous instanceof AssignmentNode) ||
    !(previous.target instanceof VarRefExpr) ||
    previous.target.name !== call.func
  ) return;
  const load = previous.value;
  const address = load instanceof MemExpr
    ? load.expr
    : load instanceof UnaryExpr && String(load.op) === "*"
    ? load.operand
    : undefined;
  if (
    !(address instanceof BinaryExpr) || address.op !== BinaryOperator.Add ||
    !(address.right instanceof ConstExpr)
  ) return;
  const witness = swiftValueWitnessField(Number(address.right.value));
  if (witness === "initializeWithCopy" || witness === "initializeWithTake") {
    return call;
  }
}

// For a resilient result the caller owns the buffer. A saved x8 is evidence
// only when it is captured on entry, its only uses are value initializations,
// and a write reaches every return (including a shared epilogue).
export function recoverSwiftIndirectResult(
  fn: FunctionNode,
  type: string | undefined,
  register: string,
): boolean {
  if (
    !type || !isSwiftIndirectParameter(type) ||
    fn.signature.parameters.some((p) =>
      p.storage === register || p.name === "result"
    )
  ) return false;
  const body = fn.body.statements;
  let capture: VariableDeclNode | undefined;
  for (const s of body) {
    if (
      s instanceof VariableDeclNode && s.initializer instanceof VarRefExpr &&
      s.initializer.name === register
    ) {
      capture = s;
      break;
    }
    if (
      containsObservableEffect(s) || s instanceof IfNode ||
      s instanceof ReturnNode ||
      (s instanceof VariableDeclNode && s.name === register && s.initializer) ||
      (s instanceof AssignmentNode && s.target instanceof VarRefExpr &&
        s.target.name === register)
    ) return false;
  }
  if (
    !capture ||
    someAst(fn.body, (n) =>
      n instanceof GotoNode || n instanceof LoopNode ||
      n instanceof SwitchNode ||
      n instanceof VariableDeclNode && n.name === "result")
  ) return false;
  const slot = capture.name;
  const calls = new Set<CallExpr>(), returns: ReturnNode[] = [];
  let valid = true;
  // undefined means this path has already returned.
  function visit(stmts: AstNode[], ready: boolean): boolean | undefined {
    for (const [i, s] of stmts.entries()) {
      if (s instanceof IfNode) {
        const a = visit(s.thenBlock.statements, ready),
          b = s.elseBlock ? visit(s.elseBlock.statements, ready) : ready;
        if (a === undefined && b === undefined) return;
        ready = a !== false && b !== false;
      } else if (s instanceof ReturnNode) {
        if (!ready || (s.expr && !(s.expr instanceof VarRefExpr))) {
          valid = false;
        }
        returns.push(s);
        return;
      } else {
        const call = initializer(stmts[i - 1], s, slot);
        if (call) {
          calls.add(call);
          ready = true;
        }
      }
    }
    return ready;
  }
  visit(body, false);
  if (!valid || !returns.length || !calls.size) return false;
  const uses = new Set(Array.from(calls).map((c) => c.args[0]));
  walkAst(fn.body, (n) => {
    if (n instanceof VarRefExpr && n.name === slot && !uses.has(n)) {
      valid = false;
    }
  });
  if (!valid) return false;
  const resultType = new TypeInfo(type, 0);
  fn.signature.returnType = resultType;
  fn.signature.indirectResultStorage = register;
  capture.name = "result";
  capture.initializer = undefined;
  capture.typeDesc = resultType as any;
  for (const c of calls) {
    c.args[0] = new UnaryExpr(
      c.addrRange,
      UnaryOperator.AddressOf,
      new VarRefExpr(c.addrRange, "result", resultType),
    );
  }
  for (const ret of returns) {
    ret.expr = new VarRefExpr(ret.addrRange, "result", resultType);
  }
  return true;
}
