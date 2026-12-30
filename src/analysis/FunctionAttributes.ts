/** Function attributes reported by current radare2 afij/aflj JSON. */
export interface FunctionAttributes {
  readonly raw: string;
  /** Missing on older hosts and unclassified functions. */
  readonly origin?: "app" | "lib" | "sys" | "rt";
  readonly module?: string;
  readonly object?: string;
  readonly noreturn: boolean;
  readonly inline: boolean;
  readonly pure: boolean;
  readonly variadic: boolean;
  readonly thunk: boolean;
  readonly library: boolean;
  readonly static: boolean;
  readonly constructor: boolean;
  readonly destructor: boolean;
  readonly naked: boolean;
  readonly interrupt: boolean;
  readonly lineal: boolean;
  readonly recursive: boolean;
  readonly method: boolean;
}

export function functionAttributes(
  value: unknown = "",
  origin?: unknown,
  module?: unknown,
  object?: unknown,
): FunctionAttributes {
  const raw = typeof value === "string" ? value : "";
  return {
    raw,
    ...(origin === "app" || origin === "lib" || origin === "sys" ||
        origin === "rt"
      ? { origin }
      : {}),
    ...(typeof module === "string" && module ? { module } : {}),
    ...(typeof object === "string" && object ? { object } : {}),
    noreturn: raw.includes("N"),
    inline: raw.includes("I"),
    pure: raw.includes("P"),
    variadic: raw.includes("V"),
    thunk: raw.includes("T"),
    library: raw.includes("L"),
    static: raw.includes("S"),
    constructor: raw.includes("C"),
    destructor: raw.includes("D"),
    naked: raw.includes("K"),
    interrupt: raw.includes("Q"),
    lineal: raw.includes("E"),
    recursive: raw.includes("R"),
    method: raw.includes("M"),
  };
}

/** Letters accepted by afia+ and afia=. */
export function writableAttributes(raw: string) {
  return [...new Set(raw)].filter((letter) => "NITLSCDKQ".includes(letter))
    .sort().join("");
}

export const NO_FUNCTION_ATTRIBUTES = functionAttributes();

/** r2 uses both name and type spellings for the unnamed argument sentinel. */
export function isVariadicParameter(arg: unknown): boolean {
  if (!arg || typeof arg !== "object") return arg === "...";
  if ("name" in arg && arg.name === "...") return true;
  if (!("type" in arg)) return false;
  const { type } = arg;
  return type === "..." ||
    (typeof type === "object" && type !== null && "name" in type &&
      type.name === "...");
}
