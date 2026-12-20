import { type TypeInput, typeName, typeShape } from "../types/CTypeParser.ts";
import { stripR2SymbolPrefix } from "../utils/SymbolName.ts";
import { TypeInfo } from "../ir/IR.ts";

/** Scalar DWARF spellings; aggregate Rust ABI layouts need separate proof. */
export function rustScalarType(
  type: string,
  pointerBits = 64,
): TypeInfo | undefined {
  if (type === "()" || type === "void") return new TypeInfo("void", 0);
  if (type === "bool") return new TypeInfo("bool", 8);
  if (type === "char") return TypeInfo.integer(32, false);
  const integer = /^([iu])(8|16|32|64|128|size)$/.exec(type);
  if (integer) {
    return TypeInfo.integer(
      integer[2] === "size" ? pointerBits : Number(integer[2]),
      integer[1] === "i",
    );
  }
  return undefined;
}

const KEYWORDS = new Set(
  "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while abstract become box do final gen macro override priv typeof unsized virtual yield try"
    .split(" "),
);

export function rustIdentifier(raw: string): string {
  let name = stripR2SymbolPrefix(raw).replace(/[^A-Za-z0-9_]/g, "_");
  if (!name) name = "value";
  if (/^[0-9]/.test(name)) name = "_" + name;
  return KEYWORDS.has(name) ? name + "_" : name;
}

export function rustSymbolName(raw: string): string {
  return stripR2SymbolPrefix(raw).replace(/::h[0-9a-f]{16}$/, "");
}

const TYPES: Record<string, string> = {
  void: "()",
  Void: "()",
  bool: "bool",
  _Bool: "bool",
  int1_t: "bool",
  char: "i8",
  "signed char": "i8",
  "unsigned char": "u8",
  int8_t: "i8",
  uint8_t: "u8",
  short: "i16",
  int16_t: "i16",
  uint16_t: "u16",
  int: "i32",
  "unsigned int": "u32",
  int32_t: "i32",
  uint32_t: "u32",
  long: "i64",
  "long long": "i64",
  "unsigned long": "u64",
  "unsigned long long": "u64",
  int64_t: "i64",
  uint64_t: "u64",
  int128_t: "i128",
  uint128_t: "u128",
  intptr_t: "isize",
  uintptr_t: "usize",
  size_t: "usize",
  ssize_t: "isize",
  float: "f32",
  double: "f64",
};

/** DWARF can include the private module containing the public NonZero type. */
export function rustNonZeroOption(name: string): string | undefined {
  return /^Option<core::num::(?:nonzero::)?NonZero<([iu](?:32|64))>>$/.exec(
    name,
  )?.[1];
}

export function rustSourceType(type?: TypeInput): string {
  const name = typeName(type) || "i64";
  if (
    /^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64)|bool|char|str|String|\(\)|!)$/
      .test(name)
  ) return name;
  // Only accept complete built-in forms. Never paste arbitrary debug text into source.
  const nonzero = rustNonZeroOption(name);
  if (nonzero) return `Option<core::num::NonZero<${nonzero}>>`;
  if (/^\([iu](?:32|64), bool\)$/.test(name)) return name;
  if (
    /^(?:Option<&?[iu](?:8|16|32|64|size)>|Result<[iu](?:32|64), [iu](?:32|64)>|\[[iu](?:8|16|32|64|size)\])$/
      .test(name)
  ) return name;
  if (name.startsWith("&")) return "&" + rustSourceType(name.slice(1));
  const shape = typeShape(type);
  if (!shape) return "i64";
  let result = TYPES[shape.constFreeBase] ??
    rustIdentifier(shape.constFreeBase);
  if (shape.arraySuffix) {
    const count = /^\[(\d+)\]$/.exec(shape.arraySuffix)?.[1];
    result = count ? `[${result}; ${count}]` : `[${result}]`;
  }
  for (let i = 0; i < shape.pointerDepth; i++) {
    result = `*${i === 0 && shape.constPointee ? "const" : "mut"} ${
      result === "()" ? "core::ffi::c_void" : result
    }`;
  }
  return result;
}

export function rustStringLiteral(value: string): string {
  let text = '"';
  for (const char of value) {
    const cp = char.codePointAt(0)!;
    text += char === '"'
      ? '\\"'
      : char === "\\"
      ? "\\\\"
      : char === "\n"
      ? "\\n"
      : char === "\r"
      ? "\\r"
      : char === "\t"
      ? "\\t"
      : cp < 0x20 || cp === 0x7f
      ? `\\u{${cp.toString(16)}}`
      : char;
  }
  return text + '"';
}
