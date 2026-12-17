// Test spec loading and validation for reflow integration tests.
// A spec is a YAML file living next to the test program: test/bin/<dir>/<name>.yaml
// See test/README.md for the spec format.

import { parseYaml, YamlValue } from "./yaml.ts";
import { Config, type ConfigValue } from "../../src/utils/Config.ts";
import {
  safeValaGirPath,
  safeValaVapiPath,
} from "../../src/semantics/ValaBindings.ts";

export type Check =
  | { kind: "has"; text: string; on?: string }
  | { kind: "lacks"; text: string; on?: string }
  | { kind: "matches"; pattern: string; on?: string }
  | { kind: "lacks-match"; pattern: string; on?: string }
  | { kind: "count"; pattern: string; min: number; on?: string }
  | { kind: "any"; checks: Check[]; on?: string }
  | { kind: "all"; checks: Check[]; on?: string };

export interface TestSpec {
  name: string; // derived from file name
  dir: string; // absolute directory of the spec
  binary?: string; // prebuilt binary, {platform} substituted
  program?: string; // C source to compile on the fly
  cflags: string[];
  function: string; // symbol to decompile
  command: string; // validated decompiler command; defaults to pdq
  targets: string[]; // optional pdql selection
  lang?: string; // pdqe.lang for this spec (e.g. "swift"); default C
  script?: string; // invocation-local pdq script, relative to the spec
  config: Record<string, ConfigValue>; // validated per-spec pdqe settings
  analyzeTailCalls?: boolean;
  immediateHints: { offset: number; base: number; nword: number }[];
  status: "ok" | "broken" | "skip";
  skipReason?: string;
  skipIfMissing: boolean; // for system binaries like /bin/ls
  requiredPlugins: string[]; // optional r2 plugins, e.g. arch:hbc.arch
  on?: string; // only run when the platform name contains this
  brokenOn: string[]; // platforms (name substrings) where the spec is XFAIL
  binarySha256?: string[]; // verified builds sharing the same addresses
  golden: boolean; // diff output against golden/<name>.<platform>.c
  checks: Check[];
}

