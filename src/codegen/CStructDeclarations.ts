import { walkAst } from "../ast/AstTraversal.ts";
import {
  CastExpr,
  type FunctionNode,
  VariableDeclNode,
} from "../ast/HighLevelAST.ts";
import type { StructField, StructLayouts } from "../types/StructLayout.ts";
import type { TypeInfo } from "../ir/IR.ts";
import { typeShape } from "../types/CTypeParser.ts";

const identifier = /^[a-zA-Z_]\w*$/;

/** Emit only the records used by C declarations, with embedded records first. */
export function cStructDeclarations(
  fn: FunctionNode,
  layouts: StructLayouts,
  emitted: Set<string>,
): string {
  const definitions: string[] = [];
  const visiting = new Set<string>();
  function define(name: string): boolean {
    if (emitted.has(name)) return true;
    const fields = layouts.get(name);
    if (!fields?.length || !identifier.test(name) || visiting.has(name)) {
      return false;
    }
    // A C tag can share its spelling with a function, but a generated
    // typedef cannot. System headers may already define nested tags too.
    if (
      !fields[0].union && name === "stat" &&
      ["st_dev", "st_ino", "st_mode", "st_size"].every((key) =>
        fields.some((f) => f.name === key)
      )
    ) {
      definitions.push("#include <sys/stat.h>");
      emitted.add(name);
      return true;
    }
    if (
      !fields[0].union && name === "timespec" && fields.length === 2 &&
      fields[0].name === "tv_sec" && fields[1].name === "tv_nsec"
    ) {
      definitions.push("#include <time.h>");
      emitted.add(name);
      return true;
    }
    const union = fields[0].union;
    visiting.add(name);
    const lines = recordFields(fields, layouts, define);
    if (!lines) return false;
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

export function recordFields(
  fields: StructField[],
  layouts: StructLayouts,
  define: (name: string) => boolean,
) {
  const union = fields[0]?.union;
  const lines: string[] = [];
  let end = 0;
  for (const field of fields) {
    const shape = typeShape(field.type);
    if (
      !shape || !identifier.test(field.name) ||
      (union ? field.offset !== 0 : field.offset < end) ||
      !Number.isSafeInteger(field.offset) ||
      !Number.isSafeInteger(field.size) ||
      field.size <= 0 || !/^[A-Za-z_][\w *]*(?:\[\d+\])?$/.test(shape.text)
    ) return;
    const base = shape.catalogBase;
    if (
      layouts.has(base) &&
      (!identifier.test(base) || (!shape.pointerDepth && !define(base)))
    ) return;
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
    lines.push(`    ${type.replace(/(\[\d+\])?$/, " " + field.name + "$1")};`);
    end = field.offset + field.size;
  }
  return lines;
}
