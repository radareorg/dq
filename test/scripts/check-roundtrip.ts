#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Compile exactly what a user can redirect from pdq or pdql in recompile mode.
const root = new URL("../", import.meta.url).pathname;
const out = `${root}.out/roundtrip`;
const plugin = Deno.env.get("PLUGIN") || `${root}../r2dq.r2.js`;
const cc = Deno.env.get("CC") || "cc";
const cxx = Deno.env.get("CXX") || "c++";
const swiftc = Deno.env.get("SWIFTC") || "swiftc";
const go = Deno.env.get("GO") || "go";
const swiftFlags = ["-module-cache-path", `${out}/swift-modules`];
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
type Run = {
  args: string[];
  stdin?: string;
  expected: Output | ((argv0: string) => Output);
};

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

async function run(
  command: string,
  args: string[],
  program = false,
  timeout = 30000,
  stdin?: string,
) {
  const child = new Deno.Command(command, {
    args,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
    env: command === go ? { CGO_ENABLED: "0" } : undefined,
    signal: AbortSignal.timeout(
      program ? 3000 : command === swiftc || command === go ? 120000 : timeout,
    ),
  }).spawn();
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(encoder.encode(stdin));
    await writer.close();
  }
  const result = await child.output();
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
  for (const { args, stdin, expected: output } of runs) {
    const expected = typeof output === "function" ? output(path) : output;
    const result = await run(path, args, true, undefined, stdin);
    if (
      result.code !== expected.code ||
      !sameBytes(result.stdout, expected.stdout) ||
      !sameBytes(result.stderr, expected.stderr)
    ) {
      throw Error(
        `${path} ${JSON.stringify({ args, stdin })}\nexpected ${
          describe(expected)
        }\nreceived ${describe(result)}`,
      );
    }
  }
}

function crackmeRuns(language: "c" | "swift"): Run[] {
  const password = language === "c" ? "r2strcmp!" : "r2swift!";
  const output = (code: number, stdout: string, stderr = "") => ({
    code,
    stdout: encoder.encode(stdout),
    stderr: encoder.encode(stderr),
  });
  const ok = "Password OK :)\n";
  const bad = "Invalid Password!\n";
  const prompt = "Password: ";
  return [
    { args: [password], expected: output(0, ok) },
    { args: ["short"], expected: output(1, bad) },
    { args: ["abcdefgh"], expected: output(1, bad) },
    { args: ["🌎🌎"], expected: output(1, bad) },
    { args: [], expected: output(1, prompt + bad) },
    { args: [], stdin: "wrong\n", expected: output(1, prompt + bad) },
    { args: [], stdin: password + "\n", expected: output(0, prompt + ok) },
    { args: [], stdin: password + "\r\n", expected: output(0, prompt + ok) },
    { args: [], stdin: password, expected: output(0, prompt + ok) },
    {
      args: ["a", "b"],
      expected: language === "c"
        ? (argv0) => output(2, "", `Usage: ${argv0} [password]\n`)
        : output(2, "Usage: crackme [password]\n"),
    },
  ];
}

const defaults = ["c", "cpp", "swift", "go"] as const;
const supported = [...defaults, "java", "kotlin"] as const;
type Language = typeof defaults[number];
const languages: readonly string[] = Deno.args.length ? Deno.args : defaults;
for (const language of languages) {
  if (!supported.some((item) => item === language)) {
    throw Error(`Unknown language ${language}`);
  }
}

// Use the original mangled symbols to disambiguate overloads and methods.
// Only numeric addresses from the symbol table enter the pdql command.
async function addresses(binary: string, names: string[]) {
  const result = await run(r2, [
    "-NN",
    "-e",
    "scr.color=0",
    "-qc",
    "isj",
    binary,
  ]);
  const symbols: { name: string; vaddr: number; is_imported: boolean }[] = JSON
    .parse(decoder.decode(result.stdout));
  return names.map((name) => {
    const matches = symbols.filter((s) =>
      !s.is_imported &&
      (s.name === name || s.name === "_" + name)
    );
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0].vaddr)) {
      throw Error(`${binary}: expected one definition of ${name}`);
    }
    return "0x" + matches[0].vaddr.toString(16);
  }).join(" ");
}

async function nativeRuns(binary: string, inputs: string[][]) {
  const runs: Run[] = [];
  for (const args of inputs) {
    runs.push({ args, expected: await run(binary, args, true) });
  }
  return runs;
}

