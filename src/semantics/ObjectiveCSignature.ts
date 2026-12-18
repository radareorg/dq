import { TypeInfo } from "../ir/IR.ts";

export interface ObjectiveCSignature {
  result: TypeInfo;
  parameters: { register: string; type: TypeInfo }[];
}

/** Scalar ARM64 method encodings. The decimal offsets describe a logical
 * frame, not register indices. Self and _cmd always occupy x0 and x1. */
export function objectiveCSignature(
  selector: string,
  encoding: string,
): ObjectiveCSignature | undefined {
  const fields: string[] = [];
  const token = /[rnNoORV]*(\^*(?:@"[^"]+"|@\?|[v@#:*cCsSiIlLqQBfd]))\d*/y;
  while (token.lastIndex < encoding.length) {
    const field = token.exec(encoding)?.[1];
    if (!field) return;
    fields.push(field);
  }
  if (
    fields[1] !== "@" || fields[2] !== ":" ||
    fields.length !== 3 + (selector.match(/:/g)?.length ?? 0)
  ) return;
  const result = scalar(fields[0]);
  const parameters = [];
  let integer = 2, floating = 0;
  for (const field of fields.slice(3)) {
    if (field === "v") return;
    const register = field === "d" || field === "f"
      ? (field === "d" ? "d" : "s") + floating++
      : "x" + integer++;
    // A stack argument needs an independent store proof.
    if (floating > 8 || integer > 8) return;
    parameters.push({ register, type: scalar(field) });
  }
  return { result, parameters };
}

function scalar(field: string): TypeInfo {
  if (field === "v") return new TypeInfo("void", 0);
  if (field === "B") return TypeInfo.boolean();
  if (field === "f" || field === "d") {
    return TypeInfo.float(field === "f" ? 32 : 64);
  }
  if (/^[@#:*^]/.test(field)) {
    return new TypeInfo(
      "void *",
      64,
      true,
      false,
      undefined,
      new TypeInfo("void", 0),
    );
  }
  const size = { c: 8, s: 16, i: 32, l: 32, q: 64 }[field.toLowerCase()]!;
  return TypeInfo.integer(size, field === field.toLowerCase());
}
