import { typeAliasesFromStore } from "../src/r2/TypeAliases.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const aliases = typeAliasesFromStore([
  "Transform=typedef",
  "typedef.Transform=gint (*)(gint, gpointer)",
  "typedef.PlainTransform=gint (*)(gint)",
  "typedef.Empty=void (*)(void)",
  "typedef.Unknown=gint (*)()",
  "typedef.bad;cmd=int",
  "typedef.bad name=int",
  "typedef.TooLong=" + "x".repeat(4097),
].join("\n"));
assert(
  "typed callback context remains distinct from a plain function pointer",
  aliases.get("Transform") === "gint (*)(gint, gpointer)" &&
    aliases.get("PlainTransform") === "gint (*)(gint)",
);
assert(
  "known empty prototypes remain distinct from unknown argument lists",
  aliases.get("Empty") === "void (*)(void)" &&
    aliases.get("Unknown") === "gint (*)()",
);
assert("invalid alias keys are ignored", aliases.size === 4);
