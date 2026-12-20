import { TypeInfo } from "../ir/IR.ts";
import { type TypeInput, typeName, typeShape } from "../types/CTypeParser.ts";
import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";

/** Scalar source-signature spellings use Go's target word width, not C's int. */
export function goScalarType(
  name: string,
  pointerBits = 64,
): TypeInfo | undefined {
  if (name === "void") return new TypeInfo("void", 0);
  if (name === "bool") return TypeInfo.boolean();
  if (name === "byte") return TypeInfo.integer(8, false);
  if (name === "rune") return TypeInfo.integer(32);
  if (name === "int" || name === "uint" || name === "uintptr") {
    return TypeInfo.integer(pointerBits, name === "int");
  }
  const integer = /^(u?)int(8|16|32|64)$/.exec(name);
  if (integer) return TypeInfo.integer(Number(integer[2]), !integer[1]);
  if (name === "float32" || name === "float64") {
    return new TypeInfo(
      name === "float32" ? "float" : "double",
      Number(name.slice(5)),
    );
  }
  return undefined;
}

const KEYWORDS = new Set(
  "break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var true false nil"
    .split(" "),
);
export function goIdentifier(raw: string): string {
  let name = raw.replace(/[^\p{L}\p{N}_]/gu, "_") || "value";
  if (/^\p{N}/u.test(name)) name = "_" + name;
  return KEYWORDS.has(name) || name === "_" ? name + "_" : name;
}
export function goSymbolName(raw: string): string {
  return stripR2SymbolPrefix(raw).replace(/^_(?=[\w/]+\.)/, "");
}
const TYPES: Record<string, string> = {
  void: "",
  _Bool: "bool",
  int1_t: "bool",
  char: "int8",
  "signed char": "int8",
  "unsigned char": "uint8",
  int8_t: "int8",
  uint8_t: "uint8",
  short: "int16",
  "unsigned short": "uint16",
  int16_t: "int16",
  uint16_t: "uint16",
  "unsigned int": "uint",
  int32_t: "int32",
  uint32_t: "uint32",
  long: "int64",
  "long long": "int64",
  "unsigned long": "uint64",
  "unsigned long long": "uint64",
  int64_t: "int64",
  uint64_t: "uint64",
  intptr_t: "int",
  uintptr_t: "uintptr",
  size_t: "uintptr",
  ssize_t: "int",
  float: "float32",
  double: "float64",
};
export function goSourceType(raw?: TypeInput): string {
  const name = typeName(raw) || "int64";
  if (
    /^(?:bool|string|byte|rune|int|uint|uintptr|u?int(?:8|16|32|64)|float(?:32|64)|complex(?:64|128)|any|error)$/
      .test(name)
  ) return name;
  const channel = /^(chan<-|<-chan|chan) (.+)$/.exec(name);
  if (channel) return channel[1] + " " + goSourceType(channel[2]);
  const map = /^map\[([\w.*]+)\](.+)$/.exec(name);
  if (map) return `map[${goSourceType(map[1])}]${goSourceType(map[2])}`;
  if (name.startsWith("[]")) return "[]" + goSourceType(name.slice(2));
  const array = /^\[(\d+)\](.+)$/.exec(name);
  if (array) return `[${array[1]}]${goSourceType(array[2])}`;
  if (name.startsWith("*")) {
    return "*" + (goSourceType(name.slice(1)) || "byte");
  }
  if (/^(?:[\w-]+\/)*[\w]+\.[\w]+(?:\[.*\])?$/.test(name)) {
    return name.replace(/(?:[\w-]+\/)+([\w]+)\./g, "$1.");
  }
  const shape = typeShape(raw);
  if (!shape) return goIdentifier(name);
  let result = TYPES[shape.constFreeBase] ?? goIdentifier(shape.constFreeBase);
  if (shape.arraySuffix) result = shape.arraySuffix + result;
  return "*".repeat(shape.pointerDepth) +
    (shape.pointerDepth && !result ? "byte" : result);
}
/** JSON string escapes shared by Go, except JS's unsupported \u0000 form is already Go-compatible. */
export function goStringLiteral(value: string): string {
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(
    /\u2029/g,
    "\\u2029",
  );
}
