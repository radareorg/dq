#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Compile exactly what a user can redirect from pdq or pdql in recompile mode.
const root = new URL("../", import.meta.url).pathname;
const out = `${root}.out/roundtrip`;
const plugin = Deno.env.get("PLUGIN") || `${root}../r2dq.r2.js`;
const cc = Deno.env.get("CC") || "cc";
const r2 = Deno.env.get("R2") || "r2";
const arch = Deno.build.arch === "aarch64"
  ? "arm64"
  : Deno.build.arch === "x86_64"
  ? "x64"
  : Deno.build.arch;
const host = `${Deno.build.os}-${arch}`;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

type Output = Pick<Deno.CommandOutput, "code" | "stdout" | "stderr">;
type Run = { args: string[]; expected: Output };

interface Fixture {
  name: string;
  binary: string;
  runs: { args: string[]; stdout: string; code: number }[];
  platforms?: string[];
  tailCalls?: boolean;
}

const fixtures: Fixture[] = [
  {
    name: "hello-world",
    binary: "hello",
    runs: [{ args: [], stdout: "Hello World\n", code: 0 }],
  },
  {
    name: "hello-param",
    binary: "hello",
    // Both arms join the printf tail in main, as in hello-param.yaml.
    tailCalls: false,
    runs: [
      { args: [], stdout: "Hello World\n", code: 0 },
      { args: [""], stdout: "Hello \n", code: 0 },
      { args: ["Món %s", "ignored"], stdout: "Hello Món %s\n", code: 0 },
    ],
  },
  {
    name: "ifelse",
    binary: "ifelse",
    runs: [
      { args: ["a", "b"], stdout: "Two\n", code: 0 },
      { args: ["a", "b", "c"], stdout: "One\n", code: 0 },
    ],
  },
  ...["loop-for", "loop-while"].map((name) => ({
    name,
    binary: name,
    runs: [{ args: [], stdout: "Count 0\nCount 1\nCount 2\n", code: 3 }],
  })),
  {
    name: "exit-negative",
    binary: "exit",
    platforms: ["linux-x64", "linux-arm64"],
    runs: [{ args: [], stdout: "", code: 255 }],
  },
];

