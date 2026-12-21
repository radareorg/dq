// src/structurer/TypedMemoryAccess.ts
// Rewrites raw pointer dereferences into struct-field and array-index access
// once types are known. `*(p + 4)` becomes `p->y` for a `Point *p`, `*(a + 8)`
// becomes `a[2]` for an `int *a`, and `*(pts + (i << 3))` becomes `pts[i].x`
// for a `Point *pts`. Runs AFTER type propagation, so the base expression
// carries its semantic pointer type (the IR-level base is only register-width
// at structuring time). Track copies and scaled indices in statement order.

import type { ArchModel } from "../arch/ArchUtils.ts";
import { TypeInfo } from "../ir/IR.ts";
import { scalarBytes, typeShape } from "../types/CTypeParser.ts";
import { type StructLayouts, structSize } from "../types/StructLayout.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  type AstNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConstExpr,
  type ExprNode,
  MemberAccessExpr,
  MemExpr,
  UnaryExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import {
  forEachStatementList,
  rewriteExpressions,
  someAst,
  variableWrite,
} from "../ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";

/** Bare struct/scalar name a pointer type points at (`Point *` -> `Point`). */
function pointeeName(type: TypeInfo | undefined): string | undefined {
  if (!type || type.isArray) return;
  const pointee = type.isPointer && type.underlyingType;
  const shape = typeShape(pointee || type);
  if (!shape) return;
  const depth = shape.pointerDepth - (pointee ? 0 : 1);
  if (depth < 0) return;
  return shape.catalogBase + (shape.arraySuffix ?? "") + "*".repeat(depth);
}

/** Select a complete element or descend into a record within a bounded array. */
export function arrayMember(
  base: ExprNode,
  type: string,
  bytes: number,
  offset: number,
  access: number | undefined,
  layouts: StructLayouts,
  depth = 0,
): ExprNode | undefined {
  const shape = typeShape(type);
  const count = Number(shape?.arraySuffix?.slice(1, -1));
  const stride = bytes / count;
  if (
    !shape || !count || !Number.isSafeInteger(stride) || stride <= 0 ||
    offset < 0 ||
    offset + (access ?? 1) > bytes || offset % stride + (access ?? 1) > stride
  ) return;
  const item = new ArrayAccessExpr(
    base.addrRange,
    base,
    new ConstExpr(base.addrRange, Math.floor(offset / stride)),
    base.typeInfo?.underlyingType ??
      new TypeInfo(
        type.slice(0, -shape.arraySuffix!.length),
        stride * 8,
        !!shape.pointerDepth,
      ),
  );
  if (access === undefined && offset % stride === 0) return item;
  if (
    !shape.pointerDepth && layouts.has(shape.catalogBase) && access !== stride
  ) {
    if (structSize(shape.catalogBase, layouts) !== stride) return;
    return structAccess(
      item,
      shape.catalogBase,
      offset % stride,
      layouts,
      false,
      access,
      depth + 1,
    );
  }
  return access === stride ? item : undefined;
}

/** Resolve `offset` within a struct to a (possibly nested) member chain. */
export function structAccess(
  base: ExprNode,
  structName: string,
  offset: number,
  layouts: StructLayouts,
  arrow: boolean,
  accessBytes?: number,
  depth = 0,
): ExprNode | undefined {
  if (depth > 16) return;
  const fields = layouts.get(structName);
  if (!fields) return undefined;
  const members = fields[0]?.union
    ? fields.filter((f) => f.size === accessBytes)
    : undefined;
  if (members && members.length !== 1) return;
  const field = members?.[0] ??
    fields.find((f) => offset >= f.offset && offset < f.offset + f.size);
  if (!field) return undefined;
  const shape = typeShape(field.type);
  const member = new MemberAccessExpr(
    base.addrRange,
    base,
    field.name,
    new TypeInfo(
      field.type,
      field.size * 8,
      !!shape?.pointerDepth,
      !!shape?.arraySuffix,
    ),
    arrow,
  );
  const sub = offset - field.offset;
  if ((accessBytes || sub) && shape?.arraySuffix) {
    return arrayMember(
      member,
      field.type,
      field.size,
      sub,
      accessBytes,
      layouts,
      depth,
    );
  }
  // A pointer field stores an address. Only embedded objects contain
  // their subfields at this same address.
  const fieldStruct = !shape?.pointerDepth && !shape?.arraySuffix &&
    shape?.catalogBase;
  if (fieldStruct && layouts.has(fieldStruct)) {
    return structAccess(
      member,
      fieldStruct,
      sub,
      layouts,
      false,
      accessBytes,
      depth + 1,
    );
  }
  if (accessBytes && accessBytes !== field.size) return undefined;
  return sub === 0 ? member : undefined;
}

