import { walkAst } from "../ast/AstTraversal.ts";
import { type FunctionNode, VariableDeclNode } from "../ast/HighLevelAST.ts";
import type { IRFunction } from "../ir/IR.ts";

// Return native byte displacements. The base is part of the location:
// a frame pointer delta cannot be interpreted as a stack pointer delta.
export function stackLocations(ir: IRFunction, fn: FunctionNode) {
  if (fn.hasCustomFrame) return [];
  const names = new Set<string>();
  const ambiguous = new Set(fn.signature.parameters.map((p) => p.name));
  walkAst(fn.body, (n) => {
    if (n instanceof VariableDeclNode) {
      if (names.has(n.name)) ambiguous.add(n.name);
      names.add(n.name);
    }
  });
  const seen = new Set<string>();
  for (const fact of ir.localVarFacts) {
    if (seen.has(fact.name)) ambiguous.add(fact.name);
    seen.add(fact.name);
  }
  return ir.localVarFacts.flatMap(({ name, storage, confidence, kind }) => {
    if (
      kind !== "local" || confidence !== "high" || storage.kind !== "stack" ||
      !names.has(name) || ambiguous.has(name) ||
      !Number.isSafeInteger(storage.offset)
    ) return [];
    return [{
      name,
      base: storage.base,
      offset: storage.offset,
      width: storage.width,
    }];
  });
}
