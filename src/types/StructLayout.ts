import { typeStoreRows } from "../r2/TypeAliases.ts";
import { scalarBytes } from "./CTypeParser.ts";

export interface StructField {
  union?: true;
  name: string;
  type: string;
  offset: number;
  size: number;
}

export type StructLayouts = Map<string, StructField[]>;

function fieldBytes(value: unknown): number | undefined {
  const bytes = typeof value === "string" && value.trim()
    ? Number(value)
    : value;
  return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0
    ? bytes
    : undefined;
}

/** Build the struct-layout map from r2's `tsj` output. */
export function structLayoutsFrom(list: unknown): StructLayouts {
  const layouts: StructLayouts = new Map();
  if (!Array.isArray(list)) return layouts;
  for (const row of list) {
    if (typeof row?.name !== "string" || !Array.isArray(row.fields)) continue;
    const fields: StructField[] = [];
    for (const field of row.fields) {
      if (
        typeof field?.name !== "string" || !field.name ||
        typeof field.type !== "string"
      ) continue;
      const offset = fieldBytes(field.offset);
      // Offset-only headers can prove ABI roles but cover no memory access.
      const size = field.size === undefined ? 0 : fieldBytes(field.size);
      if (offset === undefined || size === undefined) continue;
      const count = fieldBytes(field.array_size);
      const type = count && !field.type.endsWith("]")
        ? `${field.type}[${count}]`
        : field.type;
      fields.push({ name: field.name, type, offset, size });
    }
    layouts.set(row.name, fields);
  }
  return layouts;
}

/**
 * Structs radare2 knows but does not list: a DWARF `typedef struct X {..} X`
 * overwrites the struct's kind in the type store, so `tsj` omits it while
 * `struct.X=...` and `struct.X.field=type,offset,count` keys survive.
 * Rebuild those from a `k anal/types/*` dump, in `tsj` shape.
 */
export function addStoredStructs(
  dump: string,
  layouts: StructLayouts,
  base: ReadonlyMap<string, number>,
) {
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
      const [type, rawOffset, count] = value.split(",");
      const offset = fieldBytes(rawOffset);
      const elements = count ? fieldBytes(count) : 1;
      if (offset === undefined || elements === undefined) continue;
      fieldInfo.set(key, { type, offset, count: elements || 1 });
    }
  }
  const missing: { name: string; fields: StructField[] }[] = [];
  function resolve(name: string, depth: number): number {
    if (layouts.has(name)) return structSize(name, layouts) ?? 0;
    const names = members.get(name);
    if (!names || depth > 8) return 0;
    // A recursive by-value reference cannot establish its own size.
    layouts.set(name, []);
    const fields = names.map((field) => {
      const info = fieldInfo.get(`${name}.${field}`);
      if (!info) return { name: field, type: "", offset: 0, size: 0 };
      const { type, offset, count } = info;
      const bytes = scalarBytes(type, base) ??
        resolve(
          type.replace(/\b(?:const|volatile|struct)\b/g, "").trim(),
          depth + 1,
        );
      return {
        name: field,
        type: count > 1 ? `${type}[${count}]` : type,
        offset,
        size: bytes * count,
      };
    });
    layouts.set(name, fields);
    missing.push({ name, fields });
    return structSize(name, layouts) ?? 0;
  }
  for (const name of members.keys()) resolve(name, 0);
  return missing;
}

/** Do not use a partial field list as the stride of an array of structs. */
export function structSize(
  name: string,
  layouts: StructLayouts,
): number | undefined {
  const fields = layouts.get(name);
  if (!fields?.length) return undefined;
  let bytes = 0;
  for (const field of fields) {
    if (!field.size || !Number.isSafeInteger(field.offset + field.size)) {
      return undefined;
    }
    bytes = Math.max(bytes, field.offset + field.size);
  }
  return bytes;
}

/** Named sizes belong to the metadata context that supplied these tables. */
export function namedTypeSizesFrom(
  base: ReadonlyMap<string, number> | undefined,
  layouts: StructLayouts,
  enums: unknown,
): ReadonlyMap<string, number> {
  const sizes = new Map(base);
  for (const name of layouts.keys()) {
    const bytes = structSize(name, layouts);
    if (!bytes) continue;
    sizes.set(name, bytes * 8);
    const tag = layouts.get(name)?.[0]?.union ? "union" : "struct";
    sizes.set(`${tag} ${name}`, bytes * 8);
  }
  if (enums && typeof enums === "object" && !Array.isArray(enums)) {
    for (const name of Object.keys(enums)) {
      sizes.set(name, 32);
      sizes.set(`enum ${name}`, 32);
    }
  }
  return sizes;
}
