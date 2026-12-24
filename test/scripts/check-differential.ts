#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Decompile small functions, compile the result again and compare it with the
// original source on thousands of inputs. A golden file only shows that the
// output did not change. This shows whether it computes the same value.
//
//   check-differential.ts [--audit] [--show] [--dce] [filter...]
//
// A filter is a substring of <object>:<function>, such as x86_64-O2:f_gcd.
// Every selected case must compile and match the reference on all inputs.

const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const corpus = new URL("../bin/differential/", import.meta.url).pathname;
const flags = new Set(Deno.args.filter((arg) => arg.startsWith("--")));
const filters = Deno.args.filter((arg) => !arg.startsWith("--"));
const show = flags.has("--show");
const audit = flags.has("--audit");
for (const flag of flags) {
  if (flag !== "--show" && flag !== "--audit" && flag !== "--dce") {
    throw Error("unknown flag " + flag);
  }
}
const r2 = Deno.env.get("R2") || "r2";
const cc = Deno.env.get("CC") || "cc";
const decoder = new TextDecoder();

interface Sample {
  name: string;
  result: string;
  left: string;
  right: string;
}

interface Outcome {
  key: string;
  status: string;
  detail: string;
}

const C_TYPES: Record<string, string> = {
  i32: "int32_t",
  u32: "uint32_t",
  i64: "int64_t",
  u64: "uint64_t",
};

interface Fixture {
  object: string;
  path: string;
  samples: Sample[];
}

async function loadSuite(
  folder: string,
  file: string,
  archs: string[],
  levels: string[],
) {
  const source = await Deno.readTextFile(folder + file);
  const samples: Sample[] = [
    ...source.matchAll(/^N (\w+) (f_\w+)\((\w+) a,\s*(\w+) b\)/gm),
  ].map(([, result, name, left, right]) => ({
    name,
    result: C_TYPES[result],
    left: C_TYPES[left],
    right: C_TYPES[right],
  }));
  if (
    !samples.length ||
    samples.length !== source.match(/^N \w+ f_\w+\(/gm)?.length ||
    samples.some((s) => !s.left || !s.right || !s.result)
  ) throw Error("unsupported differential signature in " + file);
  const fixtures: Fixture[] = [];
  for await (const entry of Deno.readDir(folder)) {
    if (entry.name.endsWith(".so")) {
      fixtures.push({
        object: entry.name.slice(0, -3),
        path: folder + entry.name,
        samples,
      });
    }
  }
  for (const arch of archs) {
    for (const level of levels) {
      const name = arch + "-" + level;
      if (!fixtures.some((f) => f.object === name)) {
        throw Error("missing differential object " + name);
      }
    }
  }
  return { source, fixtures, samples };
}
const suites = await Promise.all([
  loadSuite(corpus, "differential.c", ["aarch64", "x86_64"], [
    "O0",
    "O2",
    "Os",
  ]),
  loadSuite(corpus + "word/", "word.c", ["riscv32", "mipsel", "powerpc"], [
    "O2",
    "Os",
  ]),
]);
const fixtures = suites.flatMap((s) => s.fixtures).sort((a, b) =>
  a.object.localeCompare(b.object)
);
if (new Set(fixtures.map((f) => f.object)).size !== fixtures.length) {
  throw Error("duplicate differential object name");
}
const samples = suites.flatMap((s) => s.samples);
const source = suites.map((s) =>
  s.source.replace(/^.*\b_start\b.*$/m, "") + "\n#undef N\n"
).join("");
const selected = (key: string) =>
  !filters.length || filters.some((filter) => key.includes(filter));

const directory = await Deno.makeTempDir({ prefix: "reflow-differential-" });

async function run(command: string, args: string[], timeout = 30000) {
  const child = new Deno.Command(command, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(timeout),
  });
  const { success, signal, stdout, stderr } = await child.output();
  return {
    success,
    signal,
    out: decoder.decode(stdout),
    err: decoder.decode(stderr),
  };
}

async function pool<T, R>(
  items: T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const jobs = Math.max(2, Math.min(8, navigator.hardwareConcurrency - 2));
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]);
      }
    }),
  );
  return results;
}

async function decompile(
  { object, path }: Fixture,
  names: string[],
): Promise<Map<string, string>> {
  const script = `${directory}/${object}.r2`;
  await Deno.writeTextFile(
    script,
    [
      "aa",
      "pdqe.lang=c",
      "pdqe.recompile=true",
      ...(flags.has("--dce") ? ["pdqe.passes=ConstProp,DCE"] : []),
      ...names.flatMap((name) => [`?e SAMPLE=${name}`, `pdq @ sym.${name}`]),
    ].join("\n") + "\n",
  );
  const result = await run(r2, [
    "-NN",
    "-q",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-c",
    `. ${script}`,
    path,
  ], 90000);
  if (!result.success) {
    throw Error(`decompiling ${object} failed: ${result.signal ?? result.err}`);
  }
  const code = new Map<string, string>();
  for (const part of result.out.split("SAMPLE=").slice(1)) {
    const end = part.indexOf("\n");
    code.set(part.slice(0, end), part.slice(end + 1));
  }
  return code;
}

const PRELUDE = `#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
`;