/** Peel value-preserving width conversions: casts and sign/zero extension. */
function unwrapCast(expr: ExprNode): ExprNode {
  let cur = expr;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur instanceof CastExpr) {
      cur = cur.expr;
    } else if (
      cur instanceof BinaryExpr && cur.op === BinaryOperator.SignExt
    ) {
      cur = cur.left;
    } else {
      break;
    }
  }
  return cur;
}

/** Flatten a left/right `+` tree into its addends. */
function addTerms(expr: ExprNode, out: ExprNode[]): void {
  if (
    expr instanceof BinaryExpr && expr.op === BinaryOperator.Add
  ) {
    addTerms(expr.left, out);
    addTerms(expr.right, out);
  } else {
    out.push(expr);
  }
}

type Definitions = Map<string, ExprNode>;
const ARRAY_SCALES = new Set([1, 2, 4, 8, 16]);

function resolve(expr: ExprNode, defs: Definitions): ExprNode {
  const node = unwrapCast(expr);
  return node instanceof VarRefExpr ? defs.get(node.name) ?? node : node;
}

function resolveName(expr: ExprNode, defs: Definitions) {
  const value = resolve(expr, defs);
  return value instanceof VarRefExpr ? value : unwrapCast(expr);
}

function resolveScaleIndex(expr: ExprNode, defs: Definitions) {
  const node = resolve(expr, defs);
  if (
    !(node instanceof BinaryExpr && node.right instanceof ConstExpr &&
      typeof node.right.value === "number")
  ) return;
  const k = node.right.value;
  const scale = node.op === BinaryOperator.Shl
    ? 2 ** k
    : node.op === BinaryOperator.Mul
    ? k
    : undefined;
  if (scale) return { scale, index: resolveName(node.left, defs) };
}

/** Keep only replayable address components. A reassigned input makes
 * the old computation unsafe to spell using the new input. */
function record(stmt: AstNode, defs: Definitions, arch?: ArchModel) {
  const write = variableWrite(stmt);
  if (
    someAst(
      stmt,
      (n) =>
        n instanceof CallExpr ||
        n instanceof AssignmentNode && !variableWrite(n) ||
        n.kind === AstKind.Label ||
        n.kind === AstKind.Goto || n.kind === AstKind.TupleAssignment ||
        n !== stmt && !!variableWrite(n),
    )
  ) {
    defs.clear();
    return;
  }
  if (!write) return;
  const views = arch?.isRegister(write.name)
    ? arch.overlappingRegisters(write.name)
    : undefined;
  const changed = (name: string) => name === write.name || views?.has(name);
  for (const [name, value] of defs) {
    const source = value instanceof BinaryExpr ? value.left : value;
    if (changed(name) || source instanceof VarRefExpr && changed(source.name)) {
      defs.delete(name);
    }
  }
  if (!write.value) return;
  const value = resolve(write.value, defs);
  if (
    value instanceof UnaryExpr && value.op === UnaryOperator.AddressOf &&
    value.operand instanceof VarRefExpr
  ) defs.set(write.name, value);
  else if (value instanceof VarRefExpr && !changed(value.name)) {
    defs.set(write.name, value);
  } else if (
    value instanceof BinaryExpr && value.left instanceof VarRefExpr &&
    value.right instanceof ConstExpr && !changed(value.left.name) &&
    (value.op === BinaryOperator.Shl || value.op === BinaryOperator.Mul)
  ) defs.set(write.name, value);
}

