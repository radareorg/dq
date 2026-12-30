import {
  forEachStatementList,
  localFacts,
  walkAst,
} from "../ast/AstTraversal.ts";
import {
  AssignmentNode,
  type AstNode,
  CallExpr,
  ExprStmtNode,
  type FunctionNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import type { Radare2Interface } from "../r2/RadareInterface.ts";
import { extractMnemonic } from "../arch/Instructions.ts";
import { formatArguments, formatCall } from "../semantics/Printf.ts";
import { typeInfoFromCType } from "../types/CTypeParser.ts";

type Host = Pick<
  Radare2Interface,
  "getIncomingDirectCallsAt" | "getCallSetupAt" | "getStrings"
>;

// An adjacent translation call preserves the message's format contract.
function message(expr: AstNode, prev?: AstNode) {
  if (expr instanceof VarRefExpr) {
    if (
      prev instanceof AssignmentNode && prev.target instanceof VarRefExpr &&
      prev.target.name === expr.name
    ) expr = prev.value;
    else if (
      prev instanceof VariableDeclNode && prev.name === expr.name &&
      prev.initializer
    ) expr = prev.initializer;
  }
  if (expr instanceof CallExpr && !expr.callee) {
    const name = expr.func.split(".").at(-1);
    if (name === "gettext") return expr.args[0];
    if (name === "dgettext" || name === "dcgettext") return expr.args[1];
  }
  return expr;
}

// A wrapper forwarding its format and first variadic argument is evidence
// for char * only if all known consuming formats agree on narrow %s.
export function recoverFormatWrapper(
  fn: FunctionNode,
  entry: number,
  host?: Host,
) {
  const [fmt, arg] = fn.signature.parameters;
  if (
    !host?.getCallSetupAt || !host.getIncomingDirectCallsAt ||
    fmt?.storage !== "rdi" || arg?.storage !== "rsi" || !arg.weakType ||
    arg.type.size !== 64 || arg.type.isPointer
  ) return;
  let forwards = 0;
  forEachStatementList(fn.body, (list) => {
    for (const [i, n] of list.entries()) {
      const call = n instanceof ExprStmtNode
        ? n.expr
        : n instanceof AssignmentNode
        ? n.value
        : undefined;
      if (!(call instanceof CallExpr) || call.callee) continue;
      const name = call.func.split(".").at(-1);
      const family = formatCall(call.func);
      const index = name === "error"
        ? 2
        : family && !family.input
        ? family.index
        : undefined;
      if (index === undefined || call.args.length <= index + 1) continue;
      const value = call.args[index + 1],
        format = message(call.args[index], list[i - 1]);
      if (
        value instanceof VarRefExpr && value.name === arg.name &&
        format instanceof VarRefExpr && format.name === fmt.name
      ) forwards++;
    }
  });
  if (!forwards) return;
  let uses = 0;
  walkAst(fn.body, (n) => {
    if (n instanceof VarRefExpr && n.name === arg.name) uses++;
  });
  if (uses !== forwards) return;
  const facts = localFacts(fn.body);
  for (const p of [fmt, arg]) {
    if (
      facts.assigned.has(p.name) || facts.addressTaken.has(p.name) ||
      facts.declarations.has(p.name)
    ) return;
  }
  const sites = host.getIncomingDirectCallsAt(entry, true);
  if (!sites.length) return;
  const strings = host.getStrings();
  let consumed = false;
  for (const site of sites) {
    const op = host.getCallSetupAt(site, 1)[0];
    if (!op) return;
    const operands = op.opex?.operands;
    if (operands?.length !== 2) return;
    const [dst, src] = operands;
    if (dst.type !== "reg") return;
    if (
      extractMnemonic(op) === "xor" && dst.value === "edi" &&
      src.type === "reg" && src.value === dst.value
    ) continue;
    if (
      op.type !== "lea" || dst.value !== "rdi" || src.type !== "mem" ||
      src.base !== "rip" || src.index || op.ptr === undefined || !op.size ||
      op.addr + op.size + (src.disp ?? 0) !== op.ptr
    ) return;
    const literal = strings.find((s) => s.vaddr === op.ptr);
    if (!literal) return;
    const slots = formatArguments(literal.string);
    if (!slots) return;
    if (!slots.length) continue;
    if (!slots[0].stringPointer) return;
    consumed = true;
  }
  if (consumed) {
    arg.type = typeInfoFromCType("char *", undefined, 64)!;
    arg.weakType = false;
  }
}
