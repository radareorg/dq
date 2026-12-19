/** Position of the format in direct printf-family calls, including glibc fortify. */
export const printfFormatIndex: ReadonlyMap<string, number> = new Map([
  ["printf", 0],
  ["fprintf", 1],
  ["sprintf", 1],
  ["snprintf", 2],
  ["__printf_chk", 1],
  ["__fprintf_chk", 2],
  ["__sprintf_chk", 3],
  ["__snprintf_chk", 4],
]);

/** The format is the last fixed argument. Keep fortified double underscores. */
export function formatArgumentIndex(target?: string): number | undefined {
  if (!target) return;
  const name = target.slice(target.lastIndexOf(".") + 1).replace(
    /^_(?=[a-z])/,
    "",
  );
  if (name === "scanf") return 0;
  if (name === "fscanf" || name === "sscanf") return 1;
  return printfFormatIndex.get(name);
}

// Each pair gives the signed and unsigned spellings for a length modifier.
const integerTypes: Record<string, [string | undefined, string]> = {
  "": ["int", "unsigned int"],
  hh: ["signed char", "unsigned char"],
  h: ["short", "unsigned short"],
  l: ["long", "unsigned long"],
  ll: ["long long", "unsigned long long"],
  j: ["intmax_t", "uintmax_t"],
  z: [undefined, "size_t"],
};

/** Integer types required at the ellipsis. Keep a slot for other conversions
 * so a later integer cast cannot land on a string or floating-point argument. */
export function printfIntegerTypes(format: string): (string | undefined)[] {
  const types: (string | undefined)[] = [];
  const spec =
    /%[-+ #0']*(\*|\d*)(?:\.(\*|\d*))?(hh|ll|[hljztL])?([diouxXfFeEgGaAcspn])/y;
  for (let i = format.indexOf("%"); i >= 0; i = format.indexOf("%", i)) {
    if (format[i + 1] === "%") {
      i += 2;
      continue;
    }
    spec.lastIndex = i;
    const match = spec.exec(format);
    // Unknown or positional directives invalidate sequential argument numbering.
    if (!match) return [];
    i = spec.lastIndex;
    const [, width, precision, length, conversion] = match;
    if (width === "*") types.push("int");
    if (precision === "*") types.push("int");
    const pair = integerTypes[length ?? ""];
    if (/[di]/.test(conversion)) types.push(pair?.[0]);
    else if (/[ouxX]/.test(conversion)) types.push(pair?.[1]);
    else if (conversion === "c" && !length) types.push("int");
    else types.push(undefined);
  }
  return types;
}
