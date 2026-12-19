import { parseCTypeShape, typeInfoFromCType } from "../types/CTypeParser.ts";
import { splitTopLevel } from "../utils/DelimitedText.ts";

export interface NativeSourcePrototype {
  name: string;
  ret: string;
  args: Array<{ name: string; type: string }>;
}

/** Parse only the prototype attached to this exact address/name by afij. */
export function nativeSourcePrototype(
  info: unknown,
  addr: number,
): NativeSourcePrototype | undefined {
  if (
    !info || typeof info !== "object" || !("addr" in info) ||
    info.addr !== addr ||
    !("name" in info) || typeof info.name !== "string" ||
    !("file" in info) || typeof info.file !== "string" || !info.file ||
    !("signature" in info) || typeof info.signature !== "string"
  ) return undefined;
  const name = info.name;
  const at = info.signature.indexOf(name);
  if (at < 1) return undefined;
  const ret = info.signature.slice(0, at).trim();
  // Complex return declarators, unknown types and malformed source names stay raw.
  if (!/^[\w :*&]+$/.test(ret) || !ret || name.includes(";")) return undefined;
  const suffix = info.signature.slice(at + name.length).trim();
  if (!suffix.startsWith("(") || !suffix.endsWith(");")) return undefined;
  const inner = suffix.slice(1, -2).trim();
  // Empty C lists do not establish a source arity.
  if (!inner) return undefined;
  const args: NativeSourcePrototype["args"] = [];
  for (const parameter of inner === "void" ? [] : splitTopLevel(inner)) {
    const trailingPointer = /^(.*?\(\s*[*^]\s*\)\s*\(.*\))\s+([A-Za-z_]\w*)$/
      .exec(parameter.trim());
    if (trailingPointer) {
      args.push({ name: trailingPointer[2], type: trailingPointer[1] });
      continue;
    }
    const pointer = /^(.*?)\(\s*([*^])\s*([A-Za-z_]\w*)\s*\)\s*(\(.*\))$/.exec(
      parameter.trim(),
    );
    if (pointer) {
      args.push({
        name: pointer[3],
        type: `${pointer[1].trim()} (${pointer[2]})${pointer[4]}`,
      });
      continue;
    }
    const simple = /^([\w :*&]+?)([A-Za-z_]\w*)$/.exec(parameter.trim());
    if (!simple || !simple[1].trim() || !/[\s*&]$/.test(simple[1])) {
      return undefined;
    }
    args.push({ name: simple[2], type: simple[1].trim() });
  }
  if (new Set(args.map((arg) => arg.name)).size !== args.length) {
    return undefined;
  }
  return { name, ret, args };
}

/** A source prototype can use register slots only when every value is proved GPR-sized. */
export function nativePrototypeGprTypes(
  prototype: NativeSourcePrototype,
  pointerBits: number,
  getAlias: (name: string) => string | undefined,
  getSize: (name: string) => number | undefined,
): boolean {
  if (pointerBits !== 32 && pointerBits !== 64) return false;
  const supported = (source: string, result = false): boolean => {
    let declaration = source;
    const seen = new Set<string>();
    while (true) {
      const name =
        /^(?:(?:const|volatile|restrict)\s+)*([A-Za-z_]\w*)(?:\s+(?:const|volatile|restrict))*$/
          .exec(declaration.trim())?.[1];
      if (!name) break;
      if (seen.has(name) || seen.size >= 8) return false;
      seen.add(name);
      const alias = getAlias(name);
      if (!alias) break;
      declaration = alias;
    }
    const type = typeInfoFromCType(declaration);
    if (!type || /[?\[\]]/.test(declaration)) return false;
    if (result && /[()]/.test(declaration)) return false;
    if (type.isPointer) return true;
    const shape = parseCTypeShape(declaration)?.scalar;
    if (!shape || shape.category === "floating") return false;
    if (shape.category === "void") return result;
    const size = getSize(declaration) ?? type.size;
    return size > 0 && size <= pointerBits;
  };
  return supported(prototype.ret, true) &&
    prototype.args.every((arg) => supported(arg.type));
}
