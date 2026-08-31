// src/structurer/TypedMemoryAccess.ts
// Rewrites raw pointer dereferences into struct-field and array-index access
// once types are known. `*(p + 4)` becomes `p->y` for a `Point *p`, and
// `*(a + 8)` becomes `a[2]` for an `int *a`. Runs AFTER type propagation, so
// the base expression carries its semantic pointer type (the IR-level base is
// only register-width at structuring time).

import {
  ArrayAccessExpr,
  AstKind,
  BinaryExpr,
  ConstExpr,
  type ExprNode,
  MemberAccessExpr,
  MemExpr,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { BinaryOperator } from "../ir/IRTypes.ts";

export interface StructField {
  name: string;
  type: string;
  offset: number;
  size: number;
}

export type StructLayouts = Map<string, StructField[]>;

const SCALAR_BYTES: Record<string, number> = {
  char: 1,
  "unsigned char": 1,
  "signed char": 1,
  int8_t: 1,
  uint8_t: 1,
  bool: 1,
  short: 2,
  "unsigned short": 2,
  int16_t: 2,
  uint16_t: 2,
  int: 4,
  "unsigned int": 4,
  int32_t: 4,
  uint32_t: 4,
  float: 4,
  long: 8,
  "unsigned long": 8,
  "long long": 8,
  int64_t: 8,
  uint64_t: 8,
  size_t: 8,
  double: 8,
};

/** Build the struct-layout map from r2's `tsj` output. */
export function structLayoutsFrom(list: unknown): StructLayouts {
  const layouts: StructLayouts = new Map();
  if (!Array.isArray(list)) return layouts;
  for (const s of list) {
    if (s && typeof s.name === "string" && Array.isArray(s.fields)) {
      layouts.set(
        s.name,
        s.fields.map((f: any) => ({
          name: String(f?.name ?? ""),
          type: String(f?.type ?? ""),
          offset: Number(f?.offset) || 0,
          size: Number(f?.size) || 0,
        })),
      );
    }
  }
  return layouts;
}

/** Bare struct/scalar name a pointer type points at (`Point *` -> `Point`). */
function pointeeName(type: any): string | undefined {
  if (!type) return undefined;
  const isPtr = type.isPointer === true ||
    (typeof type.name === "string" && type.name.includes("*"));
  if (!isPtr) return undefined;
  const under = type.underlyingType;
  const raw = under && typeof under.name === "string"
    ? under.name
    : typeof type.name === "string"
    ? type.name.replace(/\*/g, "")
    : undefined;
  if (!raw) return undefined;
  return raw.replace(/\b(?:const|volatile|struct)\b/g, "").replace(/\s+/g, " ")
    .trim();
}

/** Resolve `offset` within a struct to a (possibly nested) member chain. */
function structAccess(
  base: ExprNode,
  structName: string,
  offset: number,
  layouts: StructLayouts,
  arrow: boolean,
): ExprNode | undefined {
  const fields = layouts.get(structName);
  if (!fields) return undefined;
  const field = fields.find((f) =>
    offset >= f.offset && offset < f.offset + f.size
  );
  if (!field) return undefined;
  const member = new MemberAccessExpr(
    base.addrRange,
    base,
    field.name,
    undefined,
    arrow,
  );
  const sub = offset - field.offset;
  const fieldStruct = pointeeName({ name: field.type + " *" });
  if (fieldStruct && layouts.has(fieldStruct)) {
    return structAccess(member, fieldStruct, sub, layouts, false);
  }
  return sub === 0 ? member : undefined;
}

/** Convert a single `*(base + offset)` dereference, or undefined to keep it. */
function convertDeref(
  mem: MemExpr,
  layouts: StructLayouts,
): ExprNode | undefined {
  const inner = mem.expr;
  let base: ExprNode;
  let offset: number;
  if (inner instanceof VarRefExpr) {
    base = inner;
    offset = 0;
  } else if (
    inner instanceof BinaryExpr &&
    String(inner.op) === String(BinaryOperator.Add) &&
    inner.left instanceof VarRefExpr &&
    inner.right instanceof ConstExpr &&
    typeof inner.right.value === "number"
  ) {
    base = inner.left;
    offset = inner.right.value;
  } else {
    return undefined;
  }
  if (offset < 0) return undefined;

  const pointee = pointeeName((base as VarRefExpr).typeInfo);
  if (!pointee) return undefined;

  if (layouts.has(pointee)) {
    return structAccess(base, pointee, offset, layouts, true);
  }
  // Array of scalars: `a[k]` for a whole-element offset. Offset 0 stays `*a`.
  const eltBytes = SCALAR_BYTES[pointee];
  if (eltBytes && offset > 0 && offset % eltBytes === 0) {
    return new ArrayAccessExpr(
      base.addrRange,
      base,
      new ConstExpr(base.addrRange, (offset / eltBytes) as any),
      (base as VarRefExpr).typeInfo?.underlyingType,
    );
  }
  return undefined;
}

/** Recursively rewrite typed dereferences in place across the AST. */
export function rewriteTypedMemoryAccess(
  node: any,
  layouts: StructLayouts,
): any {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      node[i] = rewriteTypedMemoryAccess(node[i], layouts);
    }
    return node;
  }
  for (const key of Object.keys(node)) {
    if (key === "typeInfo" || key === "addrRange") continue;
    node[key] = rewriteTypedMemoryAccess(node[key], layouts);
  }
  if (node.kind === AstKind.Deref) {
    const converted = convertDeref(node as MemExpr, layouts);
    if (converted) return converted;
  }
  return node;
}
