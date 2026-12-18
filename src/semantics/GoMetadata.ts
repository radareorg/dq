import { inflateZlib } from "../utils/Inflate.ts";

/** internal/abi.Kind values stored in Go type descriptors and DWARF attributes. */
export enum GoKind {
  Invalid,
  Bool,
  Int,
  Int8,
  Int16,
  Int32,
  Int64,
  Uint,
  Uint8,
  Uint16,
  Uint32,
  Uint64,
  Uintptr,
  Float32,
  Float64,
  Complex64,
  Complex128,
  Array,
  Chan,
  Func,
  Interface,
  Map,
  Pointer,
  Slice,
  String,
  Struct,
  UnsafePointer,
}

export interface GoType {
  name: string;
  size: number;
  kind: GoKind;
  runtimeAddress?: number;
  element?: GoType;
  key?: GoType;
  fields?: Array<{ name: string; offset: number; type: GoType }>;
}
export interface GoSignature {
  name: string;
  parameters: Array<{ name: string; type: GoType }>;
  results: GoType[];
}
export interface GoMetadata {
  functions: Map<number, GoSignature>;
  types: Map<number, GoType>;
}

/** GNU .zdebug sections use a big-endian uncompressed length and a zlib stream. */
export function goDebugSection(bytes: Uint8Array): Uint8Array {
  if (
    bytes.length >= 24 && bytes[0] === 1 &&
    bytes.subarray(1, 8).every((b) => b === 0)
  ) {
    let size = 0;
    for (let i = 8; i < 16; i++) size += bytes[i] * 2 ** ((i - 8) * 8);
    return inflateZlib(bytes.subarray(24), size);
  }
  if (
    bytes[0] !== 90 || bytes[1] !== 76 || bytes[2] !== 73 || bytes[3] !== 66
  ) return bytes;
  if (bytes.length < 12) throw new Error("truncated compressed debug section");
  let size = 0;
  for (let i = 4; i < 12; i++) size = size * 256 + bytes[i];
  return inflateZlib(bytes.subarray(12), size);
}

class Reader {
  pos = 0;
  constructor(readonly data: Uint8Array) {}
  uint(n: number): number {
    if (n < 0 || this.pos + n > this.data.length) {
      throw new Error("truncated DWARF");
    }
    let value = 0;
    for (let i = 0; i < n; i++) value += this.data[this.pos++] * 2 ** (8 * i);
    return Number.isSafeInteger(value) ? value : NaN;
  }
  leb(signed = false): number {
    let value = 0, width = 0, byte: number;
    do {
      byte = this.uint(1);
      value += (byte & 127) * 2 ** width;
      width += 7;
      if (width > 70) throw new Error("oversized DWARF LEB");
    } while (byte & 128);
    if (signed && byte & 64) value -= 2 ** width;
    return Number.isSafeInteger(value) ? value : NaN;
  }
  string(): string {
    let result = "";
    for (;;) {
      const byte = this.uint(1);
      if (!byte) break;
      result += String.fromCharCode(byte);
    }
    try {
      return decodeURIComponent(
        Array.from(
          result,
          (b) => "%" + b.charCodeAt(0).toString(16).padStart(2, "0"),
        ).join(""),
      );
    } catch {
      return result;
    }
  }
  skip(n: number): void {
    if (n < 0 || this.pos + n > this.data.length) {
      throw new Error("truncated DWARF block");
    }
    this.pos += n;
  }
}
interface Die {
  offset: number;
  tag: number;
  attrs: Map<number, any>;
  children: Die[];
}
interface Abbrev {
  tag: number;
  children: boolean;
  attrs: Array<[number, number, number?]>;
}

