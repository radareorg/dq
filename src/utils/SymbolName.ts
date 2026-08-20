// src/utils/SymbolName.ts
// Turn radare2 symbol/demangled names into readable identifiers. Swift and
// C++ demangling (even the real tool) leaves noise the decompiler should not
// surface verbatim: full generic signatures, closure thunk chains, argument
// lists, return types, accessor mangling tails and instrumentation counters.

/**
 * Recover a readable name from a raw Swift 5 mangled symbol (`_$s...`).
 * r2's demangler front-truncates long SwiftUI symbols to `...VyAE...`, losing
 * the useful entity path, which then collapses to `closure.thunk`. The
 * mangling itself carries the path as leading length-prefixed identifiers
 * (`13PasswordCheck 11ContentView V 4body`), so parse those directly and add
 * an accessor/closure suffix (from the tail) to keep sibling closures apart.
 * Returns undefined for non-Swift or unparseable symbols.
 */
export function swiftNameFromMangled(
  mangled: string | undefined,
): string | undefined {
  if (!mangled) return undefined;
  const m = mangled.trim().match(/^_?\$s(.+)$/);
  if (!m) return undefined;
  const body = m[1];

  // Leading identifiers: <len><chars>, separated by single uppercase nominal
  // markers (V struct / C class / O enum) that precede another <len> run.
  const parts: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (/[0-9]/.test(body[i])) {
      let n = 0;
      while (i < body.length && /[0-9]/.test(body[i])) {
        n = n * 10 + Number(body[i]);
        i++;
      }
      if (n <= 0 || i + n > body.length) break;
      parts.push(body.slice(i, i + n));
      i += n;
      continue;
    }
    // Skip a single nominal-kind marker only when another identifier follows.
    if (
      /[A-Z]/.test(body[i]) && i + 1 < body.length && /[0-9]/.test(body[i + 1])
    ) {
      i++;
      continue;
    }
    break;
  }
  if (parts.length < 2) return undefined; // need at least module.entity
  let name = parts.join(".");

  // Accessor / closure suffix from the tail. `vg`/`vs` = property get/set;
  // `fU<n>_` markers = (possibly nested) closures — concatenate their indices
  // so siblings under one property get distinct names.
  // Closure disambiguators: `U_` is index 0, `U0_` is 1, `U1_` is 2, ... so an
  // empty index maps to 0 and a numbered one to n+1; concatenating the chain
  // keeps nested/sibling closures distinct.
  const closures = [...body.matchAll(/f[Uu](\d*)_/g)].map((c) =>
    c[1] === "" ? "0" : String(Number(c[1]) + 1)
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
 * The enclosing nominal type of a Swift mangled symbol, e.g.
 * `_$s13PasswordCheck11ContentViewV4bodyQrvg...` -> `PasswordCheck.ContentView`.
 * The type name is the run of leading identifiers up to the first nominal-kind
 * marker (V struct / C class / O enum) that separates the type from its
 * members. Returns undefined for free functions (no such marker) or non-Swift
 * symbols.
 */
export function swiftTypeNameFromMangled(
  mangled: string | undefined,
): string | undefined {
  if (!mangled) return undefined;
  const m = mangled.trim().match(/^_?\$s(.+)$/);
  if (!m) return undefined;
  const body = m[1];
  const parts: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (/[0-9]/.test(body[i])) {
      let n = 0;
      while (i < body.length && /[0-9]/.test(body[i])) {
        n = n * 10 + Number(body[i]);
        i++;
      }
      if (n <= 0 || i + n > body.length) return undefined;
      parts.push(body.slice(i, i + n));
      i += n;
      continue;
    }
    // A nominal-kind marker followed by another identifier ends the type name.
    if (
      /[VCO]/.test(body[i]) && i + 1 < body.length && /[0-9]/.test(body[i + 1])
    ) {
      return parts.length ? parts.join(".") : undefined;
    }
    break;
  }
  return undefined;
}

/**
 * A call target that is a bare register name (`x8`, `w9`, `rax`) is an
 * indirect dispatch through a loaded function pointer, not a named callee.
 */
export function isRegisterCallTarget(name: string): boolean {
  return /^(?:[wx]\d+|r\d+d?|[er][abcd]x|[er][sd]i|[er][sb]p|sp|lr|fp)$/.test(
    name,
  );
}

