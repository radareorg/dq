// src/utils/SymbolName.ts
// Turn radare2 symbol/demangled names into readable identifiers. Swift and
// C++ demangling (even the real tool) leaves noise the decompiler should not
// surface verbatim: full generic signatures, closure thunk chains, argument
// lists, return types, accessor mangling tails and instrumentation counters.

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

export function stripR2SymbolPrefix(name: string): string {
  return name.replace(
    /^(?:sym\.imp\.|sym\.|dbg\.|imp\.|reloc\.|loc\.|obj\.)/,
    "",
  );
}

function stripFlagPrefix(name: string): string {
  return stripR2SymbolPrefix(name).replace(/^_+/, "");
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
    let hash = 2166136261;
    for (const ch of name) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619);
    return `profc_${(sym ?? "counter").slice(0, 24)}_${
      (hash >>> 0).toString(36)
    }`;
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
