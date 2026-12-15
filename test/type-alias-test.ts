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
  "other=typedef.NotAnAlias=void",
  "nottypedef.NotAnAlias=void",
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
const { functionTypeLinksFromStore } = await import("../src/r2/TypeAliases.ts");
const links = functionTypeLinksFromStore([
  "fcnlink.00000330=AddCapture_operator_long_const",
  "fcnlink.0000033c=apply_function_pointer",
  "fcnlink.20000000000001=unsafe_address",
  "fcnlink.00000331=bad;command",
  "fcnlink.bad-address=Unknown",
  "key=fcnlink.00000332=not_a_link",
  "fcnlink.00000333=last_line",
].join("\n"));
assert(
  "DWARF address links preserve exact sanitized type keys",
  links.get(0x330) === "AddCapture_operator_long_const" &&
    links.get(0x33c) === "apply_function_pointer",
);
assert(
  "address links reject unsafe numeric addresses and command-like names",
  links.size === 3 && links.get(0x333) === "last_line",
);
