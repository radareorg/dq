// src/structurer/TypedMemoryAccess.ts
// Rewrites raw pointer dereferences into struct-field and array-index access
// once types are known. `*(p + 4)` becomes `p->y` for a `Point *p`, `*(a + 8)`
// becomes `a[2]` for an `int *a`, and `*(pts + (i << 3))` becomes `pts[i].x`
// for a `Point *pts`. Runs AFTER type propagation, so the base expression
// carries its semantic pointer type (the IR-level base is only register-width
// at structuring time). Index registers are resolved by a backward scan over
// the enclosing statement list, since the scaled index is often a separate
// temp (`x9 = i << 3; *(x9 + pts)`).

import { typeStoreRows } from "../r2/TypeAliases.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  AstKind,
  BinaryExpr,
  BlockNode,
  CastExpr,
  ConstExpr,
  type ExprNode,
  MemberAccessExpr,
  MemExpr,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../ast/HighLevelAST.ts";
import { childStatementLists } from "../ast/AstTraversal.ts";
import { BinaryOperator, UnaryOperator } from "../ir/IRTypes.ts";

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

/**
 * Structs radare2 knows but does not list: a DWARF `typedef struct X {..} X`
 * overwrites the struct's kind in the type store, so `tsj` omits it while
 * `struct.X=...` and `struct.X.field=type,offset,count` keys survive.
 * Rebuild those from a `k anal/types/*` dump, in `tsj` shape.
 */
export function structsFromTypeStore(dump: string, known: Set<string>): any[] {
  const members = new Map<string, string[]>();
  const fieldInfo = new Map<
    string,
    { type: string; offset: number; count: number }
  >();
  for (const line of typeStoreRows(dump, "struct.")) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(7, eq);
    const value = line.slice(eq + 1);
    const dot = key.indexOf(".");
    if (dot < 0) {
      members.set(key, value.split(",").filter(Boolean));
    } else {
      const [type, offset, count] = value.split(",");
      fieldInfo.set(key, {
        type: type ?? "",
        offset: Number(offset) || 0,
        count: Math.max(1, Number(count) || 1),
      });
    }
  }
  const sizes = new Map<string, number>();
  const sizeOf = (type: string, depth = 0): number => {
    const bare = type.replace(/\b(?:const|volatile|struct)\b/g, "").trim();
    if (bare.includes("*")) return 8;
    if (SCALAR_BYTES[bare] !== undefined) return SCALAR_BYTES[bare];
    if (sizes.has(bare)) return sizes.get(bare)!;
    const fields = members.get(bare);
    if (!fields || depth > 8) return 0;
    let total = 0;
    for (const field of fields) {
      const info = fieldInfo.get(`${bare}.${field}`);
      if (!info) continue;
      total = Math.max(
        total,
        info.offset + sizeOf(info.type, depth + 1) * info.count,
      );
    }
    sizes.set(bare, total);
    return total;
  };
  const structs: any[] = [];
  for (const [name, fields] of members) {
    if (known.has(name)) continue;
    structs.push({
      name,
      fields: fields.map((field) => {
        const info = fieldInfo.get(`${name}.${field}`);
        const type = info?.type ?? "";
        return {
          name: field,
          type: info && info.count > 1 ? `${type}[${info.count}]` : type,
          offset: info?.offset ?? 0,
          size: info ? sizeOf(type) * info.count : 0,
        };
      }),
    });
  }
  return structs;
}

/** Byte size of a scalar C type name, or undefined. */
export function scalarBytes(type: string): number | undefined {
  const bare = type.replace(/\b(?:const|volatile|signed)\b/g, "").replace(
    /\s+/g,
    " ",
  ).trim();
  return bare.includes("*") ? 8 : SCALAR_BYTES[bare];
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

/** Total byte size of a struct (max field extent). */
export function structSize(
  name: string,
  layouts: StructLayouts,
): number | undefined {
  const fields = layouts.get(name);
  if (!fields || fields.length === 0) return undefined;
  return fields.reduce((max, f) => Math.max(max, f.offset + f.size), 0);
}

/** Element size in bytes for a pointer's pointee, struct or scalar. */
function elementBytes(
  pointee: string,
  layouts: StructLayouts,
): number | undefined {
  return layouts.has(pointee)
    ? structSize(pointee, layouts)
    : SCALAR_BYTES[pointee];
}

/** Resolve `offset` within a struct to a (possibly nested) member chain. */
export function structAccess(
  base: ExprNode,
  structName: string,
  offset: number,
  layouts: StructLayouts,
  arrow: boolean,
  accessBytes?: number,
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
    { name: field.type, size: field.size * 8 },
    arrow,
  );
  const sub = offset - field.offset;
  // A pointer field stores an address. Only embedded objects contain
  // their subfields at this same address.
  const fieldStruct = !field.type.includes("*") &&
    pointeeName({ name: field.type + " *" });
  if (fieldStruct && layouts.has(fieldStruct)) {
    return structAccess(member, fieldStruct, sub, layouts, false, accessBytes);
  }
  if (accessBytes && accessBytes !== field.size) return undefined;
  return sub === 0 ? member : undefined;
}

