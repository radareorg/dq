// Tests for the minimal YAML subset parser used by the integration harness.

import { parseYaml } from "./harness/yaml.ts";

let failures = 0;

function test(name: string, fn: () => boolean): void {
  try {
    const ok = fn();
    console.log(`${ok ? "PASS" : "FAIL"} ${name}`);
    if (!ok) failures++;
  } catch (err) {
    failures++;
    console.error(`FAIL ${name} (error): ${err}`);
  }
}

function eq(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

test("scalars, comments and quoting", () => {
  const doc = parseYaml(
    [
      "# leading comment",
      "name: hello",
      'quoted: "a # not-comment"',
      "num: 42",
      "flag: true",
      "regex: \\bfor\\s*\\(",
    ].join("\n"),
  ) as Record<string, unknown>;
  return doc.name === "hello" && doc.quoted === "a # not-comment" &&
    doc.num === 42 && doc.flag === true && doc.regex === "\\bfor\\s*\\(";
});

test("inline lists and maps", () => {
  const doc = parseYaml(
    [
      "cflags: [-O2, -std=c99]",
      "count: {matches: '\\bcase\\b', min: 5}",
    ].join("\n"),
  ) as Record<string, unknown>;
  return eq(doc.cflags, ["-O2", "-std=c99"]) &&
    eq(doc.count, { matches: "\\bcase\\b", min: 5 });
});

test("nested check list with any and on", () => {
  const doc = parseYaml(
    [
      "checks:",
      '  - has: "Count %d"',
      "  - any:",
      "      - matches: \\bfor\\s*\\(",
      "      - matches: \\bwhile\\s*\\(",
      '  - has: "w0"',
      "    on: arm64",
    ].join("\n"),
  ) as Record<string, unknown>;
  const checks = doc.checks as unknown[];
  return checks.length === 3 &&
    eq(checks[0], { has: "Count %d" }) &&
    eq(checks[1], {
      any: [{ matches: "\\bfor\\s*\\(" }, { matches: "\\bwhile\\s*\\(" }],
    }) &&
    eq(checks[2], { has: "w0", on: "arm64" });
});

test("value containing colon after quote", () => {
  const doc = parseYaml(
    "pattern: '\\bcase\\s+-?[0-9]+\\s*:'",
  ) as Record<string, unknown>;
  return doc.pattern === "\\bcase\\s+-?[0-9]+\\s*:";
});

test("rejects tabs-like odd indentation", () => {
  try {
    parseYaml("a:\n   b: 1");
    return false;
  } catch {
    return true;
  }
});

if (failures > 0) {
  console.error(`${failures} failure(s)`);
  Deno.exit(1);
}
console.log("yaml-parser-test: all tests passed");
