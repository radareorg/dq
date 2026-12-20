import { proveValaBindings } from "./ValaVapi.ts";
/** Explicit GIR binding facts. Native C parameter names are not method evidence. */
export interface ValaMethodBinding {
  cIdentifier: string;
  owner: string;
  ownerCType: string;
  member: string;
  instanceIndex: number;
  parameters: Array<{ name: string; cType: string; type: string }>;
  returnType: string;
}
export type ValaType = string | { name: string } | undefined;
export function valaTypeName(type: ValaType): string {
  return (typeof type === "string" ? type : type?.name ?? "void").trim();
}

export interface ValaBindings {
  methods: ReadonlyMap<string, ValaMethodBinding>;
  objectTypes: ReadonlyMap<string, string>;
}
interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}
const identifier = /^[A-Za-z_]\w*$/;
const qualified = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;

function entity(text: string): string {
  return text.replace(
    /&(?:amp|lt|gt|quot|apos);/g,
    (
      value,
    ) => ({
      "&amp;": "&",
      "&lt;": "<",
      "&gt;": ">",
      "&quot;": '"',
      "&apos;": "'",
    }[value]!),
  );
}
/** Small non-expanding XML reader: unknown entities, DTDs and malformed trees reject. */
function xmlTree(xml: string): XmlNode | undefined {
  if (xml.length > 16_000_000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) {
    return undefined;
  }
  const root: XmlNode = { name: "root", attrs: {}, children: [] };
  const stack = [root];
  let cursor = 0, count = 0;
  while (cursor < xml.length) {
    const at = xml.indexOf("<", cursor);
    if (at < 0) break;
    if (xml.startsWith("<!--", at) || xml.startsWith("<?", at)) {
      const comment = xml.startsWith("<!--", at);
      const end = xml.indexOf(comment ? "-->" : "?>", at + 2);
      if (end < 0) return undefined;
      cursor = end + (comment ? 3 : 2);
      continue;
    }
    let end = at + 1, quote = "";
    for (; end < xml.length; end++) {
      const character = xml[end];
      if (quote) { if (character === quote) quote = ""; }
      else if (character === '"' || character === "'") quote = character;
      else if (character === ">") break;
    }
    if (end === xml.length || quote) return undefined;
    const tag = xml.slice(at + 1, end).trim();
    cursor = end + 1;
    if (tag.startsWith("/")) {
      if (stack.length === 1 || stack.pop()!.name !== tag.slice(1).trim()) {
        return undefined;
      }
      continue;
    }
    const match = /^([\w:.-]+)([\s\S]*?)(\/?)$/.exec(tag);
    if (!match || ++count > 250000 || stack.length > 64) return undefined;
    const attrs: Record<string, string> = {};
    let rest = match[2];
    while (rest.trim()) {
      const attribute = /^\s+([\w:.-]+)\s*=\s*(["'])([\s\S]*?)\2/.exec(rest);
      if (
        !attribute ||
        Object.prototype.hasOwnProperty.call(attrs, attribute[1]) ||
        /&(?!(?:amp|lt|gt|quot|apos);)/.test(attribute[3])
      ) return undefined;
      attrs[attribute[1]] = entity(attribute[3]);
      rest = rest.slice(attribute[0].length);
    }
    const node = { name: match[1], attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!match[3]) stack.push(node);
  }
  return stack.length === 1 && root.children.length === 1
    ? root.children[0]
    : undefined;
}
const child = (node: XmlNode, name: string) =>
  node.children.find((item) => item.name === name);
const SCALARS: Record<string, string> = {
  none: "void",
  gboolean: "bool",
  gint: "int",
  guint: "uint",
  gint8: "int8",
  guint8: "uint8",
  gint16: "int16",
  guint16: "uint16",
  gint32: "int32",
  guint32: "uint32",
  gint64: "int64",
  guint64: "uint64",
  glong: "long",
  gulong: "ulong",
  gsize: "size_t",
  gssize: "ssize_t",
  gfloat: "float",
  gdouble: "double",
  utf8: "string",
};
// C aliases extend the GIR vocabulary only for native type spellings.
const NATIVE_TYPES: Record<string, string> = {
  ...SCALARS,
  _Bool: "bool",
  gchar: "char",
  guchar: "uchar",
  int8_t: "int8",
  uint8_t: "uint8",
  int16_t: "int16",
  uint16_t: "uint16",
  int32_t: "int32",
  uint32_t: "uint32",
  int64_t: "int64",
  uint64_t: "uint64",
  "unsigned int": "uint",
  "unsigned long": "ulong",
  "unsigned char": "uchar",
  gpointer: "void*",
  gconstpointer: "void*",
};
export function valaBuiltinTypeName(name: string): string {
  return typeof NATIVE_TYPES[name] === "string" ? NATIVE_TYPES[name] : name;
}
export function valaCTypeIdentity(type: string): string {
  return type.replace(/\b(?:const|volatile|struct)\b/g, "").replace(/\s/g, "");
}
export function valaBindingsFromGir(xml: string, vapi?: string): ValaBindings {
  const methods = new Map<string, ValaMethodBinding>();
  const objectTypes = new Map<string, string>();
  const empty = { methods, objectTypes };
  const repository = xmlTree(xml);
  if (
    repository?.name !== "repository" ||
    repository.attrs.xmlns !== "http://www.gtk.org/introspection/core/1.0" ||
    repository.attrs["xmlns:c"] !== "http://www.gtk.org/introspection/c/1.0"
  ) return empty;
  const namespaces = repository.children.filter((node) =>
    node.name === "namespace"
  );
  const ambiguousObjects = new Set<string>();
  for (const namespace of namespaces) {
    if (!identifier.test(namespace.attrs.name ?? "")) continue;
    for (
      const owner of namespace.children.filter((node) => node.name === "class")
    ) {
      if (
        !identifier.test(owner.attrs.name ?? "") ||
        !identifier.test(owner.attrs["c:type"] ?? "")
      ) continue;
      const key = owner.attrs["c:type"] + "*";
      if (objectTypes.has(key) || ambiguousObjects.has(key)) {
        objectTypes.delete(key);
        ambiguousObjects.add(key);
      } else {objectTypes.set(
          key,
          `${namespace.attrs.name}.${owner.attrs.name}`,
        );}
    }
  }
  const ambiguous = new Set<string>();
  const sourceType = (node: XmlNode): string | undefined => {
    const type = child(node, "type");
    if (
      !type || node.attrs.direction && node.attrs.direction !== "in" ||
      ["closure", "destroy", "scope"].some((key) => key in node.attrs)
    ) return undefined;
    const name = type.attrs.name;
    // GIR's logical type and native declaration must agree. These aliases
    // describe the same GLib ABI type; arbitrary casts are not binding facts.
    const nativeAliases: Record<string, string[]> = {
      none: ["void"],
      gboolean: ["gboolean", "int"],
      gint: ["gint", "int"],
      guint: ["guint", "unsignedint"],
      gint8: ["gint8", "signedchar"],
      guint8: ["guint8", "unsignedchar"],
      gint16: ["gint16", "short"],
      guint16: ["guint16", "unsignedshort"],
      gint32: ["gint32", "int"],
      guint32: ["guint32", "unsignedint"],
      gint64: ["gint64", "int64_t", "longlong"],
      guint64: ["guint64", "uint64_t", "unsignedlonglong"],
      glong: ["glong", "long"],
      gulong: ["gulong", "unsignedlong"],
      gsize: ["gsize", "size_t"],
      gssize: ["gssize", "ssize_t"],
      gfloat: ["gfloat", "float"],
      gdouble: ["gdouble", "double"],
      utf8: ["gchar*", "char*"],
    };
    const aliases = nativeAliases[name];
    if (
      Array.isArray(aliases) &&
      !aliases.includes(valaCTypeIdentity(type.attrs["c:type"] ?? ""))
    ) {
      return undefined;
    }
    const object = objectTypes.get(
      valaCTypeIdentity(type.attrs["c:type"] ?? ""),
    );
    const value = typeof SCALARS[name] === "string" ? SCALARS[name] : object;
    return value
      ? value +
        (node.attrs.nullable === "1" && (value === "string" || object)
          ? "?"
          : "")
      : undefined;
  };
  for (const namespace of namespaces) {
    for (
      const owner of namespace.children.filter((node) => node.name === "class")
    ) {
      const cType = owner.attrs["c:type"];
      const ownerName = objectTypes.get(cType + "*");
      if (!ownerName) continue;
      for (
        const method of owner.children.filter((node) => node.name === "method")
      ) {
        const symbol = method.attrs["c:identifier"], member = method.attrs.name;
        if (
          !identifier.test(symbol ?? "") || !identifier.test(member ?? "") ||
          method.attrs.throws === "1" || method.attrs.introspectable === "0" ||
          "shadowed-by" in method.attrs || "moved-to" in method.attrs
        ) continue;
        const parameters = child(method, "parameters")?.children ?? [];
        const instances = parameters.filter((node) =>
          node.name === "instance-parameter"
        );
        const instanceType = instances[0] && child(instances[0], "type");
        const instanceNative = valaCTypeIdentity(
          instanceType?.attrs["c:type"] ?? "",
        );
        const instanceLogical = instanceType?.attrs.name;
        if (
          instances.length !== 1 || parameters.indexOf(instances[0]) !== 0 ||
          (instanceNative !== cType + "*" && !(
            ["gpointer", "gconstpointer", "void*"].includes(instanceNative) &&
            [owner.attrs.name, `${namespace.attrs.name}.${owner.attrs.name}`]
              .includes(instanceLogical ?? "")
          ))
        ) continue;
        if (
          parameters.some((node) =>
            !["parameter", "instance-parameter"].includes(node.name) ||
            node.attrs["transfer-ownership"] !== "none"
          )
        ) continue;
        const args = parameters.slice(1).map((node) => ({
          name: node.attrs.name,
          cType: child(node, "type")?.attrs["c:type"] ?? "",
          type: sourceType(node),
        }));
        const returns = child(method, "return-value");
        const result = returns && sourceType(returns);
        // Owned/reference results require a separate ownership model.
        if (
          !result || result.replace(/\?$/, "") === "string" ||
          qualified.test(result.replace(/\?$/, "")) && result.includes(".") ||
          args.some((arg) => !identifier.test(arg.name ?? "") || !arg.type)
        ) continue;
        if (methods.has(symbol) || ambiguous.has(symbol)) {
          methods.delete(symbol);
          ambiguous.add(symbol);
          continue;
        }
        methods.set(symbol, {
          cIdentifier: symbol,
          owner: ownerName,
          ownerCType: cType,
          member,
          instanceIndex: 0,
          parameters: args as ValaMethodBinding["parameters"],
          returnType: result,
        });
      }
    }
  }
  return vapi
    ? proveValaBindings({ methods, objectTypes }, vapi)
    : { methods: new Map(), objectTypes: new Map() };
}

/** Use r2.call to read this explicit input, never shell/command substitutions. */
export function safeValaGirPath(path: string): boolean {
  return path.length > 0 && path.length < 4096 &&
    /^[A-Za-z0-9_./-]+\.gir$/.test(path) && !path.startsWith("-");
}

export function safeValaVapiPath(path: string): boolean {
  return path.length > 0 && path.length < 4096 &&
    /^[A-Za-z0-9_./-]+\.vapi$/.test(path) && !path.startsWith("-");
}
