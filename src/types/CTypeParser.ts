import { TypeInfo } from "../ir/IR.ts";

// Named-type sizes resolved from the r2 type DB (`tj` base types plus struct/
// enum sizes from `tsj`/`tej`). Seeded once per session by the IR builder.
// Names that are neither well-known C scalars nor present here stay opaque
// (size 0 = unknown) instead of being guessed as a 32-bit scalar.
let namedTypeSizes: ReadonlyMap<string, number> | undefined;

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

const SCALAR_WIDTHS: readonly [number, string][] = [
  [0, "void"],
  [8, "bool|_Bool|char|signed char|unsigned char|int8_t|uint8_t"],
  [16, "short|short int|unsigned short|unsigned short int|int16_t|uint16_t"],
  [32, "int|signed int|unsigned int|int32_t|uint32_t|float"],
  [
    64,
    "long|long int|long long|long long int|unsigned long|unsigned long int|unsigned long long|unsigned long long int|int64_t|uint64_t|ssize_t|size_t|ptrdiff_t|uintptr_t|uintmax_t|double|floating_point",
  ],
  [128, "long double"],
];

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
  const bits = array ? undefined : wellKnownScalarSize(constFreeBase);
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

export function setNamedTypeSizes(
  sizes: ReadonlyMap<string, number> | undefined,
): void {
  namedTypeSizes = sizes;
}

export function typeInfoFromCType(typeText: unknown): TypeInfo | undefined {
  const shape = parseCTypeShape(typeText);
  if (!shape) return undefined;
  let type = scalarTypeInfo(shape.pointerless);
  for (let i = 0; i < shape.pointerDepth; i++) type = pointerType(type);
  return type;
}

function pointerType(to: TypeInfo): TypeInfo {
  // Spell pointers the way r2 does ("char *", "char **").
  const name = to.isPointer ? to.name + "*" : to.name + " *";
  return new TypeInfo(name, 64, true, false, undefined, to);
}

/** Bit size for well-known C scalar spellings; undefined when not a scalar. */
function wellKnownScalarSize(text: string): number | undefined {
  return SCALAR_WIDTHS.find(([, names]) => names.split("|").includes(text))
    ?.[0];
}

function scalarTypeInfo(typeText: string): TypeInfo {
  const text = typeText.replace(/\bconst\b/g, "").trim();
  if (!text) return new TypeInfo("void", 0);

  const size = wellKnownScalarSize(text) ?? namedTypeSizes?.get(text);
  // Unknown name: keep it as a named opaque type with unknown size rather
  // than silently inventing an int32.
  return new TypeInfo(text, size ?? 0);
}