/** Read Go's DWARF 4/5 type and signature evidence, including abstract origins. */
export function parseGoDebugInfo(
  info: Uint8Array,
  abbrev: Uint8Array,
  typesBase = 0,
  addressSection: Uint8Array = new Uint8Array(),
): GoMetadata {
  const dies = new Map<number, Die>(),
    abbreviations = new Map<number, Map<number, Abbrev>>();
  const r = new Reader(info), a = new Reader(abbrev);
  const wanted = new Set([
    0x03,
    0x0b,
    0x11,
    0x31,
    0x38,
    0x49,
    0x4b,
    0x4c,
    0x73,
    0x2900,
    0x2901,
    0x2902,
    0x2904,
  ]);
  while (r.pos < info.length) {
    const base = r.pos, size = r.uint(4), end = r.pos + size;
    if (!size) continue;
    if (size === 0xffffffff || end > info.length) {
      throw new Error("unsupported DWARF unit length");
    }
    const version = r.uint(2);
    if (version !== 4 && version !== 5) {
      r.pos = end;
      continue;
    }
    let addressSize: number, abbreviationOffset: number;
    if (version === 5) {
      if (r.uint(1) !== 1) {
        r.pos = end;
        continue;
      }
      addressSize = r.uint(1);
      abbreviationOffset = r.uint(4);
    } else {
      abbreviationOffset = r.uint(4);
      addressSize = r.uint(1);
    }
    if (addressSize !== 4 && addressSize !== 8) {
      throw new Error("unsupported DWARF address size");
    }
    let table = abbreviations.get(abbreviationOffset);
    if (!table) {
      table = new Map();
      a.pos = abbreviationOffset;
      for (;;) {
        const code = a.leb();
        if (!code) break;
        const entry: Abbrev = {
          tag: a.leb(),
          children: !!a.uint(1),
          attrs: [],
        };
        for (;;) {
          const name = a.leb(), form = a.leb();
          if (!name && !form) break;
          entry.attrs.push([
            name,
            form,
            form === 0x21 ? a.leb(true) : undefined,
          ]);
        }
        table.set(code, entry);
      }
      abbreviations.set(abbreviationOffset, table);
    }
    let addressBase = 0;
    const formValue = (form: number, implicit?: number): any => {
      switch (form) {
        case 0x01:
          return r.uint(addressSize);
        case 0x03: {
          const n = r.uint(2);
          r.skip(n);
          return undefined;
        }
        case 0x04: {
          const n = r.uint(4);
          r.skip(n);
          return undefined;
        }
        case 0x05:
          return r.uint(2);
        case 0x06:
          return r.uint(4);
        case 0x07:
          return r.uint(8);
        case 0x08:
          return r.string();
        case 0x09: {
          const n = r.leb();
          r.skip(n);
          return undefined;
        }
        case 0x0a: {
          const n = r.uint(1);
          r.skip(n);
          return undefined;
        }
        case 0x0b:
        case 0x0c:
          return r.uint(1);
        case 0x0d:
          return r.leb(true);
        case 0x0e:
          r.skip(4);
          return undefined; // Go uses inline strings.
        case 0x0f:
          return r.leb();
        case 0x10:
          return r.uint(4);
        case 0x11:
          return base + r.uint(1);
        case 0x12:
          return base + r.uint(2);
        case 0x13:
          return base + r.uint(4);
        case 0x14:
          return base + r.uint(8);
        case 0x15:
          return base + r.leb();
        case 0x16:
          return formValue(r.leb());
        case 0x17:
          return r.uint(4);
        case 0x18: {
          const n = r.leb();
          r.skip(n);
          return undefined;
        }
        case 0x19:
          return 1;
        case 0x1b: {
          const addr = new Reader(addressSection);
          addr.pos = addressBase + r.leb() * addressSize;
          return addr.uint(addressSize);
        }
        case 0x21:
          return implicit;
        case 0x22:
        case 0x23:
          return r.leb();
        default:
          throw new Error(`unsupported Go DWARF form ${form}`);
      }
    };
    const stack: Die[] = [];
    while (r.pos < end) {
      const offset = r.pos, code = r.leb();
      if (!code) {
        stack.pop();
        continue;
      }
      const entry = table.get(code);
      if (!entry) throw new Error("missing DWARF abbreviation");
      const die: Die = {
        offset,
        tag: entry.tag,
        attrs: new Map(),
        children: [],
      };
      for (const [name, form, implicit] of entry.attrs) {
        const value = formValue(form, implicit);
        if (wanted.has(name)) die.attrs.set(name, value);
        if (name === 0x73) addressBase = value;
      }
      dies.set(offset, die);
      stack.at(-1)?.children.push(die);
      if (entry.children) stack.push(die);
    }
    if (r.pos !== end) throw new Error("DWARF unit overrun");
  }
  const attr = (die: Die, name: number, seen = new Set<number>()): any => {
    if (die.attrs.has(name)) return die.attrs.get(name);
    const origin = dies.get(die.attrs.get(0x31));
    if (!origin || seen.has(origin.offset)) return undefined;
    seen.add(origin.offset);
    return attr(origin, name, seen);
  };
  const resolved = new Map<number, GoType>();
  const resolve = (offset: number): GoType | undefined => {
    if (resolved.has(offset)) return resolved.get(offset);
    const die = dies.get(offset);
    if (!die) return undefined;
    const name = attr(die, 3);
    if (typeof name !== "string") return undefined;
    const type: GoType = {
      name,
      size: attr(die, 0x0b) ?? 0,
      kind: attr(die, 0x2900) ?? 0,
    };
    resolved.set(offset, type);
    const reference = die.attrs.get(0x49),
      target = reference === undefined ? undefined : resolve(reference);
    if (die.tag === 0x16 && target) {
      type.size ||= target.size;
      type.kind ||= target.kind;
      type.fields = target.fields;
      type.element = target.element;
    }
    if (die.tag === 0x0f) {
      type.kind ||= 22;
      type.size ||= 8;
      type.element = target;
    }
    // Channel and map typedefs point at runtime storage. Their source types
    // are separate DW_AT_go_key and DW_AT_go_elem references.
    if (type.kind === GoKind.Map || type.kind === GoKind.Chan) {
      type.element = resolve(die.attrs.get(0x2902));
      if (type.kind === GoKind.Map) type.key = resolve(die.attrs.get(0x2901));
    } else if (die.tag === 0x01 || type.kind === GoKind.Slice) {
      type.element = resolve(die.attrs.get(0x2902) ?? reference);
    }
    if (die.tag === 0x13 && type.kind === 25) {
      type.fields = die.children.filter((d) => d.tag === 0x0d).map((d) => ({
        name: attr(d, 3),
        offset: attr(d, 0x38),
        type: resolve(attr(d, 0x49))!,
      }));
      if (
        type.fields.some((f) =>
          typeof f.name !== "string" || !Number.isSafeInteger(f.offset) ||
          !f.type
        )
      ) type.fields = undefined;
    }
    const runtime = attr(die, 0x2904);
    if (runtime) {
      type.runtimeAddress = runtime < typesBase ? typesBase + runtime : runtime;
    }
    return type;
  };
  const metadata: GoMetadata = { functions: new Map(), types: new Map() };
  for (const die of dies.values()) {
    if (die.attrs.has(0x2900)) {
      const type = resolve(die.offset);
      if (type?.runtimeAddress) metadata.types.set(type.runtimeAddress, type);
    }
    const address = attr(die, 0x11);
    if (die.tag !== 0x2e || typeof address !== "number" || !address) continue;
    const origin = dies.get(die.attrs.get(0x31));
    const params = new Map<string, Die>();
    for (const param of [...(origin?.children ?? []), ...die.children]) {
      if (param.tag === 0x05) {
        params.set(
          `${attr(param, 0x4b) ? "out" : "in"}:${attr(param, 3)}`,
          param,
        );
      }
    }
    const signature: GoSignature = {
      name: attr(die, 3),
      parameters: [],
      results: [],
    };
    let valid = typeof signature.name === "string";
    for (const param of params.values()) {
      const type = resolve(attr(param, 0x49));
      if (!type) {
        valid = false;
        break;
      }
      if (attr(param, 0x4b)) signature.results.push(type);
      else signature.parameters.push({ name: attr(param, 3), type });
    }
    if (
      valid && signature.parameters.every((p) => typeof p.name === "string")
    ) metadata.functions.set(address, signature);
  }
  return metadata;
}