function convertDeref(
  mem: MemExpr,
  layouts: StructLayouts,
  sizes: ReadonlyMap<string, number> | undefined,
  defs: Definitions,
  receivers?: ReadonlyMap<string, string>,
): ExprNode | undefined {
  const terms: ExprNode[] = [];
  addTerms(mem.expr, terms);
  // A pointer's inferred pointee may describe a different access through
  // this register. Preserve the load/store width from the instruction.
  const accessBytes = (mem.integer?.bits ?? mem.typeInfo?.size ?? 0) / 8;

  // Classify the addends: a typed pointer base, constant byte offset, and at
  // most one (scaled) index term.
  let base: VarRefExpr | undefined;
  let pointee: string | undefined;
  let offset = 0;
  const rest: ExprNode[] = [];
  for (const term of terms) {
    if (term instanceof ConstExpr && typeof term.value === "number") {
      offset += term.value;
      continue;
    }
    if (!base && term instanceof VarRefExpr) {
      pointee = receivers?.get(term.name) ?? pointeeName(term.typeInfo);
      if (pointee) {
        base = term;
        continue;
      }
    }
    rest.push(term);
  }

  // A stack-local array is indexed off `&a` (no typed pointer base). r2 does
  // not recover the array type, so the element size comes from the index
  // scale: `*(&a + i*4)` -> `a[i]`.
  if (
    offset === 0 && terms.length === 2 &&
    (!base || /\[\d+\]$/.test(pointee ?? ""))
  ) {
    for (let k = 0; k < 2; k++) {
      const address = resolve(terms[k], defs);
      if (
        !(address instanceof UnaryExpr &&
          address.op === UnaryOperator.AddressOf &&
          address.operand instanceof VarRefExpr)
      ) continue;
      const stackVar = address.operand;
      const scaled = resolveScaleIndex(terms[1 - k], defs);
      if (
        !scaled || !ARRAY_SCALES.has(scaled.scale) ||
        accessBytes && accessBytes !== scaled.scale
      ) break;
      return new ArrayAccessExpr(stackVar.addrRange, stackVar, scaled.index);
    }
  }

  if (!base || !pointee || offset < 0 || rest.length > 1) return undefined;

  const record = layouts.has(pointee);
  if (receivers?.has(base.name)) {
    if (
      rest.length || !accessBytes || !Number.isSafeInteger(offset) ||
      mem.hardwareRegister || mem.symbol
    ) return;
    const members = layouts.get(pointee)?.filter((f) =>
      f.offset < offset + accessBytes && f.offset + f.size > offset
    );
    if (
      members?.length !== 1 || members[0].union ||
      members[0].offset !== offset || members[0].size !== accessBytes
    ) return;
    return structAccess(base, pointee, offset, layouts, false, accessBytes);
  }
  if (record && !rest.length) {
    return structAccess(base, pointee, offset, layouts, true, accessBytes);
  }
  // Constant offsets and scaled indexes must prove the same element width.
  const type = base.typeInfo?.underlyingType;
  const pointer = type?.isPointer || pointee.includes("*");
  const width = record
    ? structSize(pointee, layouts)
    : scalarBytes(pointee, sizes);
  const eltBytes = width ?? (!record && type?.size ? type.size / 8 : undefined);
  if (!eltBytes || !Number.isSafeInteger(eltBytes) || eltBytes < 0) {
    return undefined;
  }
  if (!record) {
    if (pointer && (mem.hardwareRegister || !accessBytes)) return undefined;
    if (type?.size && type.size !== eltBytes * 8) return undefined;
    if (accessBytes && accessBytes !== eltBytes) return undefined;
  }
  if (!rest.length) {
    if ((!offset && !pointer) || offset % eltBytes) return undefined;
    return new ArrayAccessExpr(
      base.addrRange,
      base,
      new ConstExpr(base.addrRange, offset / eltBytes),
      type,
    );
  }
  if (!record && offset) return undefined;
  const scaled = resolveScaleIndex(rest[0], defs);
  if (!scaled || scaled.scale !== eltBytes) return undefined;
  const element = new ArrayAccessExpr(
    base.addrRange,
    resolveName(base, defs),
    scaled.index,
    type,
  );
  if (record) {
    return structAccess(element, pointee, offset, layouts, false, accessBytes);
  }
  return element;
}

/** Resolve each dereference against definitions in its own statement list.
 * ABI facts and other non-expression metadata may be shared or frozen. */
export function rewriteTypedMemoryAccess(
  body: BlockNode,
  layouts: StructLayouts,
  sizes?: ReadonlyMap<string, number>,
  arch?: ArchModel,
  receivers?: ReadonlyMap<string, string>,
): void {
  forEachStatementList(body, (list) => {
    const defs: Definitions = new Map();
    for (let i = 0; i < list.length; i++) {
      list[i] = rewriteExpressions(list[i], (expr) => {
        if (!(expr instanceof MemExpr)) return expr;
        const converted = convertDeref(expr, layouts, sizes, defs, receivers);
        if (!converted) return expr;
        converted.integer = expr.integer;
        return converted;
      }, "statement");
      if (i + 1 < list.length) record(list[i], defs, arch);
    }
  }, "post");
}
