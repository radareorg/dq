// Use the checked-in executable even on hosts with a different architecture.
const [r2, library, bundle] = Deno.args;
const binary = "test/bin/hello-world/hello-linux-x64";
const load = `L ${library}`;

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
const actual = run(false, load, "dqcfj main");
if (actual !== expected || !JSON.parse(actual).code.includes("Hello World")) {
  throw Error(`CFabric and pdq disagree\n${actual}\n${expected}`);
}

const info = JSON.parse(run(false, load, "dqcfinfo"));
if (
  info.name !== JSON.parse(expected).name ||
  typeof info.attributes.raw !== "string"
) {
  throw Error("Native TypeScript failed to read the current function");
}

const help = run(false, load, "dqcf?", "dqcfe?", "dqcfz");
if (
  !help.includes("dqcfinfo") || !help.includes("dqcfe.lang") ||
  !help.includes("Use dqcf?") || help.includes("pdq")
) {
  throw Error(`Wrong command prefix in help\n${help}`);
}

// Keep both plugins loaded. The engine is private to the CFabric session
// and its settings should reset when the shared library is reloaded.
const settings = run(
  true,
  load,
  "dqcfe.lang=python",
  "dqcfe.lang",
  "pdqe.lang",
  "L-r2dq_cfabric",
  load,
  "dqcfe.lang",
);
if (settings !== "lang = python\nlang = python\nlang = C\nlang = C") {
  throw Error(`Unexpected settings across plugin lifetimes\n${settings}`);
}
console.log(
  "PASS CFabric plugin decompilation, native metadata, coexistence and reload",
);