// Keep measurement optional and in-process. Record partial progress as
// well, so failing programs don't disappear from the quality report.
const metrics = Deno.env.get("ROUNDTRIP_METRICS") === "1";
const report = `${out}/quality.jsonl`;
if (metrics) {
  await Deno.mkdir(out, { recursive: true });
  const files = await run("git", [
    "-C",
    root + "..",
    "ls-files",
    "-z",
    "src/*.ts",
  ]);
  let lines = 0;
  for (const file of decoder.decode(files.stdout).split("\0").filter(Boolean)) {
    const source = await Deno.readTextFile(root + "../" + file);
    lines += (source.match(/\n/g)?.length ?? 0) +
      Number(!!source && !source.endsWith("\n"));
  }
  await Deno.writeTextFile(
    report,
    JSON.stringify({ host, productionLines: lines }) + "\n",
  );
}

function indicators(source: string) {
  const count = (re: RegExp) => source.match(re)?.length ?? 0;
  return {
    unresolved: count(/unresolved control flow|__reflow_control_\w+/g),
    helpers: count(/\b(?:runtime\.|swift_|__cxa_|_Unwind_|__reflow_)\w+/g),
    temporaries:
      new Set(source.match(/\b(?:var_|tmp_|local_|[xwr])\d+\b/g)).size,
    casts: count(
      /\b(?:unsafe\.Pointer|unsafeBitCast|(?:static|reinterpret|const|dynamic)_cast|[Uu]?Int(?:8|16|32|64)?|u?int(?:8|16|32|64)(?:_t)?)\s*[(<]|\(\s*(?:u?int(?:8|16|32|64)_t|int|void\s*\*)\s*\)/g,
    ),
  };
}

let programs = 0, executions = 0;
async function roundtrip(
  name: string,
  binary: string,
  runs: Run[],
  options: {
    language?: Language;
    tailCalls?: boolean;
    targets?: string;
    // A separate translation unit exercises recovered library functions.
    driver?: string[];
    // Include the emitted C definitions directly in the test driver.
    cDriver?: string;
  } = {},
) {
  const lang = options.language ?? "c";
  const source = `${out}/${name}.${lang}`;
  const entry = lang === "go" ? "main.main" : "main";
  const targets = options.targets?.split(" ") ?? [];
  if (!options.driver && !options.cDriver) targets.push(entry);
  if (!targets.length) throw Error(`${name}: no functions selected`);
  const command = options.targets
    ? `pdql ${targets.join(" ")}`
    : `pdq ${entry}`;
  // i:go installs function names but can leave empty analysis records.
  // Reanalyze only the selected functions in this temporary r2 session.
  const analysis = lang === "go"
    ? ["i:go apply > /dev/null", ...targets.map((t) => `s ${t};af- $$;af`)]
      .join(";")
    : "aaa";
  const started = performance.now();
  const result = await run(
    r2,
    [
      "-NN",
      "-e",
      "scr.color=0",
      "-e",
      "bin.relocs.apply=true",
      ...options.tailCalls === false ? ["-e", "anal.jmp.tailcall=false"] : [],
      "-i",
      plugin,
      "-qc",
      `${analysis};pdqe.export=false > /dev/null;pdqe.lang=${lang} > /dev/null;pdqe.recompile=true > /dev/null;${command}`,
      binary,
    ],
    false,
    lang === "go" ? 180000 : 30000,
  );
  const elapsedMs = Math.round(performance.now() - started);
  const quality = metrics
    ? {
      name,
      lang,
      elapsedMs,
      ...indicators(decoder.decode(result.stdout)),
      built: 0,
      matched: 0,
    }
    : undefined;
  await Deno.writeFile(source, result.stdout);
  const optimizations = lang === "go"
    ? ["-N -l", "default"]
    : lang === "swift"
    ? ["-Onone", "-O"]
    : ["-O0", "-O2"];
  const compiler = lang === "swift" ? swiftc : lang === "cpp" ? cxx : cc;
  const flags = lang === "swift"
    ? [...swiftFlags, "-warnings-as-errors"]
    : [lang === "cpp" ? "-std=c++17" : "-std=c11", "-Wall", "-Werror"];
  const files = options.cDriver
    ? ["-DREBUILT", "-include", source, options.cDriver]
    : [source, ...options.driver ?? []];
  try {
    if (lang === "go") await run(go, ["vet", "-unsafeptr", ...files]);
    for (const opt of optimizations) {
      const suffix = opt === "default" ? "-default" : opt.replaceAll(" ", "");
      const executable = `${out}/${name}${suffix}`;
      if (lang === "go") {
        await run(go, [
          "build",
          ...opt === "default" ? [] : [`-gcflags=${opt}`],
          "-o",
          executable,
          ...files,
        ]);
      } else {
        await run(compiler, [...flags, opt, ...files, "-o", executable]);
      }
      if (quality) quality.built++;
      await checkProgram(executable, runs);
      if (quality) quality.matched++;
      executions += runs.length;
    }
  } finally {
    if (quality) {
      await Deno.writeTextFile(
        report,
        JSON.stringify({ ...quality, expected: optimizations.length }) + "\n",
        { append: true },
      );
    }
  }
  programs++;
  console.log(`PASS ${name} (${optimizations.join(", ")})`);
}

await Deno.mkdir(out, { recursive: true });
// Use the same Java callers for both languages. Compile the redirected
// files independently of the drivers so missing declarations fail the test.
for (const lang of ["java", "kotlin"]) {
  if (!languages.includes(lang)) continue;
  const dir = `${out}/${lang}`;
  await Deno.mkdir(dir, { recursive: true });
  const javac = Deno.env.get("JAVAC") || "javac";
  await run(javac, ["-d", dir, `${root}scripts/jvm/Arithmetic.java`]);
  const sources: string[] = [];
  for (
    const [binary, name, command] of [
      [
        `${root}bin/kotlin/sample.dex`,
        "Sample",
        "pdql 0xc30 0xc5c 0xc80 0xcb4 0xcfc 0xd4c 0x858 0x7d8 0x7f0 0x898",
      ],
      [`${root}bin/kotlin/more.dex`, "Widget", "pdq 0x1bc0"],
      [`${dir}/com/example/more/Arithmetic.class`, "Arithmetic", "pdql"],
    ]
  ) {
    const source = `${dir}/${name}.${lang === "java" ? "java" : "kt"}`;
    const result = await run(r2, [
      "-NN",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      `aaa;pdqe.export=false > /dev/null;pdqe.lang=${lang} > /dev/null;pdqe.recompile=true > /dev/null;${command}`,
      binary,
    ]);
    await Deno.writeFile(source, result.stdout);
    sources.push(source);
  }
  const classes = await Deno.makeTempDir({ dir });
  const cp = lang === "java" ? classes : `${classes}/sample.jar`;
  if (lang === "java") await run(javac, ["-d", classes, ...sources]);
  else {
    await run(
      Deno.env.get("KOTLINC") || "kotlinc",
      [...sources, "-include-runtime", "-d", cp],
      false,
      120000,
    );
  }
  await run(javac, [
    "-cp",
    cp,
    "-d",
    classes,
    `${root}scripts/jvm/SampleTest.java`,
    `${root}scripts/jvm/WidgetTest.java`,
  ]);
  for (const driver of ["sample.SampleTest", "more.WidgetTest"]) {
    await run(Deno.env.get("JAVA") || "java", [
      "-ea",
      "-cp",
      `${classes}:${cp}`,
      `com.example.${driver}`,
    ]);
    executions++;
  }
  programs++;
  console.log(`PASS ${lang} DEX and JVM class methods`);
}
for (const fixture of languages.includes("c") ? fixtures : []) {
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
  if (!languages.includes("c")) break;
  const { source, flags, inputs, targets } = program;
  const name = program.name ?? source.split("/").at(-1)!.replace(/\.c$/, "");
  const original = `${out}/${name}-original`;
  await run(cc, ["-std=c11", ...flags, `${root}bin/${source}`, "-o", original]);
  await roundtrip(name, original, await nativeRuns(original, inputs), {
    targets,
  });
}

const sources = `${root}bin/roundtrip`;
if (languages.includes("c") && host === "darwin-arm64") {
  const cDriver = `${sources}/integer-driver.c`;
  for (const opt of ["-O0", "-O2"]) {
    const name = "integer-leaves" + opt;
    const binary = `${out}/${name}-original`;
    await run(cc, [
      "-std=c11",
      opt,
      "-include",
      `${sources}/integer-leaves.c`,
      cDriver,
      "-o",
      binary,
    ]);
    const targets = await addresses(binary, [
      "cancel",
      "consecutive",
      "separated",
      "limit",
      "distance",
      "pack",
      "grade",
      "halves",
      "eighths",
      "digits",
    ]);
    await roundtrip(name, binary, await nativeRuns(binary, [[]]), {
      targets,
      cDriver,
    });
  }
}
for (const language of ["c", "swift"] as const) {
  if (!languages.includes(language)) continue;
  const name = `crackme-${language}`;
  const binary = `${sources}/${name}-darwin-arm64`;
  const runs = crackmeRuns(language);
  if (host === "darwin-arm64") await checkProgram(binary, runs);
  const helper = language === "c"
    ? "check_password"
    : "$s7crackme13checkPasswordySbSSF";
  await roundtrip(name, binary, runs, {
    language,
    targets: await addresses(binary, [helper]),
  });
}
if (languages.includes("cpp")) {
  if (host === "darwin-arm64") {
    const guards = `${out}/cpp-guards-original`;
    const guardDriver = `${sources}/guards-main.cpp`;
    await run(cxx, [
      "-std=c++17",
      "-O2",
      "-g",
      `${sources}/guards.cpp`,
      guardDriver,
      "-o",
      guards,
    ]);
    await roundtrip("cpp-guards", guards, await nativeRuns(guards, [[]]), {
      language: "cpp",
      targets: await addresses(guards, [
        "_Z7protecti",
        "_Z7guardedi",
        "_Z7checkedi",
      ]),
      driver: ["-include", `${sources}/guards.hpp`, guardDriver],
    });
    for (const opt of ["-O0", "-O2"]) {
      for (
        const [fixture, symbols] of Object.entries({
          templates: ["_ZN3lab5applyIiEET_RKNS_3BoxIS1_Li3EEES1_"],
          interfaces: ["_Z4sendR6Writeri", "_Z5fetchPK6Readeri"],
        })
      ) {
        const base = `${root}bin/cpp-${fixture}/${fixture}`;
        const name = "cpp-" + fixture + opt;
        const original = `${out}/${name}-original`;
        await run(cxx, [
          "-std=c++17",
          opt,
          "-g",
          base + ".cpp",
          "-o",
          original,
        ]);
        const runs = await nativeRuns(original, [[], ["a"], ["a", "b", "c"]]);
        await roundtrip(name, original, runs, {
          language: "cpp",
          targets: await addresses(original, symbols),
          driver: ["-DREBUILT", "-include", base + ".hpp", base + ".cpp"],
        });
      }
      const visibility = `${out}/cpp-visibility${opt}-original`;
      const dispatch = `${sources}/visibility-main.cpp`;
      await run(cxx, [
        "-std=c++17",
        opt,
        "-g",
        `${sources}/visibility.cpp`,
        dispatch,
        "-o",
        visibility,
      ]);
      await roundtrip(
        "cpp-visibility" + opt,
        visibility,
        await nativeRuns(visibility, [[]]),
        {
          language: "cpp",
          targets: await addresses(visibility, [
            "_ZN3lab4Base5twiceEi",
            "_ZNK3lab4Base6adjustEi",
            "_ZNK3lab4Impl6adjustEi",
          ]),
          driver: ["-include", `${sources}/visibility.hpp`, dispatch],
        },
      );

      const name = "cpp-catches" + opt;
      const original = `${out}/${name}-original`;
      const driver = `${sources}/catches-main.cpp`;
      await run(cxx, [
        "-std=c++17",
        opt,
        "-g",
        `${sources}/catches.cpp`,
        driver,
        "-o",
        original,
      ]);
      const targets = await addresses(original, [
        "_Z8classifyi",
        "_Z12integer_onlyi",
        "_Z8fallbacki",
        "_Z9propagatei",
        "_Z6nestedi",
      ]);
      await roundtrip(name, original, await nativeRuns(original, [[]]), {
        language: "cpp",
        targets,
        driver: ["-include", `${sources}/catches.hpp`, driver],
      });

      for (const outline of opt === "-O2" ? [false, true] : [false]) {
        const suite = "cpp-throws" + opt + (outline ? "-outlined" : "");
        const throws = `${out}/${suite}-original`;
        const check = `${sources}/throws-main.cpp`;
        await run(cxx, [
          "-std=c++17",
          opt,
          "-g",
          ...outline ? [] : ["-mno-outline"],
          `${sources}/throws.cpp`,
          check,
          "-o",
          throws,
        ]);
        await roundtrip(
          suite,
          throws,
          await nativeRuns(throws, [[]]),
          {
            language: "cpp",
            targets: await addresses(throws, [
              "_Z9raise_intv",
              "_Z12raise_doublev",
              "_Z11raise_floatv",
              "_Z10raise_charv",
              "_Z10raise_boolv",
              "_Z9raise_ullv",
              "_Z12raise_customi",
              "_Z11raise_logicv",
              "_Z11raise_rangev",
            ]),
            driver: ["-include", "stdexcept", check],
          },
        );
      }
    }
    const original = `${out}/cpp-streams-original`;
    const driver = `${sources}/streams-main.cpp`;
    await run(cxx, [
      "-std=c++17",
      "-O0",
      "-g",
      `${sources}/streams.cpp`,
      driver,
      "-o",
      original,
    ]);
    const targets = await addresses(original, [
      "_Z4emitRNSt3__113basic_ostreamIcNS_11char_traitsIcEEEEi",
      "_Z6formatRNSt3__113basic_ostreamIcNS_11char_traitsIcEEEEi",
      "_Z7extractRNSt3__113basic_istreamIcNS_11char_traitsIcEEEERiS5_",
      "_Z6reporti",
    ]);
    const runs = await nativeRuns(original, [
      [],
      ["0 0"],
      ["-2147483648 2147483647"],
      ["64 bad"],
      [""],
    ]);
    await roundtrip("cpp-streams", original, runs, {
      language: "cpp",
      targets,
      driver: [driver],
    });
  }
  for (const name of ["hello", "overloads", "counter"]) {
    const original = `${out}/cpp-${name}-original`;
    const methods = name === "counter";
    const driver = `${sources}/counter-main.cpp`;
    const flags = methods
      ? ["-O0", "-g", "-fno-inline"]
      : ["-O1", "-fno-optimize-sibling-calls"];
    await run(cxx, [
      "-std=c++17",
      ...flags,
      `${sources}/${name}.cpp`,
      ...methods ? [driver] : [],
      "-o",
      original,
    ]);
    const targets = methods
      ? await addresses(original, [
        "_ZN7Counter7advanceEv",
        "_ZNK7Counter3getEv",
      ])
      : name === "overloads"
      ? await addresses(original, ["_Z5scorei", "_Z5scoreii"])
      : undefined;
    const runs = await nativeRuns(
      original,
      name === "hello" ? [[]] : [[], ["a"], ["a", "b", "c"]],
    );
    await roundtrip("cpp-" + name, original, runs, {
      language: "cpp",
      targets,
      driver: methods
        ? ["-include", `${sources}/counter.hpp`, driver]
        : undefined,
    });
  }
}

if (languages.includes("swift")) {
  // Vary the flags and both selectors inside the driver so each binary
  // checks all 3,840 paths without thousands of process launches.
  const { swiftRegionProgram } = await import("./swift-regions.ts");
  const source = `${out}/swift-regions.swift`;
  await Deno.writeTextFile(source, swiftRegionProgram());
  for (const opt of ["-Onone", "-O"]) {
    const executable = `${out}/swift-regions${opt}`;
    await run(swiftc, [
      ...swiftFlags,
      "-warnings-as-errors",
      opt,
      source,
      "-o",
      executable,
    ]);
    await run(executable, [], false, 3000);
    executions++;
  }
  programs++;
  console.log("PASS swift-regions (-Onone, -O)");

  // This committed Mach-O input also exercises Swift recovery on Linux.
  const basics = `${root}bin/swift/swift-basics-darwin-arm64`;
  const driver = `${out}/main.swift`;
  await Deno.writeTextFile(
    driver,
    "print(classify(Int(CommandLine.arguments[1])!))\n",
  );
  await roundtrip(
    "swift-classify",
    basics,
    [-1, 0, 1, 9, 10].map((n) => ({
      args: [String(n)],
      expected: {
        code: 0,
        stderr: new Uint8Array(),
        stdout: encoder.encode(
          n === 0 ? "zero\n" : n > 0 && n < 10 ? "small\n" : "big\n",
        ),
      },
    })),
    {
      language: "swift",
      targets: await addresses(basics, ["$s6basics8classifyySSSiF"]),
      driver: [driver],
    },
  );
  const cliRuns = crackmeRuns("swift");
  for (const name of ["swift-cli", "swift-cli-O"]) {
    const binary = `${root}bin/swift/${name}-darwin-arm64`;
    if (host === "darwin-arm64") await checkProgram(binary, cliRuns);
    await roundtrip(name, binary, cliRuns, {
      language: "swift",
      targets: await addresses(binary, ["$s4main13checkPasswordySbSSF"]),
    });
  }
  if (host === "darwin-arm64") {
    for (const name of ["hello", "terminator"]) {
      const original = `${out}/swift-${name}-original`;
      await run(swiftc, [
        ...swiftFlags,
        "-O",
        `${sources}/${name}.swift`,
        "-o",
        original,
      ]);
      await roundtrip(
        "swift-" + name,
        original,
        await nativeRuns(original, [[]]),
        {
          language: "swift",
        },
      );
    }
    // Keep the side-effecting callees in a separate compilation unit so
    // both dense tables and sparse trees survive optimization.
    const dispatch = `${out}/swift-dispatch-original`;
    const dispatchDriver = `${sources}/dispatch/main.swift`;
    await run(swiftc, [
      ...swiftFlags,
      "-O",
      "-module-name",
      "Cases",
      `${sources}/dispatch/dispatch.swift`,
      dispatchDriver,
      "-o",
      dispatch,
    ]);
    await roundtrip(
      "swift-dispatch",
      dispatch,
      await nativeRuns(dispatch, [[]]),
      {
        language: "swift",
        driver: [dispatchDriver],
        targets: await addresses(dispatch, [
          "$s5Cases5denseyS2i_SitF",
          "$s5Cases6sparseyS2i_SitF",
          "$s5Cases6decideySiAA4ModeO_SitF",
          "$s5Cases4ModeO6decideyS2iF",
        ]),
      },
    );
    const switches = await Deno.readTextFile(`${out}/swift-dispatch.swift`);
    if (
      switches.match(/\bswitch /g)?.length !== 4 ||
      !switches.includes("switch self {") ||
      !switches.includes("case .start, .red:") ||
      !switches.includes("case 0, 3:") || !switches.includes("case 1, 200:") ||
      !switches.includes("case .start, .mirror:") ||
      !switches.includes("case .weekend:")
    ) {
      throw Error("missing dense, sparse or enum Swift switch");
    }
    const payload = `${out}/swift-payload-original`;
    const payloadDriver = `${sources}/payload/main.swift`;
    await run(swiftc, [
      ...swiftFlags,
      "-O",
      "-module-name",
      "Cases",
      `${sources}/payload/payload.swift`,
      payloadDriver,
      "-o",
      payload,
    ]);
    await roundtrip("swift-payload", payload, await nativeRuns(payload, [[]]), {
      language: "swift",
      driver: [payloadDriver],
      targets: await addresses(payload, [
        "$s5Cases5eventySiAA5EventOF",
        "$s5Cases6chooseySiAA6ChoiceOF",
        "$s5Cases7guardedySiAA4UnitOF",
        "$s5Cases6bucketySiAA4UnitOF",
        "$s5Cases6singleySiAA3BoxOF",
        "$s5Cases3optyS2iSgF",
        "$s5Cases4pickyS2iSgF",
        "$s5Cases6nestedySiAA6NestedOF",
        "$s5Cases4wrapySiAA4WrapOF",
        "$s5Cases5scoreySiAA5EventOF",
        "$s5Cases5outerySiAA6ChoiceOF",
        "$s5Cases3mixySiAA6ChoiceOF",
        "$s5Cases6taggedySiAA4UnitOF",
        "$s5Cases5namedySiAA6ActionOF",
      ]),
    });
    const patterns = await Deno.readTextFile(`${out}/swift-payload.swift`);
    for (
      const fragment of [
        "case let .point(x:",
        "case let .change(values: (",
        "if case let .pair(",
        " where ",
        "where (value >= 4):",
        "where first(value):",
        "where second(value):",
        "case .some(.none):",
        "case let .some(.other(",
      ]
    ) {
      if (!patterns.includes(fragment)) {
        throw Error("missing Swift pattern " + fragment);
      }
    }
    // Swift can swap the final two arms. The driver checks both sides of 2.
    if (!/where \(value (?:>=|<) 2\):/.test(patterns)) {
      throw Error("missing second Swift bucket guard");
    }
    const recursive = `${out}/swift-recursive-original`;
    const recursiveDriver = `${sources}/recursive/main.swift`;
    const incomplete = `${out}/swift-incomplete.o`;
    await run(cc, [
      "-c",
      `${sources}/recursive/incomplete.s`,
      "-o",
      incomplete,
    ]);
    await run(swiftc, [
      ...swiftFlags,
      "-O",
      "-module-name",
      "Cases",
      `${sources}/recursive/recursive.swift`,
      recursiveDriver,
      incomplete,
      "-o",
      recursive,
    ]);
    await roundtrip(
      "swift-recursive",
      recursive,
      await nativeRuns(recursive, [[]]),
      {
        language: "swift",
        driver: [recursiveDriver],
        targets: await addresses(recursive, [
          "$s5Cases8evaluateySiAA4TreeOF",
          "$s5Cases5solveySiAA4ExprOF",
          "$s5Cases6loggedySiAA4TreeOF",
          "$s5Cases5visitySiAA4TreeOF",
          "$s5Cases5totalySiAA4CalcOF",
          "$s5Cases4foldySiAA4NodeOF",
          "$s5Cases4diffySiAA4TermOF",
          "$s5Cases5sumOfySiAA5MultiOF",
          "$s5Cases7valueOfySiAA5MixedOF",
          "$s5Cases6singleySiAA6SingleOF",
          "$s5Cases5mixedySiAA5MixedOF",
        ]),
      },
    );
    const trees = await Deno.readTextFile(`${out}/swift-recursive.swift`);
    if (
      trees.match(/case let \.difference\(/g)?.length !== 4 ||
      trees.match(/case let \.scaled\(/g)?.length !== 4 ||
      trees.match(/case let \.minus\(/g)?.length !== 3 ||
      !trees.includes("case let .times(child, value)") ||
      !trees.includes("case let .triple(child1, child2, child3)") ||
      trees.match(/case \.failed:/g)?.length !== 3
    ) throw Error("missing recursive or mixed Swift cases");

    // Keep an incomplete dispatch out of the compilable functions above.
    // Check what users see when the second discriminator is absent.
    const partial = await addresses(recursive, [
      "$s5Cases7partialySiAA6SingleOF",
    ]);
    const report = await run(r2, [
      "-NN",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      `aaa;pdqe.lang=swift > /dev/null;pdqj ${partial}`,
      recursive,
    ]);
    const { code, diagnostics }: { code: string; diagnostics?: string[] } = JSON
      .parse(decoder.decode(report.stdout));
    if (
      !diagnostics?.some((d) =>
        d.includes("unknown Swift empty-case discriminator")
      ) ||
      !code.includes("if (") || code.includes("case .") ||
      code.match(/\breturn\b/g)?.length !== 2 ||
      code.match(/\breturn 44\b/g)?.length !== 1
    ) {
      throw Error(
        "lost unresolved Swift dispatch or its payload return\n" + code,
      );
    }
    const strings = `${out}/swift-strings-original`;
    const stringDriver = `${sources}/strings/main.swift`;
    await run(swiftc, [
      ...swiftFlags,
      "-O",
      "-DORIGINAL",
      "-module-name",
      "Cases",
      `${sources}/strings/strings.swift`,
      stringDriver,
      "-o",
      strings,
    ]);
    await roundtrip("swift-strings", strings, await nativeRuns(strings, [[]]), {
      language: "swift",
      driver: [stringDriver],
      targets: await addresses(strings, [
        "$s5Cases3KeyO8rawValueACSgSS_tcfC",
        "$s5Cases4rankySiSSF",
        "$s5Cases4tinyySiSSF",
        "$s5Cases4wordySiSSF",
        "$s5Cases5parseyAA3KeyOSgSSF",
        "$s5Cases5coloryAA3KeyOSgSSF",
        "$s5Cases6lookupySiSSF",
        "$s5Cases7collideySiSSF",
        "$s5Cases7checkedySiSSF",
      ]),
    });
    const keys = await Deno.readTextFile(`${out}/swift-strings.swift`);
    if (
      keys.match(/switch (input|rawValue) \{/g)?.length !== 9 ||
      !/case "yellow":\s*return \.left/.test(keys) ||
      !/case "ink":\s*return \.big/.test(keys) ||
      keys.match(/bucket\(input\)/g)?.length !== 1 ||
      !keys.includes("init?(rawValue: String)") ||
      keys.match(/default:\s+return nil/g)?.length !== 3
    ) throw Error("missing Swift String switch or failable initializer");
    const pairs = `${out}/swift-optional-original`;
    const pairDriver = `${sources}/optional/main.swift`;
    const joins = `${out}/swift-optional-joins.o`;
    await run(cc, ["-c", `${sources}/optional/joins.s`, "-o", joins]);
    await run(swiftc, [
      ...swiftFlags,
      "-O",
      "-DORIGINAL",
      "-whole-module-optimization",
      "-module-name",
      "Shapes",
      `${sources}/optional/pairs.swift`,
      pairDriver,
      joins,
      "-o",
      pairs,
    ]);
    await roundtrip("swift-optional", pairs, await nativeRuns(pairs, [[]]), {
      language: "swift",
      driver: [pairDriver],
      targets: await addresses(pairs, [
        "$s6Shapes8makePairyAA0C0VSgSi_S2dtF",
        "$s6Shapes8readPairySdAA0C0VSgF",
        "$s6Shapes5wholeySdSi_S2dtF",
        "$s6Shapes5routeySdSi_S2dtF",
        "$s6Shapes6eitheryAA4PairVSgSi_S2dtF",
        "$s6Shapes6sharedySdSi_S2dtF",
        "$s6Shapes6mergedyAA4PairVSgSi_S2dtF",
        "$s6Shapes9fixedPairSd_SdtSgyF",
        "$s6Shapes12negativeZeroSd_SdtSgyF",
        "$s6Shapes4flipySd_SdtSgSi_S2dtF",
        "$s6Shapes4passySdAA4PairVSgF",
        "$s6Shapes9forwardedyAA4PairVSgSi_S2dtF",
      ]),
    });
    const rebuilt = await Deno.readTextFile(`${out}/swift-optional.swift`);
    const shared = rebuilt.split("func shared(")[1]?.split("\n}")[0];
    if (
      shared?.match(/\bmakePair\(/g)?.length !== 1 ||
      shared.match(/\breadPair\(/g)?.length !== 1
    ) throw Error("expected one producer and one shared consumer");
    const values = `${out}/swift-values-original`;
    const main = `${sources}/main.swift`;
    await run(swiftc, [
      ...swiftFlags,
      "-O",
      "-g",
      "-module-name",
      "RoundTrip",
      `${sources}/values.swift`,
      main,
      "-o",
      values,
    ]);
    const inputs = [
      "-9223372036854775808",
      "-7",
      "0",
      "1",
      "23",
      "9223372036854775807",
    ];
    await roundtrip(
      "swift-values",
      values,
      await nativeRuns(values, inputs.map((n) => [n])),
      {
        language: "swift",
        driver: [main],
        targets: await addresses(values, [
          "$s9RoundTrip6triple2ofS2i_tF",
          "$s9RoundTrip5scoreyS2iF",
          "$s9RoundTrip8negativeySbSiF",
          "$s9RoundTrip8greetingySSSbF",
          "$s9RoundTrip5applyyS2i_S2iXEtF",
        ]),
      },
    );
  }
}
if (languages.includes("go")) {
  const fixtures = `${sources}/go`;
  const selected = Deno.env.get("GO_ROUNDTRIP");
  let found = false;
  for (
    const program of [
      {
        name: "hello-stripped",
        file: `${root}fixtures/go/hello.go`,
        stripped: true,
      },
      { name: "twice", file: `${fixtures}/twice.go`, targets: "main.twice" },
      {
        name: "values",
        file: `${fixtures}/values.go`,
        targets: "main.factorial main.total main.classify",
        driver: "main.go",
      },
      {
        name: "channels",
        file: `${fixtures}/channels.go`,
        targets:
          "main.Send main.Receive main.Poll main.Finish main.Pending main.Room main.Offer main.Lookup main.Read main.Remove main.Wipe main.Named main.Erase main.Member main.TryRead main.DrainOne main.Bump main.Set",
        driver: "channels-main.go",
      },
      ...host === "darwin-arm64"
        ? [{
          name: "slices",
          file: `${fixtures}/slices.go`,
          targets:
            "main.window main.limit main.reserve main.push main.push16 main.push32 main.Filter main.below main.nonzero main.negative",
          driver: "slices-main.go",
        }]
        : [],
      {
        name: "aggregate",
        file: `${fixtures}/aggregate.go`,
        targets: "main.pairOf main.delta main.payload main.echo main.wipe",
        driver: "aggregate-main.go",
      },
    ]
  ) {
    if (selected && selected !== program.name) continue;
    found = true;
    const name = "go-" + program.name;
    // Named Go files in a build must share a directory. Keep the driver
    // separate from the redirected source, as for the other languages.
    const driver = `${out}/${name}-driver.go`;
    if (program.driver) {
      await Deno.copyFile(`${fixtures}/${program.driver}`, driver);
    }
    const original = `${out}/${name}-original`;
    await run(go, [
      "build",
      ...program.stripped ? ["-ldflags=-s -w"] : [],
      "-o",
      original,
      program.file,
      ...program.driver ? [`${fixtures}/${program.driver}`] : [],
    ]);
    await roundtrip(name, original, await nativeRuns(original, [[]]), {
      language: "go",
      targets: program.targets,
      driver: program.driver ? [driver] : undefined,
    });
  }
  if (!found) throw Error(`No Go roundtrip ${selected} for ${host}`);
}
console.log(
  `PASS ${programs} roundtrips, ${executions} rebuilt program runs`,
);
