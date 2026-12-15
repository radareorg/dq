// Use r2's internal timer to exclude process startup, analysis and Deno.
const [r2, library, bundle, infoBundle, extra, requested, baseline] = Deno.args;
if (requested && requested !== "pdq" && requested !== "pdqj") {
  throw Error("BENCH_CMD must be pdq or pdqj");
}
if (baseline === library) {
  throw Error("Save the baseline plugin to a separate directory");
}
const decompile = requested === "pdq" ? "pdq" : "pdqj main";
const hello = "test/bin/hello-world/hello-linux-x64";

function measure(binary: string, load: string, cmd: string, repeats: number) {
  const result = new Deno.Command(r2, {
    args: [
      "-NN",
      "-q",
      "-e",
      "scr.color=false",
      "-c",
      "aaa; s main",
      "-c",
      "?t " + load,
      ...Array(repeats + 1).fill(cmd).flatMap((c) => ["-c", "?t " + c]),
      binary,
    ],
  }).outputSync();
  const decoder = new TextDecoder();
  const parts = decoder.decode(result.stdout).split(/^(\d+\.\d+)\r?$/m);
  const times = parts.filter((_, i) => i % 2).map((s) => Number(s) * 1000);
  const outputs = parts.filter((_, i) => i > 0 && i % 2 === 0).slice(0, -1)
    .map((s) => s.trim());
  if (
    !result.success || times.length !== repeats + 2 ||
    outputs.some((s) =>
      !s || (cmd === "pdq" ? !s.includes("{") : !JSON.parse(s).name)
    )
  ) {
    throw Error("Failed to time " + cmd + "\n" + decoder.decode(result.stderr));
  }
  const [loadMs, firstMs, ...warm] = times;
  return { loadMs, firstMs, warm, outputs };
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
}

function compare(
  binary: string,
  rounds: number,
  repeats: number,
  info = false,
) {
  const command = info ? "pdqinfo" : decompile;
  const reference = () =>
    measure(
      binary,
      baseline ? "L " + baseline : ". " + (info ? infoBundle : bundle),
      command,
      repeats,
    );
  const cf = () => measure(binary, "L " + library, command, repeats);
  const referenceRuns: ReturnType<typeof measure>[] = [];
  const cfRuns: ReturnType<typeof measure>[] = [];
  // Alternate which plugin runs first. Give each a fresh, identical r2 session
  // since decompilation may rename a function or change its metadata.
  for (let i = 0; i < rounds; i++) {
    const [a, b] = i % 2 ? [cf(), reference()] : [reference(), cf()];
    if (a.outputs.some((s, j) => s !== b.outputs[j])) {
      throw Error("Plugin outputs differ for " + binary);
    }
    referenceRuns.push(i % 2 ? b : a);
    cfRuns.push(i % 2 ? a : b);
  }
  console.log(
    binary,
    command,
    rounds,
    "sessions per plugin,",
    rounds * repeats,
    "warm calls per plugin",
  );
  function report(
    label: string,
    values: (run: ReturnType<typeof measure>) => number[],
  ) {
    const a = median(referenceRuns.flatMap(values));
    const b = median(cfRuns.flatMap(values));
    console.log(
      label,
      baseline ? "baseline" : "JS",
      a.toFixed(3),
      "ms, CFabric",
      b.toFixed(3),
      "ms,",
      (a / b).toFixed(2) + "x",
      "time change",
      ((b / a - 1) * 100).toFixed(1) + "%",
    );
  }
  if (!info) {
    report("Load", (r) => [r.loadMs]);
    report("First call", (r) => [r.firstMs]);
    report("Load + first call", (r) => [r.loadMs + r.firstMs]);
  }
  report("Warm", (r) => r.warm);
}

console.log("Median r2 command times, excluding analysis");
compare(hello, 4, 6);
compare("test/bin/loop-for/loop-for-linux-x64", 4, 6);
compare(hello, 4, 100, true);
if (extra) compare(extra, 2, 4);
