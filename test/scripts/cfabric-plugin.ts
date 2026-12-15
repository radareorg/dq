// Use the checked-in executable even on hosts with a different architecture.
const [r2, library, bundle, engine, check] = Deno.args;
const binary = "test/bin/hello-world/hello-linux-x64";
const load = `L ${library}`;
const unload = "L-r2dq_cfabric";

function run(standard: boolean, ...commands: string[]): string {
  const result = new Deno.Command(r2, {
    args: [
      "-NN",
      "-q",
      "-e",
      "scr.color=false",
      ...(standard ? ["-i", bundle] : []),
      "-c",
      "aaa; s main",
      ...commands.flatMap((cmd) => ["-c", cmd]),
      binary,
    ],
  }).outputSync();
  const decoder = new TextDecoder();
  if (!result.success) throw Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

const expected = run(true, "pdqj main");
const actual = run(false, load, "pdqj main");
if (actual !== expected || !JSON.parse(actual).code.includes("Hello World")) {
  throw Error(`CFabric and JS disagree\n${actual}\n${expected}`);
}

const plain = run(false, load, "pdq");
if (!plain.includes("Hello World") || plain !== run(true, "pdq")) {
  throw Error(`Unexpected pdq output at the current seek\n${plain}`);
}
if (run(false, load, `pdq. ${JSON.stringify(check)}`) !== engine) {
  throw Error("Unexpected engine or incorrect native analysis data");
}

for (const seek of ["s main", "s main+1"]) {
  const [fn] = JSON.parse(run(false, seek, "afij"));
  const info = JSON.parse(run(false, load, seek, "pdqinfo"));
  if (info.name !== fn.name || info.attributes.raw !== fn.attrs) {
    throw Error(`Native function metadata disagrees with afij after ${seek}`);
  }
}
if (run(false, load, "s 0", "pdqinfo") !== "No function at the current seek") {
  throw Error("Native function lookup returned a function outside its blocks");
}

// Add a session-local call reference. Query the native handler first because
// afij itself refreshes the recursive flag as a side effect of counting calls.
const selfCall = "axC main @ main+1";
const recursive = JSON.parse(run(false, load, selfCall, "pdqinfo"));
if (
  !recursive.attributes.recursive ||
  run(false, load, selfCall, "pdq") !== run(true, selfCall, "pdq")
) {
  throw Error("Native analysis did not refresh the recursive attribute");
}

const help = run(false, load, "pdq?", "pdqe?", "pdqz");
if (
  !help.includes("CFabric") || !help.includes("pdqinfo") ||
  !help.includes("pdqe.lang") || !help.includes("Use pdq?")
) {
  throw Error(`Wrong command prefix in help\n${help}`);
}

// The registered pdq command takes precedence over the JS callback. Give
// the JS plugin a distinct setting so accidentally calling it is visible.
const settings = run(
  true,
  "pdqe.lang=python",
  load,
  "Lcc pdq",
  "pdqe.lang",
  "pdqe.lang=swift",
  unload,
  "Lcc pdq",
  "pdqe.lang",
  load,
  "pdqe.lang",
);
if (
  settings !==
    "lang = python\npdq\nlang = C\nlang = swift\nlang = python\nlang = C"
) {
  throw Error(`Unexpected settings across plugin lifetimes\n${settings}`);
}
const reverse = run(false, load, `. ${bundle}`, "pdq?", unload, "pdq?");
if (
  !reverse.startsWith("r2dq (CFabric core plugin)") ||
  !reverse.includes("Usage: pdq[")
) {
  throw Error(`Wrong handler when loading JS second\n${reverse}`);
}
console.log(
  "PASS pdq dispatch, decompilation, native metadata, both load orders and reload",
);
