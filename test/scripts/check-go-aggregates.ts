// Compile fresh binaries, then compile and execute their recovered Go source.
const root = new URL("../../", import.meta.url).pathname;
const output = (Deno.env.get("GO_TEST_OUTPUT") ?? root + "test/.out/go-runtime")
  .replace(/\/?$/, "/") + "aggregates/";
Deno.mkdirSync(output, { recursive: true });
const decoder = new TextDecoder();
async function run(
  cmd: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  let result: Deno.CommandOutput;
  try {
    result = await new Deno.Command(cmd, {
      args,
      env,
      signal: controller.signal,
      stdout: "piped",
      stderr: "piped",
    }).output();
  } finally {
    clearTimeout(timeout);
  }
  const stdout = decoder.decode(result.stdout),
    stderr = decoder.decode(result.stderr);
  if (!result.success) throw new Error(`${cmd} failed\n${stdout}\n${stderr}`);
  return { stdout, stderr };
}
const sourceFile = root + "test/fixtures/go/aggregates.go";
const source = Deno.readTextFileSync(sourceFile);
const build = (
  file: string,
  binary: string,
  target?: { os: string; arch: string },
) =>
  run("go", ["build", "-o", binary, file], {
    GOCACHE: Deno.env.get("GO_TEST_CACHE") ?? output + "cache",
    CGO_ENABLED: "0",
    ...(target ? { GOOS: target.os, GOARCH: target.arch } : {}),
  });
await build(sourceFile, output + "reference");
const expected = await run(output + "reference", []);
const names = [
  "checked",
  "consume",
  "forwardPair",
  "passBytes",
  "passString",
  "makePair",
  "consumePair",
  "makeSingle",
  "consumeSingle",
  "typedNil",
  "typedNilCheck",
  "previousResults",
];
for (
  const target of [{ os: "darwin", arch: "arm64" }, {
    os: "linux",
    arch: "amd64",
  }]
) {
  const id = target.os + "-" + target.arch, binary = output + id;
  await build(sourceFile, binary, target);
  const commands = [
    "aaa",
    "a:gopclntab apply",
    "pdqe.lang=go",
    "pdqe.export=false",
    ...names.flatMap((
      name,
    ) => [`?e GO_BEGIN=${name}`, `pdq @ main.${name}`, `?e GO_END=${name}`]),
  ].join(";");
  const result = await run(Deno.env.get("R2") ?? "r2", [
    "-N",
    "-q",
    "-e",
    "scr.color=0",
    "-i",
    Deno.env.get("PLUGIN") ?? root + "reflow.r2.js",
    "-c",
    commands,
    binary,
  ]);
  Deno.writeTextFileSync(output + id + ".raw", result.stdout + result.stderr);
  const functions = names.map((name) => {
    const code = result.stdout.split(`GO_BEGIN=${name}\n`)[1]?.split(
      `GO_END=${name}`,
    )[0];
    if (!code?.includes("func ")) throw new Error(`${id}: missing ${name}`);
    return code;
  }).join("\n");
  if (
    !functions.includes("(pair, error)") ||
    !functions.includes("([]uint8, error)") ||
    functions.includes("runtime.convT")
  ) throw new Error(`${id}: aggregate signatures or boxing were not recovered`);
  const declarations = source.slice(
    source.indexOf("type pair"),
    source.indexOf("//go:noinline"),
  );
  const main = source.slice(source.indexOf("func main()"));
  const recovered = output + id + ".go";
  const imports = (functions.includes("unsafe.") ? 'import "unsafe"\n' : "") +
    (functions.includes("strings.") ? 'import "strings"\n' : "");
  Deno.writeTextFileSync(
    recovered,
    "package main\n" + imports + declarations + functions + main,
  );
  await run("gofmt", ["-w", recovered]);
  await build(recovered, binary + "-recovered");
  const actual = await run(binary + "-recovered", []);
  if (actual.stdout !== expected.stdout || actual.stderr !== expected.stderr) {
    throw new Error(
      `${id}: recovered aggregate/error behavior differs\nEXPECTED\n${
        expected.stdout + expected.stderr
      }\nACTUAL\n${actual.stdout + actual.stderr}`,
    );
  }
  console.log(
    `PASS Go ${id}: structs, strings, slice capacity, multiple results, concrete error payloads, error branches, forwarding and typed-nil errors execute correctly`,
  );
}
