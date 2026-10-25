import { AstNode } from "./HighLevelAST.ts";

/** Copy structural AST records while retaining class instances used as metadata. */
export function cloneAst<T extends AstNode>(node: T): T {
  const copies = new Map<object, any>();
  const clone = (value: any): any => {
    if (!value || typeof value !== "object") return value;
    if (copies.has(value)) return copies.get(value);
    const ast = value instanceof AstNode;
    if (
      !ast && !Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype
    ) return value;
    const copy = Array.isArray(value)
      ? []
      : Object.create(Object.getPrototypeOf(value));
    copies.set(value, copy);
    for (const key of Object.keys(value)) copy[key] = clone(value[key]);
    return copy;
  };
  return clone(node);
}