/** True for LLVM coverage / profiling instrumentation symbols. */
export function isInstrumentationSymbol(name: string): boolean {
  const bare = stripFlagPrefix(name);
  return /^_*(?:__)?(?:profc|profd|covrec|covmap|llvm_prf|covfun)/.test(bare) ||
    bare.includes("___profc") || bare.includes("___covrec");
}

function stripFlagPrefix(name: string): string {
  return name
    .replace(/^(?:sym\.imp\.|sym\.|dbg\.|imp\.|reloc\.|loc\.)/, "")
    .replace(/^_+/, "");
}

/**
 * A readable display name for a (possibly demangled) symbol. Preserves dots
 * so `SwiftUI.App.main` reads naturally; strips signatures, closure chains
 * and mangling debris. Returns a short synthetic name for instrumentation.
 */
export function humanizeSymbolName(raw: string): string {
  if (!raw) return "fn";
  let name = stripFlagPrefix(raw);

  if (isInstrumentationSymbol(raw)) {
    // ___profc_..._sSOMETHING -> profc_SOMETHING (source path + mangling
    // dropped); a stable short handle beats a 400-char counter name.
    const tail = name.replace(/^_*(?:profc|profd|covrec|covmap|covfun)_*/, "");
    const sym = tail.match(/_s\d*([A-Za-z][A-Za-z0-9]*)/)?.[1];
    return `profc_${sym ?? "counter"}`;
  }

  // Swift runtime accessor globals: type metadata (`…Ma`/`MD`/`Mn`/`Mf`) and
  // protocol witness tables (`…WL`/`Wl`/`Wa`/`WV`). r2 leaves the generic guts
  // mangled, so keep the readable type head and mark the accessor kind instead
  // of surfacing the wall of mangling.
  let swiftMeta: string | undefined;
  if (name.includes("...") || name.length > 40) {
    if (/(?:Ma|MD|Mn|Mf|MF)$/.test(name)) swiftMeta = "metadata";
    else if (/(?:WL|Wl|Wa|WV|Wb|WOr|WOc|WOh|WOs)$/.test(name)) {
      swiftMeta = "witnessTable";
    }
  }

  // Real-demangler output: "static (extension in M):M.T.f(a) -> R".
  name = name.replace(/^static\s+/, "");
  name = name.replace(/\(extension in [^)]*\):/g, "");
  // Drop the return type and everything after it.
  name = name.replace(/\s*->\s*.*$/, "");
  // Drop argument lists and generic parameter lists (balanced-ish).
  name = name.replace(/\([^()]*\)/g, "");
  name = name.replace(/<[^<>]*>/g, "");

  // r2 abbreviated form: collapse "A..B" doubled dots and strip the
  // trailing mangling tail markers it leaves ("_...FZ_", "_...g_").
  const accessor = name.match(/_\.\.\.([gs])_?$/);
  name = name.replace(/_\.\.\.[A-Za-z0-9]*_?$/, "");
  // r2 also abbreviates mid-symbol (`stringCompareWithSmolCheck..._9expecting…`);
  // the readable name is the head before the first `...`. An empty head means
  // the symbol was FRONT-truncated (`...VyAE…`) — leave it for the fallback.
  if (!accessor && name.includes("...")) {
    const head = name.split("...")[0].replace(/[._]+$/, "");
    if (/^[A-Za-z_][A-Za-z0-9_.]{2,60}$/.test(head)) name = head;
  }
  name = name.replace(/\.\.+/g, ".");
  name = name.replace(/\.+$/, "");
  if (accessor) name += accessor[1] === "g" ? ".getter" : ".setter";

  // Whitespace and leftover mangling punctuation -> nothing readable.
  name = name.replace(/\s+/g, "").replace(/[`']/g, "");

  // A fully-generic closure thunk demangles to hundreds of chars with no
  // useful head; keep the module + a marker rather than a wall of text.
  if (name.length > 80) {
    const head = name.split(".").slice(0, 3).join(".");
    name = (head.length > 2 && head.length < 60 ? head : "closure") + ".thunk";
  }

  if (swiftMeta) name = (name || "type") + "." + swiftMeta;
  return name || "fn";
}

/**
 * A C identifier for a symbol: humanized, then dots and any remaining
 * non-identifier characters folded to underscores.
 */
export function symbolToCIdentifier(raw: string): string {
  let result = humanizeSymbolName(raw).replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Za-z_]/.test(result)) result = `_${result}`;
  return result || "unnamed";
}
