// Sweep both verification commands in one analysis session, with a separate
// row per function. A successful scoped check counts once regardless of how
// many register obligations it emits.
import type { Contract } from "../../src/verify/Contract.ts";
const [r2 = "r2", bundle = "r2dq.r2.js"] = Deno.args;
const decoder = new TextDecoder();
function run(commands: string) {
  const result = new Deno.Command(r2, {
    args: [
      "-NN",
      "-q",
      "-e",
      "scr.color=0",
      "-i",
      bundle,
      "-c",
      "aaa;" + commands,
      "/bin/ls",
    ],
  }).outputSync();
  if (!result.success) throw Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}
interface Entry {
  addr: number;
  name: string;
  size: number;
}
function entries(data: string): Entry[] {
  const f: Entry[] = JSON.parse(data);
  if (
    !f.length || f.some((x) => !Number.isSafeInteger(x.addr) || x.addr < 0) ||
    new Set(f.map((x) => x.addr)).size !== f.length
  ) throw Error("invalid function list");
  return f.sort((a, b) => a.addr - b.addr);
}
function classify(mode: string, lines: string[]) {
  const first = lines[0];
  if (lines.some((l) => l.includes("radius2 --solve failed"))) {
    throw Error(lines.join("\n"));
  }
  if (lines.some((l) => l.startsWith("REFUTED "))) return "REFUTED";
  if (lines.some((l) => l.startsWith("INCONCLUSIVE "))) return "INCONCLUSIVE";
  if (mode === "pdqvi") {
    const c: Contract = JSON.parse(lines.join("\n"));
    for (
      const k of [
        "wrapper",
        "callSetup",
        "flow",
        "prologue",
        "early",
        "tail",
      ] as const
    ) if (c[k]) return k;
    if (c.returns !== undefined) return "return";
  } else if (
    lines.length && lines.every((l) => l.startsWith("PROVED decompiled "))
  ) {
    if (first.includes("wrapper BL")) return "wrapper";
    if (first.includes("call setup only")) return "callSetup";
    if (first.includes("all exits")) return "flow";
    if (first.includes("prologue only")) return "prologue";
    if (first.includes("early returns")) return "early";
    if (first.includes("AST tail")) return "tail";
    if (first.includes("AST returns")) return "return";
  }
  throw Error("unexpected " + mode + " output " + lines.join("\n"));
}
const functions = entries(run("aflj"));
const modes = ["pdqvi", "pdqvd"];
const addr = (f: Entry) => "0x" + f.addr.toString(16);
const commands = functions.flatMap(
  (f) => [
    "s " + addr(f),
    ...modes.flatMap((mode) => ["?e BEGIN " + addr(f) + " " + mode, mode]),
  ],
);
Deno.mkdirSync("build", { recursive: true });
const script = Deno.makeTempFileSync({ dir: "build", suffix: ".r2" });
let raw: string;
try {
  Deno.writeTextFileSync(script, [...commands, "?e END", ""].join("\n"));
  raw = run("aflj;. " + script);
} finally {
  Deno.removeSync(script);
}
if (!raw.endsWith("\nEND")) throw Error("incomplete verification run");
const parts = raw.slice(0, -4).split(/^BEGIN /m);
const analyzed = entries(parts.shift()!);
if (
  analyzed.length !== functions.length ||
  analyzed.some((f, i) => f.addr !== functions[i].addr) ||
  parts.length !== functions.length * modes.length
) throw Error("function inventory changed");
const counts = new Map<string, number>();
const rows = [[
  "Address",
  "Function",
  "Kind",
  "Bytes",
  "pdqvi scope",
  "pdqvd scope",
  "pdqvi output",
  "pdqvd output",
]];
let failures = 0;
for (const f of analyzed) {
  const kind = f.name.startsWith("sym.imp.") ? "import" : "local";
  const scopes = [], outputs = [];
  for (const mode of modes) {
    const [tag, ...lines] = parts.shift()!.trim().split(/\r?\n/);
    if (tag !== addr(f) + " " + mode || !lines.length) {
      throw Error("missing " + mode + " at " + addr(f));
    }
    const status = classify(mode, lines);
    if (status === "REFUTED") failures++;
    const key = [kind, mode, status].join(" ");
    counts.set(key, (counts.get(key) ?? 0) + 1);
    scopes.push(status);
    outputs.push(lines.join(" / "));
  }
  rows.push([addr(f), f.name, kind, String(f.size), ...scopes, ...outputs]);
}
const report = "build/ls-verification.tsv";
Deno.writeTextFileSync(
  report,
  rows.map((row) => row.map((s) => s.replace(/[\t\r\n]/g, " ")).join("\t"))
    .join("\n") + "\n",
);
console.log(analyzed.length + " functions in " + report);
for (const [key, n] of [...counts].sort()) console.log(key, n);
if (failures) Deno.exitCode = 1;
