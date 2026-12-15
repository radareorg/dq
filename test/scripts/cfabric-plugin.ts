// Use the checked-in executable even on hosts with a different architecture.
const [r2, library, bundle] = Deno.args;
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

const info = JSON.parse(run(false, load, "pdqinfo"));
if (
  info.name !== JSON.parse(expected).name ||
  typeof info.attributes.raw !== "string"
) {
  throw Error("Native TypeScript failed to read the current function");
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
