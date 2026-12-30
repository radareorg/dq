import { localFacts, walkAst } from "../ast/AstTraversal.ts";
import {
  BinaryExpr,
  ConstExpr,
  type FunctionNode,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { type IRVariableFact, TypeInfo } from "../ir/IR.ts";

// An argument stored immediately in a byte or halfword and subsequently
// read only with zero extension never supplies any high bits. Require the
// physical stack width as well as a unique incoming copy.
export function recoverNarrowSpills(
  fn: FunctionNode,
  slots: readonly IRVariableFact[],
) {
  if (!slots.length) return;
  const facts = localFacts(fn.body);
  for (const decl of fn.body.statements) {
    if (
      !(decl instanceof VariableDeclNode) || !decl.weakType ||
      !(decl.initializer instanceof VarRefExpr) ||
      !/^u?int(8|16)_t$/.test(decl.typeInfo.name) ||
      facts.assigned.has(decl.name)
    ) continue;
    const bits = decl.typeInfo.size;
    const source = decl.initializer;
    const param = fn.signature.parameters.find((p) => p.name === source.name);
    if (
      !param?.weakType || !/^u?int(32|64)_t$/.test(param.type.name) ||
      facts.declarations.has(param.name) || ![8, 16].includes(bits)
    ) continue;
    const slot = slots.filter((s) => s.name === decl.name);
    if (
      slot.length !== 1 || slot[0].kind !== "local" ||
      slot[0].confidence !== "high" ||
      slot[0].storage.kind !== "stack" || slot[0].storage.width !== bits
    ) continue;
    const reads: VarRefExpr[] = [];
    let invalid = false;
    walkAst(fn.body, (n, parent) => {
      if (n instanceof VariableDeclNode && n !== decl && n.name === decl.name) {
        invalid = true;
      }
      if (!(n instanceof VarRefExpr)) return;
      if (n.name === param.name && parent !== decl) invalid = true;
      if (n.name !== decl.name) return;
      if (
        !(parent instanceof BinaryExpr) || parent.op !== "&" || parent.floating
      ) {
        invalid = true;
        return;
      }
      const mask = parent.left === n ? parent.right : parent.left;
      if (!(mask instanceof ConstExpr) || mask.value !== 2 ** bits - 1) {
        invalid = true;
      }
      reads.push(n);
    });
    if (invalid || !reads.length) continue;
    const type = TypeInfo.integer(bits, false);
    param.type = decl.typeInfo = source.typeInfo = type;
    for (const read of reads) read.typeInfo = type;
  }
}
