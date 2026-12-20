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

// Only syntax is shared between binaries. Bound retention of user-provided names.
const spellings = new Map<string, CTypeShape>();

export function parseCTypeShape(typeText: unknown): CTypeShape | undefined {
  if (typeof typeText !== "string") return undefined;
  const cached = spellings.get(typeText);
  if (cached) return cached;
  const shape = parseSpelling(typeText);
  if (shape) {
    if (shape.scalar) Object.freeze(shape.scalar);
    if (spellings.size >= 512) spellings.clear();
    spellings.set(typeText, Object.freeze(shape));
  }
  return shape;
}

function parseSpelling(typeText: string): CTypeShape | undefined {
  const text = typeText.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  const pointerDepth = (text.match(/\*/g) || []).length;
  const pointerless = text.replace(/\*/g, "").trim();
  const array = pointerless.match(/^(.*)(\[[^\]]*\])$/);
  const rawBase = (array?.[1] ?? pointerless).trim();
  const constFreeBase = rawBase.replace(/\bconst\b/g, "").trim();
  const catalogBase = rawBase
    .replace(/\b(?:const|volatile|restrict|struct|union)\b/g, "")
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

// Keep original qualifiers with the value even when its display name is
// canonicalized. A weak key also works for frozen types and recursive graphs.
const shapes = new WeakMap<TypeInfo, { name: string; shape: CTypeShape }>();

/** Language adapters also receive raw descriptors from their runtimes. */
export type TypeInput = TypeInfo | string;

export function typeName(type?: TypeInput): string {
  return (typeof type === "string" ? type : type?.name)?.trim() ?? "";
}

export function typeShape(type?: TypeInput): CTypeShape | undefined {
  if (typeof type === "string") return parseCTypeShape(type);
  if (!type) return;
  const cached = shapes.get(type);
  const shape = cached && cached.name === type.name
    ? cached.shape
    : parseCTypeShape(type.name);
  if (!shape) return;
  // Width and signedness can be refined after parsing. A pointer's size
  // describes its storage, never the scalar it points to.
  const scalar = shape.scalar;
  if (!scalar || shape.pointerDepth || type.isPointer || type.isArray) {
    return shape;
  }
  const bits = type.size || scalar.bits;
  const unsigned = type.signed === undefined ? scalar.unsigned : !type.signed;
  if (bits === scalar.bits && unsigned === scalar.unsigned) return shape;
  return { ...shape, scalar: { ...scalar, bits, unsigned } };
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
  const name = shape.constFreeBase;
  const type = new TypeInfo(
    name || "void",
    cScalarBits(name, namedTypeSizes, pointerBits) ?? 0,
  );
  return applyCDeclarator(type, shape, pointerBits);
}

/** Apply pointer layers before the outer array in declarations like char *[3]. */
export function applyCDeclarator(
  type: TypeInfo,
  shape: CTypeShape,
  pointerBits: number,
  spelling = type.name,
): TypeInfo {
  // The target may override a scalar width or leave it unknown. Never
  // substitute the standalone parser's host-independent default in that case.
  const scalar = shape.scalar;
  const resolved = scalar && type.size !== scalar.bits
    ? Object.freeze({
      ...shape,
      scalar: type.size
        ? Object.freeze({ ...scalar, bits: type.size })
        : undefined,
    })
    : shape;
  for (let i = 0; i < shape.pointerDepth; i++) {
    // Preserve r2's spelling ("char *", "char **").
    spelling += i ? "*" : " *";
    type = TypeInfo.pointer(type, pointerBits, spelling);
  }
  if (shape.arraySuffix) {
    const count = /^\[\s*(\d*)\s*\]$/.exec(shape.arraySuffix)?.[1];
    if (
      count === undefined || !Number.isSafeInteger(Number(count)) ||
      /[()]/.test(shape.rawBase)
    ) {
      return new TypeInfo(shape.text, 0);
    }
    type = TypeInfo.array(type, count ? Number(count) : undefined);
  }
  shapes.set(type, { name: type.name, shape: resolved });
  return type;
}

/** Decode external signature records once, preserving resolver-owned values. */
export function signatureType(
  type: unknown,
  pointerBits: number,
  resolve?: (name: string) => TypeInfo | undefined,
): TypeInfo | undefined {
  if (type instanceof TypeInfo) return type;
  const record = type && typeof type === "object" && "name" in type
    ? type
    : undefined;
  const name = record?.name ?? type;
  if (typeof name !== "string") return;
  // Counting stars would turn long (*)(long) into long ()(long) *.
  const parsed = /\(\s*[*^]+\s*\)\s*\(/.test(name)
    ? new TypeInfo(name.trim(), pointerBits, true)
    : resolve?.(name) ?? typeInfoFromCType(name, undefined, pointerBits);
  if (!parsed || !record) return parsed;
  const result = Object.assign(new TypeInfo(parsed.name, parsed.size), parsed);
  const shape = shapes.get(parsed);
  if (shape) shapes.set(result, shape);
  if (
    "size" in record && typeof record.size === "number" &&
    Number.isSafeInteger(record.size) && record.size > 0
  ) result.size = record.size;
  if ("signed" in record && typeof record.signed === "boolean") {
    result.signed = record.signed;
  }
  if ("isPointer" in record && record.isPointer === true) {
    result.isPointer = true;
  }
  if ("isArray" in record && record.isArray === true) result.isArray = true;
  return result;
}

const NO_SIZES: ReadonlyMap<string, number> = new Map();

/** A byte stride needs a complete, byte-aligned target width. */
export function scalarBytes(
  type: string,
  sizes: ReadonlyMap<string, number> = NO_SIZES,
): number | undefined {
  const bare = type.replace(/\b(?:const|volatile|restrict)\b/g, "").replace(
    /\s+/g,
    " ",
  ).trim();
  const bits = bare.includes("*")
    ? cPointerBits(sizes)
    : cScalarBits(bare, sizes);
  return bits && Number.isSafeInteger(bits) && bits > 0 && bits % 8 === 0
    ? bits / 8
    : undefined;
}
