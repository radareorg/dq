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
export function formatCall(target?: string) {
  if (!target) return;
  const name = target.slice(target.lastIndexOf(".") + 1).replace(
    /^_(?=[a-z])/,
    "",
  );
  if (name === "scanf") return { index: 0, input: true };
  if (name === "fscanf" || name === "sscanf") return { index: 1, input: true };
  const index = printfFormatIndex.get(name);
  if (index !== undefined) return { index, input: false };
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

export enum FormatSlot {
  General,
  Int,
  Double,
  LongDouble,
}

export interface FormatArgument {
  slot: FormatSlot;
  integerType?: string;
  stringPointer?: boolean;
}

/** One entry per argument, including dynamic width and precision. An
 * unsupported directive invalidates sequential slot numbering. */
export function formatArguments(
  format: string,
  input = false,
): FormatArgument[] | undefined {
  const args: FormatArgument[] = [];
  const output =
    /%[-+ #0']*(\*|\d*)(?:\.(\*|\d*))?(hh|ll|[hljztL])?([diouxXfFeEgGaAcspn])/y;
  const scan =
    /%(\*)?\d*(?:hh|ll|[hljztL])?(?:[diouxXfFeEgGaAcspn]|\[\^?\]?[^\]]+\])/y;
  const spec = input ? scan : output;
  for (let i = format.indexOf("%"); i >= 0; i = format.indexOf("%", i)) {
    if (format[i + 1] === "%") {
      i += 2;
      continue;
    }
    spec.lastIndex = i;
    const match = spec.exec(format);
    if (!match) return;
    i = spec.lastIndex;
    // scanf takes pointers even for floating conversions. '*' suppresses
    // assignment entirely, so it consumes no argument.
    if (input) {
      if (!match[1]) args.push({ slot: FormatSlot.General });
      continue;
    }
    const [, width, precision, length, conversion] = match;
    if (width === "*") {
      args.push({ slot: FormatSlot.Int, integerType: "int" });
    }
    if (precision === "*") {
      args.push({ slot: FormatSlot.Int, integerType: "int" });
    }
    if (/[fFeEgGaA]/.test(conversion)) {
      args.push({
        slot: length === "L" ? FormatSlot.LongDouble : FormatSlot.Double,
      });
      continue;
    }
    if (conversion === "s" && !length) {
      args.push({ slot: FormatSlot.General, stringPointer: true });
      continue;
    }
    const pair = integerTypes[length ?? ""];
    const integerType = /[di]/.test(conversion)
      ? pair?.[0]
      : /[ouxX]/.test(conversion)
      ? pair?.[1]
      : conversion === "c" && !length
      ? "int"
      : undefined;
    const slot = integerType === "int" || integerType === "unsigned int"
      ? FormatSlot.Int
      : FormatSlot.General;
    args.push({ slot, integerType });
  }
  return args;
}