async function run(command: string, args: string[], program = false) {
  const result = await new Deno.Command(command, {
    args,
    stdin: "null",
    signal: AbortSignal.timeout(program ? 3000 : 30000),
  }).output();
  if (result.signal || (!program && !result.success)) {
    throw Error(
      `${command} ${args.join(" ")} exited with ${
        result.signal ?? result.code
      }\n${decoder.decode(result.stderr)}`,
    );
  }
  return result;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function describe({ code, stdout, stderr }: Output) {
  return JSON.stringify({
    code,
    stdout: decoder.decode(stdout.slice(0, 512)),
    stderr: decoder.decode(stderr.slice(0, 512)),
  });
}

async function checkProgram(path: string, runs: Run[]) {
  for (const { args, expected } of runs) {
    const result = await run(path, args, true);
    if (
      result.code !== expected.code ||
      !sameBytes(result.stdout, expected.stdout) ||
      !sameBytes(result.stderr, expected.stderr)
    ) {
      throw Error(
        `${path} ${JSON.stringify(args)}\nexpected ${
          describe(expected)
        }\nreceived ${describe(result)}`,
      );
    }
  }
}

let programs = 0, executions = 0;
async function roundtrip(
  name: string,
  binary: string,
  runs: Run[],
  options: { tailCalls?: boolean; targets?: string } = {},
) {
  const source = `${out}/${name}.c`;
  const command = options.targets ? `pdql ${options.targets} main` : "pdq main";
  const result = await run(r2, [
    "-NN",
    "-e",
    "scr.color=0",
    "-e",
    "bin.relocs.apply=true",
    ...options.tailCalls === false ? ["-e", "anal.jmp.tailcall=false"] : [],
    "-i",
    plugin,
    "-qc",
    `aaa;pdqe.export=false > /dev/null;pdqe.recompile=true > /dev/null;${command}`,
    binary,
  ]);
  await Deno.writeFile(source, result.stdout);
  for (const opt of ["-O0", "-O2"]) {
    const executable = `${out}/${name}${opt}`;
    await run(cc, [
      "-std=c11",
      "-Wall",
      "-Werror",
      opt,
      source,
      "-o",
      executable,
    ]);
    await checkProgram(executable, runs);
    executions += runs.length;
  }
  programs++;
  console.log(`PASS ${name} (-O0, -O2)`);
}

await Deno.mkdir(out, { recursive: true });
for (const fixture of fixtures) {
  const { name, binary, tailCalls } = fixture;
  const prefix = `${root}bin/${name}/${binary}`;
  const platforms = fixture.platforms ?? ["darwin-arm64", "linux-x64"];
  // Both binaries implement the same contract. Execute only the host original.
  const runs = fixture.runs.map(({ args, stdout, code }) => ({
    args,
    expected: {
      code,
      stdout: encoder.encode(stdout),
      stderr: new Uint8Array(),
    },
  }));
  if (platforms.includes(host)) await checkProgram(`${prefix}-${host}`, runs);
  for (const platform of platforms) {
    await roundtrip(`${name}-${platform}`, `${prefix}-${platform}`, runs, {
      tailCalls,
    });
  }
}

// These program specs have no committed binaries. Build fresh host inputs.
const prefix = Deno.build.os === "darwin" ? "sym._" : "sym.";
// Exercise all eight values of argc & 7, including zero and both defaults.
const selectors = Array.from(
  { length: 8 },
  (_, n) => Array<string>(n).fill("a"),
);
const calls = ["-O1", "-fno-optimize-sibling-calls"];
const fibonacci = [[], ["a"], ["a", "b", "c"], Array<string>(9).fill("a")];
for (
  const program of [
    {
      source: "returns/return-assign.c",
      flags: ["-O0"],
      inputs: [[], ["arg"]],
    },
    {
      source: "returns/return-chain.c",
      flags: calls,
      targets: `${prefix}add_one ${prefix}double_value`,
      inputs: [[], ["a", "b", "c"]],
    },
    {
      source: "one-arg-sig/one-arg-sig.c",
      flags: ["-O0", "-g"],
      targets: "dbg.classify",
      inputs: [[], ["arg"]],
    },
    {
      source: "recursion/recursion.c",
      flags: calls,
      targets: `${prefix}fib`,
      inputs: fibonacci,
    },
    {
      // Allow the compiler to turn the second recursive call into a loop.
      name: "recursion-optimized",
      source: "recursion/recursion.c",
      flags: ["-O1"],
      targets: `${prefix}fib`,
      inputs: fibonacci,
    },
    {
      source: "roundtrip/helpers.c",
      flags: calls,
      targets: `${prefix}square ${prefix}increment ${prefix}combine`,
      inputs: [[], ["a"], ["a", "b", "c"]],
    },
    {
      source: "roundtrip/dispatch.c",
      flags: ["-Oz"],
      inputs: selectors,
    },
    {
      source: "switches/switch-fallthrough.c",
      flags: ["-Oz"],
      inputs: selectors,
    },
    {
      source: "roundtrip/buffer.c",
      // Keep the libc calls visible even on systems with fortified headers.
      flags: ["-O0", "-g", "-D_FORTIFY_SOURCE=0", "-fno-builtin"],
      inputs: selectors,
    },
    {
      source: "struct-byval-arg/struct-byval-arg.c",
      flags: ["-O0", "-g"],
      targets: "dbg.consume",
      inputs: [[], ["a"], ["a", "b", "c"]],
    },
    {
      source: "struct-field/struct-field.c",
      flags: ["-O0", "-g", "-fno-stack-protector"],
      targets: "dbg.manhattan",
      inputs: [[], ["a"], ["a", "b", "c"]],
    },
    {
      source: "struct-access/struct-access.c",
      flags: ["-O0", "-g", "-fno-stack-protector"],
      targets: "dbg.probe",
      inputs: [[], ["a"], ["a", "b", "c"]],
    },
    {
      source: "roundtrip/format.c",
      flags: ["-O0", "-g"],
      inputs: [[], [""], ["%s %%"], ["Món", "b", "c"]],
    },
  ]
) {
  const { source, flags, inputs, targets } = program;
  const name = program.name ?? source.split("/").at(-1)!.replace(/\.c$/, "");
  const original = `${out}/${name}-original`;
  await run(cc, ["-std=c11", ...flags, `${root}bin/${source}`, "-o", original]);
  const runs: Run[] = [];
  for (const args of inputs) {
    runs.push({ args, expected: await run(original, args, true) });
  }
  await roundtrip(name, original, runs, { targets });
}
console.log(
  `PASS ${programs} C roundtrips, ${executions} rebuilt program runs`,
);
