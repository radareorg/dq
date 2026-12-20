#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Integration test runner for the reflow decompiler.
//
// Discovers YAML specs under test/bin/*/*.yaml, produces decompiler output for
// each (compiling the test program on the fly when the spec says so), and
// evaluates the contract checks. Optionally diffs against a golden file.
//
// Usage:
//   deno run -A harness/run.ts             # run everything
//   deno run -A harness/run.ts loop        # run specs whose name contains "loop"
//   deno run -A harness/run.ts --update    # regenerate golden files
//   deno run -A harness/run.ts --show foo  # print decompiler output for foo
//
// PLUGIN selects the plugin under test: the r2dq.r2.js bundle (default) or
// a CFabric build such as ../build/cfabric/core_r2dq_cfabric.dylib.

import { describeCheck, evalCheck, loadSpec, TestSpec } from "./spec.ts";

const platform = Deno.env.get("PLATFORM") ||
  `${Deno.build.os}-${Deno.build.arch === "x86_64" ? "x64" : "arm64"}`;
// Program specs also depend on the C compiler's code shape, so "on:" and
// "broken-on:" match against the platform plus the toolchain tag
// (`apple-clang-15`, `clang-16`, `gcc-13`); goldens stay keyed by platform.
const toolchain = await detectToolchain();
const scope = `${platform} ${toolchain}`;
const plugin = Deno.env.get("PLUGIN") || "../r2dq.r2.js";
const testDir = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const buildDir = `${testDir}/.build`;
const outDir = `${testDir}/.out`;

const args = [...Deno.args];
const update = pluck(args, "--update");
const show = pluck(args, "--show");
const filter = args.filter((a) => !a.startsWith("--"));

function pluck(list: string[], flag: string): boolean {
  const idx = list.indexOf(flag);
  if (idx === -1) return false;
  list.splice(idx, 1);
  return true;
}

async function runCmd(
  cmd: string[],
  opts: { cwd?: string } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd: opts.cwd,
    stdout: "piped",
    stderr: "piped",
  });
  const result = await proc.output();
  return {
    ok: result.success,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

/** `<vendor>-<major>` of the C compiler program specs are built with. */
async function detectToolchain(): Promise<string> {
  try {
    const res = await runCmd([Deno.env.get("CC") || "cc", "--version"]);
    const banner = `${res.stdout}\n${res.stderr}`;
    const apple = banner.match(/Apple (?:clang|LLVM) version (\d+)/);
    if (apple) return `apple-clang-${apple[1]}`;
    const clang = banner.match(/clang version (\d+)/);
    if (clang) return `clang-${clang[1]}`;
    // "gcc (GCC) 13.3.0" or Debian's "cc (Ubuntu 13.3.0-6ubuntu2) 13.3.0".
    const gcc = banner.match(/^(?:gcc|cc|g\+\+|c\+\+)(?: \([^)]*\))? (\d+)\./m);
    if (gcc) return `gcc-${gcc[1]}`;
  } catch (_) {
    // No C compiler: program specs will report their compile failure.
  }
  return "unknown-cc";
}

async function compileProgram(spec: TestSpec): Promise<string | null> {
  await Deno.mkdir(buildDir, { recursive: true });
  const out = `${buildDir}/${spec.name}`;
  const isCPlusPlus = /\.(?:cc|cpp|cxx|C)$/.test(spec.program!);
  const cc = isCPlusPlus
    ? Deno.env.get("CXX") || "c++"
    : Deno.env.get("CC") || "cc";
  const cmd = [
    cc,
    isCPlusPlus ? "-std=c++17" : "-std=c99",
    ...spec.cflags,
    `${spec.dir}/${spec.program}`,
    "-o",
    out,
  ];
  const res = await runCmd(cmd);
  if (!res.ok) {
    console.error(`  compile failed: ${cmd.join(" ")}`);
    console.error(indent(res.stderr));
    return null;
  }
  return out;
}

