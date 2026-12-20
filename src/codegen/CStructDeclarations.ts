import { walkAst } from "../ast/AstTraversal.ts";
import {
  CastExpr,
  type FunctionNode,
  VariableDeclNode,
} from "../ast/HighLevelAST.ts";
import type { StructLayouts } from "../types/StructLayout.ts";
import type { TypeInfo } from "../ir/IR.ts";
import { typeShape } from "../types/CTypeParser.ts";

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
    const union = fields[0].union;
    visiting.add(name);
    const lines: string[] = [];
    let end = 0;
    for (const field of fields) {
      const shape = typeShape(field.type);
      if (
        !shape || !identifier.test(field.name) ||
        (union ? field.offset !== 0 : field.offset < end) ||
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
          !/\b(?:struct|union)\b/.test(shape.text)
        ? shape.text.replace(
          /\w+/g,
          (word) =>
            word === base
              ? `${layouts.get(base)?.[0]?.union ? "union" : "struct"} ${base}`
              : word,
        )
        : shape.text;
      if (field.offset > end) {
        lines.push(`    unsigned char padding_${end}[${field.offset - end}];`);
      }
      lines.push(`    ${type} ${field.name};`);
      end = field.offset + field.size;
    }
    definitions.push(
      `typedef ${union ? "union" : "struct"} ${name} {\n${
        lines.join("\n")
      }\n} ${name};`,
    );
    emitted.add(name);
    return true;
  }
  function use(type: TypeInfo) {
    const base = typeShape(type)?.catalogBase;
    if (base && layouts.has(base)) define(base);
  }
  use(fn.signature.returnType);
  for (const param of fn.signature.parameters) use(param.type);
  walkAst(fn.body, (node) => {
    if (node instanceof VariableDeclNode) use(node.typeInfo);
    if (node instanceof CastExpr) use(node.toType);
  });
  return definitions.join("\n\n");
}
