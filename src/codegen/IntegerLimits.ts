import type { ConstExpr } from "../ast/HighLevelAST.ts";
import { exactInteger } from "../ir/ConstantFolding.ts";

/** Match the exact mathematical value. Do not truncate a wider constant,
 * reinterpret signed -1, or turn ordinary unsigned zero into a type name. */
export function integerLimit(n: ConstExpr, bits: number, unsigned: boolean) {
  if (
    typeof n.value === "string" || n.integerFormat || n.literalKind ||
    n.address || n.typeInfo?.isPointer || n.typeInfo?.isArray ||
    n.asciiComment !== undefined || n.doubleValue !== undefined ||
    (n.value > -128 && n.value < 127) || ![8, 16, 32, 64, 128].includes(bits)
  ) return;
  const value = exactInteger(n.value);
  const end = 1n << BigInt(unsigned ? bits : bits - 1);
  if (value === end - 1n) return "MAX";
  if (!unsigned && value === -end) return "MIN";
}

// These spellings are the renderer's resolved source types. Widths of
// platform-sized integers must come from the target.
const widths = new Map([
  ["byte", 8],
  ["short", 16],
  ["int", 32],
  ["long", 64],
]);
const fixedWidths = {
  swift: /^U?Int(8|16|32|64)$/,
  rust: /^[iu](8|16|32|64|128)$/,
  go: /^u?int(8|16|32|64)$/,
};
export function namedIntegerLimit(
  n: ConstExpr,
  type: string,
  language: keyof typeof fixedWidths | "jvm" | "csharp",
) {
  if (
    (!n.typeInfo && !n.javaType) || typeof n.value === "string" ||
    n.value > -128 && n.value < 127
  ) return;
  let bits: number | undefined;
  if (language === "jvm" || language === "csharp") {
    bits = widths.get(type.toLowerCase().replace(/^u|^s(?=byte$)/, ""));
  } else {
    const fixed = fixedWidths[language].exec(type);
    if (fixed) bits = Number(fixed[1]);
    else if (
      language === "swift" && /^U?Int$/.test(type) ||
      language === "rust" && /^[iu]size$/.test(type)
    ) bits = n.typeInfo?.size;
  }
  if (!bits) return;
  const limit = integerLimit(
    n,
    bits,
    /^[Uu]/.test(type) || language === "csharp" && type === "byte",
  );
  if (!limit) return;
  switch (language) {
    case "go":
      return "math." + (limit === "MAX" ? "Max" : "Min") +
        (type.startsWith("u") ? "Uint" : "Int") + bits;
    case "swift":
      return type + "." + limit.toLowerCase();
    case "rust":
      return type + "::" + limit;
    case "csharp":
      return type + (limit === "MAX" ? ".MaxValue" : ".MinValue");
    case "jvm": {
      const owner = type === "int"
        ? "Integer"
        : type[0].toUpperCase() + type.slice(1);
      return owner + "." + limit + "_VALUE";
    }
  }
}
