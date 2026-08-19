// src/types/SwiftMangling.ts
// Minimal Swift symbol-mangling type extractor. r2's demangler leaves the
// type tokens raw (e.g. `main.isPassword(...SbSSF)`), and swift-demangle is
// not available in the plugin runtime, so we decode the common cases here to
// recover real Swift types (String/Bool/Int/...) for signatures.
//
// Only the clean standard-library-scalar shape is handled; anything with
// shorthands (`S2i`), tuples (`_...t`), optionals or generics returns
// undefined so the caller keeps its existing (register-width) types rather
// than rendering a guess.

import { TypeInfo } from "../ir/IR.ts";

export interface SwiftSignature {
  params: TypeInfo[];
  ret: TypeInfo;
}

// Standard-library type tokens -> reflow TypeInfo (Swift-native names; the
// Swift codegen passes them through, other backends map them down).
const TOKEN_TYPES: Record<string, TypeInfo> = {
  Sb: new TypeInfo("Bool", 8),
  SS: new TypeInfo("String", 128, true),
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
  if (!mangled) return undefined;
  const trimmed = mangled.trim();
  // Require the Swift 5 mangling prefix (`_$s` or `$s`).
  const m = trimmed.match(/^_?\$s(.+)$/);
  if (!m) return undefined;
  const s = m[1];

  // A plain function symbol ends in `F` (methods `Fetc` are excluded by the
  // strict tokenizer below). Grab the trailing type signature: everything
  // after the last length-prefixed identifier run.
  if (!s.endsWith("F")) return undefined;
  const body = s.slice(0, -1); // drop trailing 'F'

  // Skip the module + entity name: a series of <len><chars> runs. The type
  // signature is what remains once no `<digits>` length prefix leads.
  let i = 0;
  while (i < body.length && /[0-9]/.test(body[i])) {
    let n = 0;
    while (i < body.length && /[0-9]/.test(body[i])) {
      n = n * 10 + Number(body[i]);
      i++;
    }
    if (n <= 0 || i + n > body.length) return undefined;
    i += n; // skip the identifier chars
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
