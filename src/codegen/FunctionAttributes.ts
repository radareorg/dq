import type { FunctionNode } from "../ast/HighLevelAST.ts";

/** Metadata without a faithful source spelling remains visible as a comment. */
export function functionAttributeNotes(
  fn: FunctionNode,
  represented: readonly string[] = [],
): string {
  const flags = fn.attributes;
  const inferred = fn.signature.returnTypeSource === "discarded" &&
    fn.signature.returnType?.name === "void";
  const names = [
    "noreturn",
    "inline",
    "pure",
    "variadic",
    "thunk",
    "library",
    "static",
    "constructor",
    "destructor",
    "naked",
    "interrupt",
    "recursive",
    "method",
  ] as const;
  return names.filter((name) => flags[name] && !represented.includes(name)).map(
    (name) =>
      name === "thunk" && fn.summary?.forwardTarget
        ? `thunk -> ${fn.summary.forwardTarget.name}`
        : name === "pure" && !fn.summary?.effects
        ? "pure (r2 hint)"
        : name === "method"
        ? "receiver convention"
        : name,
  ).concat(
    flags.origin ? ["origin " + flags.origin] : [],
    inferred ? ["void inferred from discarded result"] : [],
    fn.factNotes ?? [],
  )
    .join(", ").replace(/[\r\n]/g, " ").replace(
      /\*\//g,
      "* /",
    );
}

/** C declaration modifiers never apply naked/interrupt ABI attributes to C bodies. */
export function cFunctionAttributes(
  fn: FunctionNode,
  cpp = false,
  member = false,
): { prefix: string; notes: string } {
  const a = fn.attributes, words: string[] = [], represented = ["variadic"];
  // Hosted C implementations diagnose _Noreturn on the program entry point.
  const main = !member && /^(?:sym\.|dbg\.)?main$/.test(fn.name);
  if (!main && (a.noreturn || fn.summary?.doesNotReturn)) {
    words.push(cpp ? "[[noreturn]]" : "_Noreturn");
    represented.push("noreturn");
  }
  if (a.static && !member) {
    words.push("static");
    represented.push("static");
  }
  // C external inline definitions need a separate definition for linkage.
  if (a.inline && (cpp || a.static) && !a.naked && !a.interrupt) {
    words.push("inline");
    represented.push("inline");
  }
  const attributes: string[] = [];
  if (fn.summary?.effects && fn.signature.returnType.name !== "void") {
    attributes.push("pure");
    represented.push("pure");
  }
  if (
    !member && !fn.signature.parameters.length &&
    fn.signature.returnType.name === "void"
  ) {
    for (const lifecycle of ["constructor", "destructor"] as const) {
      if (a[lifecycle]) {
        attributes.push(lifecycle);
        represented.push(lifecycle);
      }
    }
  }
  if (member) represented.push("method");
  if (attributes.length) {
    words.push(`__attribute__((${attributes.join(", ")}))`);
  }
  return {
    prefix: words.length ? words.join(" ") + " " : "",
    notes: functionAttributeNotes(fn, represented),
  };
}

export function variadicParameterName(fn: FunctionNode): string {
  const names = new Set(fn.signature.parameters.map((p) => p.name));
  let name = "arguments";
  while (names.has(name)) name += "_";
  return name;
}
