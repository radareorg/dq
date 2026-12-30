import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const config = new Config();

assert("bare lang key exists", config.has("lang"));
assert("old reflow.lang key is absent", !config.has("reflow.lang"));
assert("lang defaults to c", config.getString("lang") === "c");
assert(
  "lang options include lowercase c",
  config.getOptions("lang")?.includes("c") === true,
);
assert(
  "goto inlining defaults to five statements",
  config.getNumber("inline.gotos") === 5 &&
    !config.isExplicit("inline.gotos"),
);
assert(
  "goto inline limit accepts numeric assignments",
  config.setFromString("inline.gotos=1")?.value === 1 &&
    config.getNumber("inline.gotos") === 1 &&
    config.isExplicit("inline.gotos"),
);
const result = config.setFromString("lang=swift");
assert(
  "bare lang assignment succeeds",
  result?.key === "lang" && config.getString("lang") === "swift",
);

assert(
  "old namespaced assignment is rejected",
  config.setFromString("reflow.lang=C") === null &&
    !config.has("reflow.lang") && config.getString("lang") === "swift",
);

assert(
  "config listing contains only bare keys",
  config.entries().every(([key]) => !key.startsWith("reflow.")),
);
