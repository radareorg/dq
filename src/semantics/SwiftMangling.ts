// Swift mangling semantics used by analysis and structuring. r2's demangler
// can truncate entity paths and leave type tokens raw, while swift-demangle is
// not available in the plugin runtime. Keep the conservative parsers here so
// consumers share one source of truth and safely retain their fallback when a
// mangling uses constructs we do not model.
//
// Only the clean standard-library-scalar shape is handled; anything with
// shorthands (`S2i`), tuples (`_...t`), optionals or generics returns
// undefined so the caller keeps its existing (register-width) types rather
// than rendering a guess.

import { TypeInfo } from "../ir/IR.ts";
import { swiftStringTypeInfo } from "./SwiftTypes.ts";
import { swiftDisplayName } from "./SwiftDemangler.ts";

export interface SwiftSignature {
  params: TypeInfo[];
  ret: TypeInfo;
}

/**
 * Recover a readable entity path from a raw Swift 5 mangled symbol (`_$s...`).
 * r2 may front-truncate long SwiftUI demangler output, losing the useful path.
 * The raw mangling carries it as leading length-prefixed identifiers, so parse
 * those directly and add an accessor/closure suffix to distinguish siblings.
 */
export function swiftNameFromMangled(
  mangled: string | undefined,
): string | undefined {
  const demangled = swiftDisplayName(mangled);
  if (demangled && demangled.includes(".")) return demangled;
  const body = swiftMangledBody(mangled);
  if (!body) return undefined;

  const parts: string[] = body.startsWith("s") ? ["Swift"] : [];
  let i = body.startsWith("s") ? 1 : 0;
  while (i < body.length) {
    const identifier = lengthPrefixedIdentifier(body, i);
    if (identifier) {
      parts.push(identifier.value);
      i = identifier.next;
      continue;
    }
    // Skip a nominal-kind marker only when another identifier follows.
    if (
      /[A-Z]/.test(body[i]) && i + 1 < body.length && /[0-9]/.test(body[i + 1])
    ) {
      i++;
      continue;
    }
    break;
  }
  if (parts.length < 2) return undefined;
  let name = parts.join(".");

  // `vg`/`vs` are property accessors. `fU<n>_` marks closures; an omitted
  // index is zero and a numbered marker is one-based after demangling.
  const closures = [...body.matchAll(/f[Uu](\d*)_/g)].map((closure) =>
    closure[1] === "" ? "0" : String(Number(closure[1]) + 1)
  );
  if (closures.length > 0) {
    name += ".closure" + closures.join("");
  } else if (/vg\b|Qrvg|SivgTW?$|vgTW?$/.test(body)) {
    name += ".getter";
  } else if (/vs\b|vsTW?$/.test(body)) {
    name += ".setter";
  }
  return name;
}

/**
 * Return the enclosing nominal type of a Swift mangled member symbol.
 * Free functions and malformed/non-Swift symbols deliberately return
 * undefined so callers retain their existing metadata.
 */
export function swiftTypeNameFromMangled(
  mangled: string | undefined,
): string | undefined {
  const body = swiftMangledBody(mangled);
  if (!body) return undefined;
  const parts: string[] = [];
  let i = 0;
  while (i < body.length) {
    const identifier = lengthPrefixedIdentifier(body, i);
    if (identifier) {
      parts.push(identifier.value);
      i = identifier.next;
      continue;
    }
    if (
      /[VCO]/.test(body[i]) && i + 1 < body.length && /[0-9]/.test(body[i + 1])
    ) {
      return parts.length ? parts.join(".") : undefined;
    }
    break;
  }
  return undefined;
}

/** True for the thin `() -> ()` closure suffix emitted by Swift 5. */
export function isSwiftVoidClosureMangledName(
  mangled: string | undefined,
): boolean {
  const body = swiftMangledBody(mangled);
  return !!body && /yycfU\d*_$/.test(body);
}

