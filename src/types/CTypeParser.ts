import { TypeInfo } from "../ir/IR.ts";

export type CScalarCategory =
  | "void"
  | "boolean"
  | "character"
  | "integer"
  | "floating";

export interface CTypeShape {
  text: string;
  pointerless: string;
  rawBase: string;
  constFreeBase: string;
  catalogBase: string;
  unqualifiedBase: string;
  pointerDepth: number;
  arraySuffix?: string;
  constPointee: boolean;
  scalar?: { category: CScalarCategory; bits: number; unsigned?: boolean };
}

const SCALAR_WIDTHS = new Map<string, number>();
for (
  const [bits, spellings] of [
    [0, "void"],
    [8, "bool|_Bool|char|signed char|unsigned char|int8_t|uint8_t"],
    [16, "short|short int|unsigned short|unsigned short int|int16_t|uint16_t"],
    [32, "int|signed int|unsigned int|int32_t|uint32_t|float"],
    [
      64,
      "long|long int|long long|long long int|unsigned long|unsigned long int|unsigned long long|unsigned long long int|int64_t|uint64_t|ssize_t|size_t|ptrdiff_t|intptr_t|uintptr_t|uintmax_t|double|floating_point",
    ],
    [128, "long double"],
  ] as const
) {
  for (const name of spellings.split("|")) SCALAR_WIDTHS.set(name, bits);
}

export function parseCTypeShape(typeText: unknown): CTypeShape | undefined {
  if (typeof typeText !== "string") return undefined;
  const text = typeText.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  const pointerDepth = (text.match(/\*/g) || []).length;
  const pointerless = text.replace(/\*/g, "").trim();
  const array = pointerless.match(/^(.*)(\[[^\]]*\])$/);
  const rawBase = (array?.[1] ?? pointerless).trim();
  const constFreeBase = rawBase.replace(/\bconst\b/g, "").trim();
  const catalogBase = rawBase
    .replace(/\b(?:const|volatile|restrict|struct)\b/g, "")
    .replace(/\s+/g, " ").trim();
  const unqualifiedBase = rawBase
    .replace(/\b(?:const|volatile|restrict|struct|enum|signed|unsigned)\b/g, "")
    .replace(/\s+/g, " ").trim();
  const bits = array ? undefined : cScalarBits(constFreeBase);
  const category = bits === undefined
    ? undefined
    : constFreeBase === "void"
    ? "void"
    : /^(?:bool|_Bool)$/.test(constFreeBase)
    ? "boolean"
    : constFreeBase.includes("char")
    ? "character"
    : /(?:float|double)/.test(constFreeBase)
    ? "floating"
    : "integer";
  return {
    text,
    pointerless,
    rawBase,
    constFreeBase,
    catalogBase,
    unqualifiedBase,
    pointerDepth,
    ...(array ? { arraySuffix: array[2] } : {}),
    constPointee: /\bconst\b/.test(text.split("*", 1)[0]),
    ...(category
      ? {
        scalar: {
          category,
          bits: bits!,
          ...(/^unsigned\b|^u(?:int|short)|^(?:size_t|uintptr_t|uintmax_t)$/
              .test(
                constFreeBase,
              )
            ? { unsigned: true }
            : {}),
        },
      }
      : {}),
  };
}

/** Named sizes belong to the metadata context that supplied these tables. */
export function namedTypeSizesFrom(
  base: ReadonlyMap<string, number> | undefined,
  structs: unknown,
  enums: unknown,
): ReadonlyMap<string, number> {
  const sizes = new Map(base);
  for (const st of Array.isArray(structs) ? structs : []) {
    if (typeof st?.name !== "string" || !Array.isArray(st.fields)) continue;
    let bytes = 0;
    for (const field of st.fields) {
      const end = Number(field?.offset ?? 0) + Number(field?.size ?? 0);
      if (Number.isFinite(end)) bytes = Math.max(bytes, end);
    }
    if (bytes > 0) {
      sizes.set(st.name, bytes * 8);
      sizes.set(`struct ${st.name}`, bytes * 8);
    }
  }
  if (enums && typeof enums === "object" && !Array.isArray(enums)) {
    for (const name of Object.keys(enums)) {
      sizes.set(name, 32);
      sizes.set(`enum ${name}`, 32);
    }
  }
  return sizes;
}

/** Widths in the r2 type tables are in bits. Missing evidence stays unknown. */
export function cPointerBits(
  sizes: ReadonlyMap<string, number>,
): number | undefined {
  return sizes.get("void *") ?? sizes.get("char *");
}

export function cScalarBits(
  name: string,
  sizes?: ReadonlyMap<string, number>,
  pointerBits?: number,
): number | undefined {
  const exact = sizes?.get(name);
  if (exact !== undefined) return exact;
  const base = name.replace(/^signed /, "").replace(
    /^(short|(?:unsigned )?long(?: long)?) int$/,
    "$1",
  );
  if (sizes && (base === "long" || base === "unsigned long")) {
    return sizes.get(base) ?? sizes.get("long");
  }
  if (/^(?:s?size_t|ptrdiff_t|u?intptr_t)$/.test(base)) {
    return pointerBits ??
      (sizes ? cPointerBits(sizes) : SCALAR_WIDTHS.get(base));
  }
  return sizes?.get(base) ?? SCALAR_WIDTHS.get(base);
}

export function typeInfoFromCType(
  typeText: unknown,
  namedTypeSizes?: ReadonlyMap<string, number>,
  fallbackPointerBits?: number,
): TypeInfo | undefined {
  const shape = parseCTypeShape(typeText);
  if (!shape) return undefined;
  // Keep the standalone parser's historical default only without a target.
  const pointerBits = (namedTypeSizes && cPointerBits(namedTypeSizes)) ??
    fallbackPointerBits ?? (namedTypeSizes ? 0 : 64);
  const name = shape.constFreeBase + (shape.arraySuffix ?? "");
  let type = new TypeInfo(
    name || "void",
    cScalarBits(name, namedTypeSizes, pointerBits) ?? 0,
  );
  for (let i = 0; i < shape.pointerDepth; i++) {
    // Preserve r2's spelling ("char *", "char **").
    const spelling = type.name + (i ? "*" : " *");
    type = new TypeInfo(spelling, pointerBits, true, false, undefined, type);
  }
  return type;
}
