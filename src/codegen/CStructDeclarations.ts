import { walkAst } from "../ast/AstTraversal.ts";
import {
  CastExpr,
  type FunctionNode,
  VariableDeclNode,
} from "../ast/HighLevelAST.ts";
import type { StructLayouts } from "../structurer/TypedMemoryAccess.ts";
import { parseCTypeShape } from "../types/CTypeParser.ts";

/** Emit only the records used by C declarations, with embedded records first. */
export function cStructDeclarations(
  fn: FunctionNode,
  layouts: StructLayouts,
  emitted: Set<string>,
): string {
  const definitions: string[] = [];
  const visiting = new Set<string>();
  const identifier = /^[a-zA-Z_]\w*$/;
  function define(name: string): boolean {
    if (emitted.has(name)) return true;
    const fields = layouts.get(name);
    if (!fields?.length || !identifier.test(name) || visiting.has(name)) {
      return false;
    }
    visiting.add(name);
    const lines: string[] = [];
    let end = 0;
    for (const field of fields) {
      const shape = parseCTypeShape(field.type);
      if (
        !shape || !identifier.test(field.name) || field.offset < end ||
        !Number.isSafeInteger(field.offset) ||
        !Number.isSafeInteger(field.size) ||
        field.size <= 0 || !/^[\w *]+$/.test(shape.text)
      ) return false;
      const base = shape.catalogBase;
      if (
        layouts.has(base) &&
        (!identifier.test(base) || (!shape.pointerDepth && !define(base)))
      ) return false;
      // Use the tag for pointer fields, including self-references.
      const type = shape.pointerDepth && layouts.has(base) &&
          !/\bstruct\b/.test(shape.text)
        ? shape.text.replace(
          /\w+/g,
          (word) => word === base ? `struct ${base}` : word,
        )
        : shape.text;
      if (field.offset > end) {
        lines.push(`    unsigned char padding_${end}[${field.offset - end}];`);
      }
      lines.push(`    ${type} ${field.name};`);
      end = field.offset + field.size;
    }
    definitions.push(
      `typedef struct ${name} {\n${lines.join("\n")}\n} ${name};`,
    );
    emitted.add(name);
    return true;
  }
  function use(type: string) {
    const base = parseCTypeShape(type)?.catalogBase;
    if (base && layouts.has(base)) define(base);
  }
  use(fn.signature.returnType.name);
  for (const param of fn.signature.parameters) use(param.type.name);
  walkAst(fn.body, (node) => {
    if (node instanceof VariableDeclNode) use(node.typeDesc.name);
    if (node instanceof CastExpr) use(node.toType.name);
  });
  return definitions.join("\n\n");
}