/** Peel value-preserving width conversions: casts and sign/zero extension. */
function unwrapCast(expr: any): any {
  let cur = expr;
  for (let i = 0; i < 8 && cur; i++) {
    if (cur instanceof CastExpr) {
      cur = cur.expr;
    } else if (
      cur instanceof BinaryExpr && typeof cur.op === "string" &&
      /(?:^|_)(?:sign?ext|zero?ext|sext|zext|extend)$/i.test(cur.op)
    ) {
      cur = cur.left;
    } else {
      break;
    }
  }
  return cur;
}

/** Flatten a left/right `+` tree into its addends. */
function addTerms(expr: any, out: ExprNode[]): void {
  if (
    expr instanceof BinaryExpr && String(expr.op) === String(BinaryOperator.Add)
  ) {
    addTerms(expr.left, out);
    addTerms(expr.right, out);
  } else {
    out.push(expr);
  }
}

/** The defining right-hand side of `name` in a statement, if it assigns it. */
function assignedValue(stmt: any, name: string): ExprNode | undefined {
  if (stmt instanceof AssignmentNode && stmt.target instanceof VarRefExpr) {
    return stmt.target.name === name ? stmt.value : undefined;
  }
  if (stmt instanceof VariableDeclNode) {
    return stmt.name === name ? stmt.initializer : undefined;
  }
  return undefined;
}

/**
 * Scale factor and index expression of a (possibly temp-held) index term.
 * `i << 3` -> {scale: 8, index: i}; `i * 4` -> {scale: 4, index: i}; a bare
 * index register is chased back through the statement list to its shift/mul.
 */
function resolveScaleIndex(
  expr: any,
  list: ExprNode[],
  stmtIdx: number,
  depth = 0,
): { scale: number; index: ExprNode } | undefined {
  if (depth > 6 || !expr) return undefined;
  const node = unwrapCast(expr);
  if (
    node instanceof BinaryExpr && node.right instanceof ConstExpr &&
    typeof node.right.value === "number"
  ) {
    const k = node.right.value;
    if (String(node.op) === String(BinaryOperator.Shl)) {
      return { scale: 2 ** k, index: resolveName(node.left, list, stmtIdx) };
    }
    if (String(node.op) === String(BinaryOperator.Mul)) {
      return { scale: k, index: resolveName(node.left, list, stmtIdx) };
    }
  }
  if (node instanceof VarRefExpr) {
    for (let j = stmtIdx - 1; j >= 0; j--) {
      const val = assignedValue(list[j], node.name);
      if (val !== undefined) return resolveScaleIndex(val, list, j, depth + 1);
    }
  }
  return undefined;
}

/**
 * Simplify an index expression to a nameable local: unwrap casts and follow
 * bare copies (`x9 = i`) to the source, stopping at the first real computation.
 */
function resolveName(
  expr: any,
  list: ExprNode[],
  stmtIdx: number,
  depth = 0,
): ExprNode {
  const node = unwrapCast(expr);
  if (depth > 6 || !(node instanceof VarRefExpr)) return node;
  for (let j = stmtIdx - 1; j >= 0; j--) {
    const val = assignedValue(list[j], node.name);
    if (val === undefined) continue;
    const inner = unwrapCast(val);
    // Follow a pure rename or a width conversion of a single variable; a real
    // computation (add/shift/load) stops the chase.
    if (inner instanceof VarRefExpr) {
      return resolveName(inner, list, j, depth + 1);
    }
    return node;
  }
  return node;
}

const ARRAY_SCALES = new Set([1, 2, 4, 8, 16]);

/** The stack variable a term ultimately takes the address of (`&a`). */
function resolveAddressBase(
  expr: any,
  list: ExprNode[],
  stmtIdx: number,
  depth = 0,
): VarRefExpr | undefined {
  if (depth > 6 || !expr) return undefined;
  const node = unwrapCast(expr);
  if (
    node instanceof UnaryExpr &&
    String(node.op) === String(UnaryOperator.AddressOf) &&
    node.operand instanceof VarRefExpr
  ) {
    return node.operand;
  }
  if (node instanceof VarRefExpr) {
    for (let j = stmtIdx - 1; j >= 0; j--) {
      const val = assignedValue(list[j], node.name);
      if (val !== undefined) {
        return resolveAddressBase(val, list, j, depth + 1);
      }
    }
  }
  return undefined;
}