async function decompile(
  spec: TestSpec,
  binary: string,
): Promise<string | null> {
  const pluginPath = plugin.startsWith("/") ? plugin : `${testDir}/${plugin}`;
  // "function" may list candidate symbol names (e.g. "sym.fib sym._fib" for
  // linux/darwin mangling); seeking a missing flag keeps the offset, so
  // seeking each candidate in turn lands on whichever exists.
  const seeks = spec.function.split(/\s+/).flatMap((fn) => ["-c", `s ${fn}`]);
  const langCmd = spec.lang ? ["-c", `pdqe.lang=${spec.lang}`] : [];
  const hintCommands = spec.immediateHints.flatMap((
    { offset, base, nword },
  ) => [
    "-c",
    `ahi${nword || ""} ${base} @ $$+${offset}`,
  ]);
  const configCommands = Object.entries(spec.config).flatMap(([key, value]) => {
    const setting =
      ["vala.gir", "vala.vapi"].includes(key) && typeof value === "string" &&
        value &&
        !value.startsWith("/")
        ? `${spec.dir}/${value}`
        : value;
    return ["-c", `pdqe.${key}=${setting}`];
  });
  const cmd = [
    Deno.env.get("R2") || "r2",
    // The installed CFabric plugin can claim pdq before the bundle
    // under test. Allow shared plugins only for specs that require them.
    ...(spec.requiredPlugins.length ? [] : ["-NN"]),
    "-e",
    "bin.relocs.apply=true",
    "-e",
    "scr.color=0",
    ...(spec.analyzeTailCalls === undefined ? [] : [
      "-e",
      `anal.jmp.tailcall=${spec.analyzeTailCalls}`,
    ]),
    // A CFabric build (`make cfabric`) is a native core plugin: load it
    // with `L`. It produces the same output as the bundle, faster.
    ...(/\.(?:dylib|so)$/.test(pluginPath)
      ? ["-c", `L ${pluginPath}`]
      : ["-i", pluginPath]),
    "-q",
    ...langCmd,
    ...configCommands,
    "-c",
    "aaa",
    ...seeks,
    "-c",
    "af",
    ...hintCommands,
    "-c",
    spec.script
      ? `'pdq. ${JSON.stringify(`${spec.dir}/${spec.script}`)}`
      : [spec.command, ...spec.targets].join(" "),
    binary,
  ];
  const res = await runCmd(cmd);
  if (!res.ok) {
    console.error(`  r2 failed on ${binary}`);
    console.error(indent(res.stderr));
    return null;
  }
  await Deno.mkdir(outDir, { recursive: true });
  await Deno.writeTextFile(`${outDir}/${spec.name}.out`, res.stdout);
  return res.stdout;
}

function normalize(output: string): string {
  return output
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim() + "\n";
}

function goldenPath(spec: TestSpec): string {
  return `${spec.dir}/golden/${spec.name}.${platform}.c`;
}

function diffLines(expected: string, actual: string): string {
  const exp = expected.split("\n");
  const act = actual.split("\n");
  const lines: string[] = [];
  const max = Math.max(exp.length, act.length);
  for (let i = 0; i < max; i++) {
    if (exp[i] !== act[i]) {
      if (exp[i] !== undefined) lines.push(`  -${i + 1}: ${exp[i]}`);
      if (act[i] !== undefined) lines.push(`  +${i + 1}: ${act[i]}`);
      if (lines.length > 24) {
        lines.push("  ... (diff truncated)");
        break;
      }
    }
  }
  return lines.join("\n");
}

type Result = "pass" | "fail" | "xfail" | "xpass" | "skip";

let pluginInventory: Promise<Set<string>> | undefined;
function availablePlugins(): Promise<Set<string>> {
  return pluginInventory ??= (async () => {
    const available = new Set<string>();
    for (const [family, command] of [["arch", "Laj"], ["bin", "Lbj"]]) {
      const result = await runCmd([
        Deno.env.get("R2") || "r2",
        "-q",
        "-c",
        command,
        "-c",
        "q",
        "--",
      ]);
      if (!result.ok) {
        throw new Error(`failed to query ${family} plugins: ${result.stderr}`);
      }
      const parsed = JSON.parse(result.stdout);
      const rows = family === "bin" ? parsed.bin : parsed;
      if (!Array.isArray(rows)) {
        throw new Error(`invalid ${family} plugin inventory`);
      }
      for (const row of rows) {
        if (typeof row?.name === "string") {
          available.add(`${family}:${row.name}`);
        }
      }
    }
    return available;
  })();
}