// Standard-library type tokens -> reflow TypeInfo (Swift-native names; the
// Swift codegen passes them through, other backends map them down).
const TOKEN_TYPES: Record<string, TypeInfo> = {
  Sb: new TypeInfo("Bool", 8),
  SS: swiftStringTypeInfo(),
  Si: new TypeInfo("Int", 64),
  Su: new TypeInfo("UInt", 64),
  Sd: new TypeInfo("Double", 64),
  Sf: new TypeInfo("Float", 32),
  Si8: new TypeInfo("Int8", 8),
};

const VOID = new TypeInfo("Void", 0);

/**
 * Decode a Swift 5 mangled function symbol (`_$s...F` / `$s...F`) into its
 * parameter and return types. Returns undefined when the symbol is not a
 * simple function or uses a construct this minimal decoder does not model.
 */
export function decodeFunctionSignature(
  mangled: string | undefined,
): SwiftSignature | undefined {
  const s = swiftMangledBody(mangled);
  if (!s) return undefined;

  // A plain function symbol ends in `F` (methods `Fetc` are excluded by the
  // strict tokenizer below). Grab the trailing type signature: everything
  // after the last length-prefixed identifier run.
  if (!s.endsWith("F")) return undefined;
  const body = s.slice(0, -1); // drop trailing 'F'

  // Skip the module + entity name: a series of <len><chars> runs. The type
  // signature is what remains once no `<digits>` length prefix leads.
  let i = 0;
  while (i < body.length) {
    const identifier = lengthPrefixedIdentifier(body, i);
    if (!identifier) break;
    i = identifier.next;
  }
  const sig = body.slice(i);
  if (sig.length === 0) return undefined;

  const tokens = tokenize(sig);
  if (!tokens) return undefined;

  // Two shapes (see SwiftMangling notes):
  //   empty params: <result> y          e.g. `Sby`  -> () -> result
  //   with params:  y <result> <params> e.g. `ySbSS`-> (params) -> result
  if (tokens[0] === "y") {
    const rest = tokens.slice(1);
    if (rest.length < 1) return undefined;
    const ret = mapToken(rest[0]);
    const params = rest.slice(1).map(mapToken);
    if (!ret || params.some((p) => !p)) return undefined;
    return { params: params as TypeInfo[], ret };
  }
  // Empty-params form: exactly `<result> y`.
  if (tokens.length === 2 && tokens[1] === "y") {
    const ret = mapToken(tokens[0]);
    if (!ret) return undefined;
    return { params: [], ret };
  }
  return undefined;
}

/**
 * Split a signature body into single type tokens. `y` is a one-char token
 * (empty tuple / Void); standard-library types are `S` + one lowercase
 * letter, optionally `S` + digits + letter for the fixed-width ints we model.
 * Returns undefined on any unmodeled character so the caller bails safely.
 */
function tokenize(sig: string): string[] | undefined {
  const out: string[] = [];
  let i = 0;
  while (i < sig.length) {
    const c = sig[i];
    if (c === "y") {
      out.push("y");
      i++;
      continue;
    }
    if (c === "S" && i + 1 < sig.length) {
      // Si8 (fixed width) or the 2-char standard tokens.
      const three = sig.slice(i, i + 3);
      if (TOKEN_TYPES[three]) {
        out.push(three);
        i += 3;
        continue;
      }
      const two = sig.slice(i, i + 2);
      if (TOKEN_TYPES[two]) {
        out.push(two);
        i += 2;
        continue;
      }
    }
    return undefined; // unmodeled construct
  }
  return out;
}

function mapToken(tok: string): TypeInfo | undefined {
  if (tok === "y") return VOID;
  return TOKEN_TYPES[tok];
}

function swiftMangledBody(mangled: string | undefined): string | undefined {
  return mangled?.trim().match(/^_?\$s(.+)$/)?.[1];
}

function lengthPrefixedIdentifier(
  body: string,
  start: number,
): { value: string; next: number } | undefined {
  if (!/[0-9]/.test(body[start] ?? "")) return undefined;
  let cursor = start;
  let length = 0;
  while (cursor < body.length && /[0-9]/.test(body[cursor])) {
    length = (length * 10) + Number(body[cursor]);
    cursor++;
  }
  if (length <= 0 || cursor + length > body.length) return undefined;
  return {
    value: body.slice(cursor, cursor + length),
    next: cursor + length,
  };
}