/**
 * Convert `*(...)` into field/array access. `list`/`stmtIdx` give the enclosing
 * statement context for resolving scaled index temps.
 */
function convertDeref(
  mem: MemExpr,
  layouts: StructLayouts,
  list: ExprNode[],
  stmtIdx: number,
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
    } else if (
      !base && term instanceof VarRefExpr && pointeeName(term.typeInfo)
    ) {
      base = term;
      pointee = pointeeName(term.typeInfo);
    } else {
      rest.push(term);
    }
  }

  // A stack-local array is indexed off `&a` (no typed pointer base). r2 does
  // not recover the array type, so the element size comes from the index
  // scale: `*(&a + i*4)` -> `a[i]`.
  if (
    offset === 0 && terms.length === 2 &&
    (!base || /\[\d+\]$/.test(pointee ?? ""))
  ) {
    for (let k = 0; k < 2; k++) {
      const stackVar = resolveAddressBase(terms[k], list, stmtIdx);
      if (!stackVar) continue;
      const scaled = resolveScaleIndex(terms[1 - k], list, stmtIdx);
      if (
        !scaled || !ARRAY_SCALES.has(scaled.scale) ||
        accessBytes && accessBytes !== scaled.scale
      ) break;
      return new ArrayAccessExpr(stackVar.addrRange, stackVar, scaled.index);
    }
  }

  if (!base || !pointee || offset < 0 || rest.length > 1) return undefined;

  // No index term: direct field (`p->y`) or constant-offset element (`a[2]`).
  if (rest.length === 0) {
    if (layouts.has(pointee)) {
      return structAccess(base, pointee, offset, layouts, true, accessBytes);
    }
    const element = base.typeInfo?.underlyingType;
    const pointerElement = element?.isPointer && !mem.hardwareRegister &&
      (accessBytes === 4 || accessBytes === 8) &&
      element.size === accessBytes * 8;
    const eltBytes = pointerElement ? element.size / 8 : SCALAR_BYTES[pointee];
    if (
      eltBytes && (!accessBytes || accessBytes === eltBytes) &&
      (offset > 0 || pointerElement) && offset % eltBytes === 0
    ) {
      return new ArrayAccessExpr(
        base.addrRange,
        base,
        new ConstExpr(base.addrRange, (offset / eltBytes) as any),
        base.typeInfo?.underlyingType,
      );
    }
    return undefined;
  }

  // Indexed element: `pts[i]`, `a[i]`, `pts[i].field`.
  const eltBytes = elementBytes(pointee, layouts);
  if (!eltBytes) return undefined;
  const scaled = resolveScaleIndex(rest[0], list, stmtIdx);
  if (!scaled || scaled.scale !== eltBytes) return undefined;
  const element = new ArrayAccessExpr(
    base.addrRange,
    resolveName(base, list, stmtIdx),
    scaled.index,
    base.typeInfo?.underlyingType,
  );
  if (layouts.has(pointee)) {
    return structAccess(element, pointee, offset, layouts, false, accessBytes);
  }
  return offset === 0 && (!accessBytes || accessBytes === eltBytes)
    ? element
    : undefined;
}

/** Rewrite dereferences within one statement's expressions (not nested blocks). */
function rewriteExprs(
  node: any,
  layouts: StructLayouts,
  list: ExprNode[],
  stmtIdx: number,
): any {
  if (!node || typeof node !== "object") return node;
  // Nested statement lists are walked separately with their own context.
  if (node.kind === AstKind.Block) return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      node[i] = rewriteExprs(node[i], layouts, list, stmtIdx);
    }
    return node;
  }
  for (const key of Object.keys(node)) {
    if (key === "integer" || key === "address") continue;
    if (key === "typeInfo" || key === "addrRange") continue;
    node[key] = rewriteExprs(node[key], layouts, list, stmtIdx);
  }
  if (node.kind === AstKind.Deref) {
    const converted = convertDeref(node as MemExpr, layouts, list, stmtIdx);
    if (converted) {
      converted.integer = (node as MemExpr).integer;
      return converted;
    }
  }
  return node;
}

function walkStatements(list: ExprNode[], layouts: StructLayouts): void {
  for (let i = 0; i < list.length; i++) {
    const stmt = list[i];
    for (const sub of childStatementLists(stmt)) {
      walkStatements(sub as ExprNode[], layouts);
    }
    list[i] = rewriteExprs(stmt, layouts, list, i);
  }
}

/** Rewrite typed dereferences in place across the AST. */
export function rewriteTypedMemoryAccess(
  body: BlockNode,
  layouts: StructLayouts,
): void {
  if (body && Array.isArray(body.statements)) {
    walkStatements(body.statements as any, layouts);
  }
}