async function runSpec(spec: TestSpec): Promise<Result> {
  console.log(`==== ${spec.name} ====`);
  if (spec.status === "skip") {
    console.log(`SKIP ${spec.name}: ${spec.skipReason}`);
    return "skip";
  }
  if (spec.on && !scope.includes(spec.on)) {
    console.log(`SKIP ${spec.name}: only on ${spec.on}`);
    return "skip";
  }
  if (spec.brokenOn.some((name) => scope.includes(name))) {
    spec = { ...spec, status: "broken" };
  }
  if (spec.requiredPlugins.length) {
    const plugins = await availablePlugins();
    const missing = spec.requiredPlugins.filter((name) => !plugins.has(name));
    if (missing.length) {
      console.log(
        `SKIP ${spec.name}: optional plugins unavailable: ${
          missing.join(", ")
        }`,
      );
      return "skip";
    }
  }

  let binary: string | null;
  if (spec.program) {
    binary = await compileProgram(spec);
    if (!binary) return spec.status === "broken" ? "xfail" : "fail";
  } else {
    binary = spec.binary!.replace("{platform}", platform);
    if (!binary.startsWith("/")) binary = `${spec.dir}/${binary}`;
    try {
      await Deno.stat(binary);
    } catch {
      if (spec.skipIfMissing) {
        console.log(`SKIP ${spec.name}: ${binary} not found`);
        return "skip";
      }
      console.error(`  binary not found: ${binary}`);
      return spec.status === "broken" ? "xfail" : "fail";
    }
    // A system binary changes with every OS release; a spec that pins
    // addresses inside one build only applies to that build.
    if (
      spec.binarySha256 && !spec.binarySha256.includes(await sha256(binary))
    ) {
      console.log(`SKIP ${spec.name}: ${binary} is not the build it targets`);
      return "skip";
    }
  }

  const output = await decompile(spec, binary);
  if (output === null) return spec.status === "broken" ? "xfail" : "fail";
  if (show) console.log(output);

  const failures: string[] = [];
  for (const check of spec.checks) {
    const failure = evalCheck(check, output, platform);
    if (failure) {
      failures.push(`  FAIL ${describeCheck(check)}\n       ${failure}`);
    }
  }

  if (spec.golden) {
    const path = goldenPath(spec);
    const actual = normalize(output);
    if (update) {
      await Deno.mkdir(`${spec.dir}/golden`, { recursive: true });
      await Deno.writeTextFile(path, actual);
      console.log(`  golden updated: ${path}`);
    } else {
      try {
        const expected = await Deno.readTextFile(path);
        if (expected !== actual) {
          failures.push(
            `  FAIL golden mismatch (${path}), run 'make -C test update':\n${
              diffLines(expected, actual)
            }`,
          );
        }
      } catch {
        failures.push(
          `  FAIL golden file missing: ${path} (run 'make -C test update')`,
        );
      }
    }
  }

  const failed = failures.length > 0;
  if (failed) {
    failures.forEach((f) => console.log(f));
    console.log(`  (output saved to .out/${spec.name}.out)`);
  }
  if (spec.status === "broken") {
    if (failed) {
      console.log(`XFAIL ${spec.name} (known broken)`);
      return "xfail";
    }
    console.log(
      `XPASS ${spec.name} — now passing! drop "status: broken" (or this platform from "broken-on") in the spec`,
    );
    return "xpass";
  }
  console.log(failed ? `FAIL ${spec.name}` : `PASS ${spec.name}`);
  return failed ? "fail" : "pass";
}

async function sha256(path: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await Deno.readFile(path),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

// ---- main ----

const specPaths: string[] = [];
for await (const dir of Deno.readDir(`${testDir}/bin`)) {
  if (!dir.isDirectory) continue;
  for await (const f of Deno.readDir(`${testDir}/bin/${dir.name}`)) {
    if (f.name.endsWith(".yaml")) {
      specPaths.push(`${testDir}/bin/${dir.name}/${f.name}`);
    }
  }
}
specPaths.sort();

const specs = specPaths.map(loadSpec).filter((s) =>
  filter.length === 0 || filter.some((f) => s.name.includes(f))
);

if (specs.length === 0) {
  console.error(
    `no specs matched ${filter.join(", ")} under ${testDir}/bin/*/`,
  );
  Deno.exit(1);
}

console.log(
  `Platform: ${platform}, toolchain: ${toolchain}, ${specs.length} spec(s)`,
);
const counts: Record<Result, number> = {
  pass: 0,
  fail: 0,
  xfail: 0,
  xpass: 0,
  skip: 0,
};
const failedNames: string[] = [];
for (const spec of specs) {
  const result = await runSpec(spec);
  counts[result]++;
  if (result === "fail") failedNames.push(spec.name);
}

console.log("==== summary ====");
console.log(
  `PASS: ${counts.pass}  FAIL: ${counts.fail}  XFAIL: ${counts.xfail}  XPASS: ${counts.xpass}  SKIP: ${counts.skip}`,
);
if (counts.xfail > 0) {
  console.log(
    `(${counts.xfail} known-broken spec(s) still failing — see "status: broken")`,
  );
}
if (failedNames.length > 0) {
  console.log(`failed: ${failedNames.join(", ")}`);
  Deno.exit(1);
}