/** Edge values in every combination first, then values of random magnitude. */
function driver(
  { name, result, left, right }: Sample,
): string {
  const id = name.slice(2);
  return `
static uint64_t state = 88172645463325252ull;
static uint64_t next(void) {
  state ^= state << 13; state ^= state >> 7; state ^= state << 17;
  return state;
}
int main(void) {
  static const int64_t edge[] = {0, 1, -1, 2, 3, 4, 5, 6, 7, 8, -100, -101,
    100, 255, 256, 65535, -32768, INT32_MAX, INT32_MIN, INT64_MAX, INT64_MIN};
  const int n = sizeof edge / sizeof *edge;
  alarm(3);
  for (int i = 0; i < 4000; i++) {
    int64_t a, b;
    if (i < n * n) { a = edge[i / n]; b = edge[i % n]; }
    else {
      a = next() >> (next() & 63); b = next() >> (next() & 63);
      if (i & 1) a = -(uint64_t)a;
      if (i & 2) b = -(uint64_t)b;
    }
    ${result} want = ref_${id}((${left})a, (${right})b);
    /* The upper half of a register with a 32-bit argument is undefined. */
    ${result} got = (${result})dec_${id}(a, b);
    if (want != got) {
      printf("a=%lld b=%lld want=%lld got=%lld", (long long)a, (long long)b,
        (long long)want, (long long)got);
      return 1;
    }
  }
  return 0;
}
`;
}

async function check(
  object: string,
  sample: Sample,
  code: string | undefined,
): Promise<Outcome> {
  const key = `${object}:${sample.name}`;
  if (!code?.trim()) return { key, status: "missing", detail: "no output" };
  if (show) console.log(`// ${key}\n${code}`);
  // Calls inside the corpus go to the reference, so a function is judged by
  // its own body.
  const own = sample.name.slice(2);
  const body = code
    .replace(/\b(?:sym_)?(?:plt_)?f_(?=\w+\s*\()/g, "ref_")
    .replace(
      new RegExp(`^(\\w.*?)\\bref_${own}\\b(?=\\(.*\\)\\s*\\{)`, "m"),
      `$1dec_${own}`,
    );
  const externs = samples.map((s) =>
    `extern ${s.result} ref_${s.name.slice(2)}(${s.left}, ${s.right});`
  ).join("\n");
  const path = `${directory}/${object}-${sample.name}`;
  const program = `${PRELUDE}${externs}\n${body}\n`;
  await Deno.writeTextFile(`${path}.c`, program + driver(sample));
  const told = code.includes("/* reflow:") ? " (reported)" : "";
  const compile = [
    "-std=gnu11",
    "-O1",
    "-Werror=uninitialized",
    "-fwrapv",
    "-fno-strict-aliasing",
    "-Werror=implicit-function-declaration",
    `${path}.c`,
    `${directory}/ref.o`,
    "-o",
    path,
  ];
  const built = await run(cc, compile);
  if (!built.success) {
    const firstError = (err: string) =>
      err.split("\n").find((l) => l.includes("error:"))?.replace(
        /^.*?error: /,
        "",
      ) ?? "link failed";
    return {
      key,
      status: "uncompilable" + told,
      detail: firstError(built.err),
    };
  }
  const result = await run(path, [], 10000);
  if (result.success) return { key, status: "ok", detail: "" };
  // Output that reads an unset value can hang in one run and return in another.
  const detail = result.signal === "SIGALRM" ? "hang" : result.signal ?? "";
  return { key, status: "wrong" + told, detail: result.out || detail };
}

function printAudit(outcomes: Outcome[]) {
  for (const reported of [false, true]) {
    const groups = new Map<string, string[]>();
    for (const { key, status, detail } of outcomes) {
      if (status === "ok" || status.endsWith("(reported)") !== reported) {
        continue;
      }
      const reason = status.split(" ")[0] + " — " + detail;
      const group = groups.get(reason) ?? [];
      group.push(key);
      groups.set(reason, group);
    }
    console.log(
      reported ? "With a decompiler warning" : "Without a decompiler warning",
    );
    for (
      const [reason, keys] of [...groups].sort((a, b) =>
        b[1].length - a[1].length
      )
    ) {
      console.log(`  ${keys.length} × ${reason}\n    ${keys.join(", ")}`);
    }
  }
}

let failed = false;
try {
  await Deno.writeTextFile(
    `${directory}/ref.c`,
    source.replace(/\bf_/g, "ref_"),
  );
  const reference = await run(cc, [
    "-std=gnu11",
    "-O1",
    "-Werror=uninitialized",
    "-fwrapv",
    "-c",
    `${directory}/ref.c`,
    "-o",
    `${directory}/ref.o`,
  ]);
  if (!reference.success) throw Error(reference.err);

  const outputs = new Map(
    await pool(fixtures, async (fixture) => {
      const { object, samples } = fixture;
      const names = samples.map((s) => s.name).filter((name) =>
        selected(`${object}:${name}`)
      );
      return [
        object,
        names.length ? await decompile(fixture, names) : new Map(),
      ] as const;
    }),
  );
  const jobs = fixtures.flatMap(({ object, samples }) =>
    samples.filter((s) => selected(`${object}:${s.name}`)).map((sample) => ({
      object,
      sample,
    }))
  );
  if (!jobs.length) throw Error(`no sample matches ${filters.join(", ")}`);
  const outcomes = await pool(
    jobs,
    ({ object, sample }) =>
      check(object, sample, outputs.get(object)?.get(sample.name)),
  );

  for (const { key, status, detail } of outcomes) {
    if (status === "ok") continue;
    failed = true;
    console.log(`FAIL ${key}: ${status}${detail ? ` (${detail})` : ""}`);
  }
  if (audit && failed) printAudit(outcomes);
  const count = (test: (status: string) => boolean) =>
    outcomes.filter((outcome) => test(outcome.status)).length;
  const good = count((status) => status === "ok");
  console.log(
    `differential: ${good} of ${outcomes.length} equivalent, ${
      outcomes.length - good
    } failures`,
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
if (failed) Deno.exit(1);