export function loadSpec(path: string): TestSpec {
  const text = Deno.readTextFileSync(path);
  let doc: YamlValue;
  try {
    doc = parseYaml(text);
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`);
  }
  if (typeof doc !== "object" || Array.isArray(doc) || doc === null) {
    throw new Error(`${path}: spec must be a YAML map`);
  }
  const d = doc as { [key: string]: YamlValue };
  const name = path.replace(/.*\//, "").replace(/\.yaml$/, "");
  const dir = path.slice(0, path.lastIndexOf("/"));

  const known = [
    "binary",
    "program",
    "cflags",
    "function",
    "command",
    "targets",
    "lang",
    "script",
    "config",
    "analyze-tail-calls",
    "immediate-hints",
    "status",
    "skip-if-missing",
    "requires-plugins",
    "on",
    "broken-on",
    "binary-sha256",
    "golden",
    "checks",
  ];
  for (const key of Object.keys(d)) {
    if (!known.includes(key)) {
      throw new Error(
        `${path}: unknown key "${key}" (known: ${known.join(", ")})`,
      );
    }
  }
  if (
    d["analyze-tail-calls"] !== undefined &&
    typeof d["analyze-tail-calls"] !== "boolean"
  ) {
    throw new Error(`${path}: analyze-tail-calls must be a boolean`);
  }

  const spec: TestSpec = {
    name,
    dir,
    binary: str(d.binary),
    program: str(d.program),
    cflags: strList(d.cflags, `${path}: cflags`),
    function: str(d.function) || "main",
    command: parseSpecCommand(d.command, path),
    targets: parseSpecTargets(d.targets, path),
    lang: str(d.lang) || undefined,
    script: str(d.script) || undefined,
    config: parseSpecConfig(d.config, path),
    analyzeTailCalls: d["analyze-tail-calls"],
    immediateHints: parseImmediateHints(d["immediate-hints"], path),
    status: "ok",
    skipIfMissing: d["skip-if-missing"] === true,
    requiredPlugins: strList(
      d["requires-plugins"],
      `${path}: requires-plugins`,
    ),
    on: str(d.on) || undefined,
    brokenOn: typeof d["broken-on"] === "string"
      ? [d["broken-on"]]
      : strList(d["broken-on"], `${path}: broken-on`),
    binarySha256: d["binary-sha256"] === undefined
      ? undefined
      : typeof d["binary-sha256"] === "string"
      ? [d["binary-sha256"]]
      : strList(d["binary-sha256"], `${path}: binary-sha256`),
    golden: d.golden === true,
    checks: [],
  };
  if (spec.script && d.command !== undefined) {
    throw new Error(`${path}: command and script are mutually exclusive`);
  }
  if (spec.targets.length && (spec.command !== "pdql" || spec.script)) {
    throw new Error(`${path}: targets require command: pdql without a script`);
  }
  for (const plugin of spec.requiredPlugins) {
    if (!/^(?:arch|bin):[A-Za-z0-9_.-]+$/.test(plugin)) {
      throw new Error(
        `${path}: invalid required plugin ${JSON.stringify(plugin)}`,
      );
    }
  }

  if (d.status !== undefined) {
    const s = String(d.status);
    if (s === "ok" || s === "broken") {
      spec.status = s;
    } else if (s === "skip" || s.startsWith("skip:")) {
      spec.status = "skip";
      spec.skipReason = s.replace(/^skip:?\s*/, "") || "skipped";
    } else {
      throw new Error(`${path}: status must be ok, broken or "skip: reason"`);
    }
  }

  if (!spec.binary && !spec.program) {
    throw new Error(`${path}: spec needs either "binary:" or "program:"`);
  }
  if (spec.binary && spec.program) {
    throw new Error(`${path}: "binary:" and "program:" are mutually exclusive`);
  }
  if (spec.brokenOn.length > 0 && spec.status !== "ok") {
    throw new Error(`${path}: "broken-on:" needs the default status`);
  }
  if (
    spec.binarySha256 && (!spec.binarySha256.length ||
      spec.binarySha256.some((digest) => !(/^[a-f0-9]{64}$/).test(digest)))
  ) {
    throw new Error(`${path}: expected one or more SHA-256 digests`);
  }
  if (spec.binarySha256 && !spec.binary) {
    throw new Error(`${path}: "binary-sha256:" needs "binary:"`);
  }

  if (!Array.isArray(d.checks) || d.checks.length === 0) {
    throw new Error(`${path}: spec needs a non-empty "checks:" list`);
  }
  spec.checks = (d.checks as YamlValue[]).map((c) => parseCheck(c, path));
  return spec;
}

export function parseSpecCommand(
  value: YamlValue | undefined,
  path = "spec",
): string {
  if (value === undefined) return "pdq";
  if (
    typeof value !== "string" ||
    !["pdq", "pdqa", "pdqo", "pdql", "pdqc", "pdqj"].includes(value)
  ) {
    throw new Error(`${path}: unsupported decompiler command`);
  }
  return value;
}

export function parseSpecTargets(
  value: YamlValue | undefined,
  path = "spec",
): string[] {
  const targets = strList(value, `${path}: targets`);
  if (targets.some((target) => !/^[A-Za-z0-9_.$+-]+$/.test(target))) {
    throw new Error(`${path}: invalid decompiler target`);
  }
  return targets;
}

function parseImmediateHints(
  value: YamlValue | undefined,
  path: string,
): TestSpec["immediateHints"] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${path}: immediate-hints must be a list`);
  }
  return value.map((hint) => {
    if (!hint || typeof hint !== "object" || Array.isArray(hint)) {
      throw new Error(`${path}: invalid immediate hint`);
    }
    const { offset, base, nword = 0 } = hint;
    if (
      Object.keys(hint).some((key) =>
        !["offset", "base", "nword"].includes(key)
      ) ||
      typeof offset !== "number" || !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof base !== "number" || ![2, 8, 10, 11, 16, 32].includes(base) ||
      typeof nword !== "number" || !Number.isSafeInteger(nword) || nword < 0
    ) {
      throw new Error(`${path}: invalid immediate hint offset/base/nword`);
    }
    return { offset, base, nword };
  });
}

function parseCheck(value: YamlValue, path: string): Check {
  if (typeof value !== "object" || Array.isArray(value) || value === null) {
    throw new Error(`${path}: each check must be a map like "- has: text"`);
  }
  const c = value as { [key: string]: YamlValue };
  const on = c.on !== undefined ? String(c.on) : undefined;
  const kinds = Object.keys(c).filter((k) => k !== "on" && k !== "min");
  if (kinds.length !== 1) {
    throw new Error(
      `${path}: check must have exactly one of has/lacks/matches/lacks-match/count/any/all, got: ${
        Object.keys(c).join(", ")
      }`,
    );
  }
  const kind = kinds[0];
  const v = c[kind];
  switch (kind) {
    case "has":
    case "lacks":
      return { kind, text: String(v), on };
    case "matches":
    case "lacks-match":
      compileRegex(String(v), path);
      return { kind, pattern: String(v), on };
    case "count": {
      if (typeof v !== "object" || Array.isArray(v) || v === null) {
        throw new Error(`${path}: count check needs {matches: ..., min: N}`);
      }
      const cv = v as { [key: string]: YamlValue };
      const pattern = String(cv.matches ?? "");
      const min = Number(cv.min ?? 1);
      if (!pattern || !Number.isFinite(min)) {
        throw new Error(`${path}: count check needs {matches: ..., min: N}`);
      }
      compileRegex(pattern, path);
      return { kind: "count", pattern, min, on };
    }
    case "any":
    case "all": {
      if (!Array.isArray(v) || v.length === 0) {
        throw new Error(`${path}: ${kind} needs a non-empty list of checks`);
      }
      return { kind, checks: v.map((sub) => parseCheck(sub, path)), on };
    }
    default:
      throw new Error(`${path}: unknown check kind "${kind}"`);
  }
}

