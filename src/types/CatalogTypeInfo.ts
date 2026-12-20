import { TypeInfo } from "../ir/IR.ts";
import { parseCTypeShape, typeInfoFromCType } from "./CTypeParser.ts";

export interface TypeCatalog {
  references: ReadonlySet<string>;
  scalars: ReadonlyMap<string, number>;
  abiScalars?: ReadonlySet<string>;
  pointeeName: (name: string) => string;
  constOnly?: boolean;
  normalizeBits?: (bits: number) => number;
}

export function normalizePointerBits(pointerBits: number): number {
  return Number.isInteger(pointerBits) && pointerBits > 0 &&
      pointerBits % 8 === 0
    ? pointerBits
    : 64;
}

export function catalogTypeInfo(
  type: unknown,
  pointerBits: number,
  catalog: TypeCatalog,
  namedTypeSizes?: ReadonlyMap<string, number>,
): TypeInfo | undefined {
  const shape = parseCTypeShape(type);
  if (!shape || shape.text === "...") return undefined;
  const abiBits = catalog.normalizeBits?.(pointerBits) ??
    normalizePointerBits(pointerBits);
  const base = catalog.constOnly ? shape.constFreeBase : shape.catalogBase;
  let parsed: TypeInfo;
  if (catalog.references.has(base)) {
    parsed = new TypeInfo(
      base,
      abiBits,
      true,
      false,
      undefined,
      new TypeInfo(catalog.pointeeName(base), 0),
    );
  } else if (catalog.abiScalars?.has(base)) {
    parsed = new TypeInfo(base, abiBits);
  } else {
    const bits = catalog.scalars.get(base);
    parsed = bits === undefined
      ? typeInfoFromCType(base, namedTypeSizes, abiBits) ??
        new TypeInfo(base, 0)
      : new TypeInfo(base, bits);
  }
  if (!shape.pointerDepth) return parsed;
  let spelling = shape.pointerless;
  for (let depth = 0; depth < shape.pointerDepth; depth++) {
    spelling += depth ? "*" : " *";
    parsed = new TypeInfo(spelling, abiBits, true, false, undefined, parsed);
  }
  return parsed;
}
