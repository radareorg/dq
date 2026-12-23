#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Decompile small functions, compile the result again and compare it with the
// original source on thousands of inputs. A golden file only shows that the
// output did not change. This shows whether it computes the same value.
//
//   check-differential.ts [--update | --audit] [--show] [filter...]
//
// A filter is a substring of <object>:<function>, such as x86_64-O2:f_gcd.
// Failures listed in known.json do not fail the run. New ones and wrong
// entries do, so run with --update after fixing or accepting a change.

const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const corpus = new URL("../bin/differential/", import.meta.url).pathname;
const knownPath = `${corpus}known.json`;
const flags = new Set(Deno.args.filter((arg) => arg.startsWith("--")));
const filters = Deno.args.filter((arg) => !arg.startsWith("--"));
const update = flags.has("--update");
const show = flags.has("--show");
const audit = flags.has("--audit");
if (audit && update) throw Error("--audit cannot update the baseline");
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
  probe?: string;
}

const C_TYPES: Record<string, string> = {
  i32: "int32_t",
  u32: "uint32_t",
  i64: "int64_t",
  u64: "uint64_t",
};

const source = await Deno.readTextFile(`${corpus}differential.c`);
const samples: Sample[] = [
  ...source.matchAll(/^N (\w+) (f_\w+)\((\w+) a,\s*(\w+) b\)/gm),
].map(([, result, name, left, right]) => ({
  name,
  result: C_TYPES[result],
  left: C_TYPES[left],
  right: C_TYPES[right],
}));
const objects: string[] = [];
for await (const entry of Deno.readDir(corpus)) {
  if (entry.name.endsWith(".so")) objects.push(entry.name.slice(0, -3));
}
objects.sort();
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
  object: string,
  names: string[],
): Promise<Map<string, string>> {
  const script = `${directory}/${object}.r2`;
  await Deno.writeTextFile(
    script,
    [
      "aa",
      "pdqe.lang=c",
      "pdqe.recompile=true",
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
    `${corpus}${object}.so`,
  ], 90000);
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
  extraArgument = false,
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
    ${result} got = (${result})dec_${id}(a, b${extraArgument ? ", 0" : ""});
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
    "-w",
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
    let probe: string | undefined;
    // Keep the decompiled body and primary result intact. If a third
    // inferred parameter is unused, supply a dummy argument in a second
    // driver to expose problems hidden by the signature mismatch.
    const extra = new RegExp(
      `\\bdec_${own}\\([^,()]+,[^,()]+,[^,()]+\\barg3\\s*\\)\\s*\\{`,
    );
    if (audit && extra.test(body) && body.match(/\barg3\b/g)?.length === 1) {
      await Deno.writeTextFile(`${path}.c`, program + driver(sample, true));
      const builtAgain = await run(cc, [
        ...compile.filter((flag) => flag !== "-w"),
        "-Werror=uninitialized",
      ]);
      if (!builtAgain.success) probe = firstError(builtAgain.err);
      else {
        const trial = await run(path, [], 10000);
        probe = trial.success
          ? "matched 4000 inputs"
          : trial.out || trial.signal || "execution failed";
      }
    }
    return {
      key,
      status: "uncompilable" + told,
      detail: firstError(built.err),
      probe,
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
    const probes: string[] = [];
    for (const { key, status, detail, probe } of outcomes) {
      if (status === "ok" || status.endsWith("(reported)") !== reported) {
        continue;
      }
      const reason = status.split(" ")[0] + " — " + detail;
      const group = groups.get(reason) ?? [];
      group.push(key);
      groups.set(reason, group);
      if (probe) probes.push(key + " — " + probe);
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
    if (probes.length) {
      console.log(
        "  Diagnostic reruns with unused arg3 set to zero\n    " +
          probes.join("\n    "),
      );
    }
  }
}

let failed = false;
try {
  await Deno.writeTextFile(
    `${directory}/ref.c`,
    source.replace(/\bf_/g, "ref_").replace(/^.*\b_start\b.*$/m, ""),
  );
  const reference = await run(cc, [
    "-std=gnu11",
    "-O1",
    "-w",
    "-fwrapv",
    "-c",
    `${directory}/ref.c`,
    "-o",
    `${directory}/ref.o`,
  ]);
  if (!reference.success) throw Error(reference.err);

  const known: Record<string, string> = JSON.parse(
    await Deno.readTextFile(knownPath).catch(() => "{}"),
  );
  const outputs = new Map(
    await pool(objects, async (object) => {
      const names = samples.map((s) => s.name).filter((name) =>
        selected(`${object}:${name}`)
      );
      return [
        object,
        names.length ? await decompile(object, names) : new Map(),
      ] as const;
    }),
  );
  const jobs = objects.flatMap((object) =>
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
    const expected = known[key] ?? "ok";
    if (status === expected && !(show && status !== "ok")) continue;
    const text = `${key}: ${status}${detail ? ` (${detail})` : ""}`;
    if (status === expected) console.log(`KNOWN ${text}`);
    else if (update) console.log(`UPDATE ${text}, was ${expected}`);
    else {
      failed = true;
      console.log(`FAIL ${text}, expected ${expected}`);
    }
  }
  if (audit) printAudit(outcomes);
  if (update) {
    for (const { key, status } of outcomes) {
      if (status === "ok") delete known[key];
      else known[key] = status;
    }
    const sorted = Object.fromEntries(Object.entries(known).sort());
    await Deno.writeTextFile(knownPath, JSON.stringify(sorted, null, 2) + "\n");
  }
  const count = (test: (status: string) => boolean) =>
    outcomes.filter((outcome) => test(outcome.status)).length;
  const good = count((status) => status === "ok");
  const silent = count((status) =>
    status !== "ok" && !status.endsWith("(reported)")
  );
  console.log(
    `differential: ${good} of ${outcomes.length} equivalent, ` +
      `${outcomes.length - good} known or new failures, ` +
      `${silent} of them without a warning in the output`,
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
if (failed) {
  console.error(
    "differential: results changed, see FAIL lines (--update accepts them)",
  );
  Deno.exit(1);
}