function compileRegex(pattern: string, path: string): void {
  try {
    new RegExp(pattern);
  } catch {
    throw new Error(`${path}: invalid regex: ${pattern}`);
  }
}

function str(v: YamlValue | undefined): string | undefined {
  return v === undefined ? undefined : String(v);
}

function strList(v: YamlValue | undefined, what: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error(`${what} must be a list`);
  return v.map((x) => String(x));
}

/** Render a check back to a one-line human-readable form for reports. */
export function describeCheck(check: Check): string {
  switch (check.kind) {
    case "has":
      return `has: ${JSON.stringify(check.text)}`;
    case "lacks":
      return `lacks: ${JSON.stringify(check.text)}`;
    case "matches":
      return `matches: ${check.pattern}`;
    case "lacks-match":
      return `lacks-match: ${check.pattern}`;
    case "count":
      return `count: {matches: ${check.pattern}, min: ${check.min}}`;
    case "any":
      return `any of: [${check.checks.map(describeCheck).join(" | ")}]`;
    case "all":
      return `all of: [${check.checks.map(describeCheck).join(" & ")}]`;
  }
}

/** Evaluate a check against decompiler output. Returns null on pass, else a failure message. */
export function evalCheck(
  check: Check,
  output: string,
  platform: string,
): string | null {
  if (check.on && !platform.includes(check.on)) return null; // not applicable here
  switch (check.kind) {
    case "has":
      return output.includes(check.text)
        ? null
        : `missing ${JSON.stringify(check.text)}`;
    case "lacks":
      return output.includes(check.text)
        ? `must not contain ${JSON.stringify(check.text)}`
        : null;
    case "matches":
      return new RegExp(check.pattern, "m").test(output)
        ? null
        : `no match for /${check.pattern}/`;
    case "lacks-match":
      return new RegExp(check.pattern, "m").test(output)
        ? `must not match /${check.pattern}/`
        : null;
    case "count": {
      const n = (output.match(new RegExp(check.pattern, "gm")) || []).length;
      return n >= check.min
        ? null
        : `only ${n} matches of /${check.pattern}/, need ${check.min}`;
    }
    case "any": {
      const results = check.checks.map((sub) =>
        evalCheck(sub, output, platform)
      );
      return results.some((r) => r === null)
        ? null
        : `none matched: ${results.filter(Boolean).join("; ")}`;
    }
    case "all": {
      const failures = check.checks
        .map((sub) => evalCheck(sub, output, platform))
        .filter(Boolean);
      return failures.length === 0 ? null : failures.join("; ");
    }
  }
}

/** Keep per-spec settings typed and free of r2 command separators/modifiers. */
export function parseSpecConfig(
  value: YamlValue | undefined,
  path = "spec",
): Record<string, ConfigValue> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path}: config must be a map`);
  }
  const config = new Config();
  const result: Record<string, ConfigValue> = {};
  for (const [key, setting] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9.]*$/.test(key) || !config.has(key)) {
      throw new Error(`${path}: unknown config key ${key}`);
    }
    const options = config.getOptions(key);
    const expected =
      typeof config.get(key) === "undefined" && options?.includes("true") &&
        options?.includes("false")
        ? "boolean"
        : typeof config.get(key);
    if (
      !["string", "number", "boolean"].includes(typeof setting) ||
      expected !== "undefined" && typeof setting !== expected
    ) throw new Error(`${path}: invalid value type for config ${key}`);
    if (typeof setting === "number" && !Number.isFinite(setting)) {
      throw new Error(`${path}: config ${key} must be finite`);
    }
    if (
      typeof setting === "string" &&
      (!/^[A-Za-z0-9_./,+ -]*$/.test(setting) ||
        key === "vala.gir" && setting !== "" && !safeValaGirPath(setting) ||
        key === "vala.vapi" && setting !== "" && !safeValaVapiPath(setting))
    ) throw new Error(`${path}: unsafe config value for ${key}`);
    if (
      options?.length &&
      !(key === "passes"
        ? String(setting).split(",").every((pass) => options.includes(pass))
        : options.includes(String(setting)))
    ) {
      throw new Error(`${path}: unsupported config value for ${key}`);
    }
    result[key] = setting as ConfigValue;
  }
  return result;
}
