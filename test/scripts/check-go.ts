import { goRendererFixture } from "../fixtures/go/renderer.ts";
import { goRuntimeFixture } from "../fixtures/go/runtime.ts";
// Compile fresh Go fixtures, decompile through pclntab, then execute recovered code.
const root = new URL("../../", import.meta.url).pathname;
const output = (Deno.env.get("GO_TEST_OUTPUT") ?? root + "test/.out/go-runtime")
  .replace(/\/?$/, "/");
Deno.mkdirSync(output, { recursive: true });
const decoder = new TextDecoder();
async function run(
  command: string,
  args: string[],
  env: Record<string, string> = {},
) {
  const result = await new Deno.Command(command, {
    args,
    env,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stdout = decoder.decode(result.stdout),
    stderr = decoder.decode(result.stderr);
  if (!result.success) {
    throw new Error(
      `${command} ${args.join(" ")} failed\n${stdout}\n${stderr}`,
    );
  }
  return { stdout, stderr };
}
const fixture = root + "test/fixtures/go/main.go";
const source = Deno.readTextFileSync(fixture);
const cache = output + "cache";
const build = async (
  file: string,
  binary: string,
  target?: { os: string; arch: string; stripped?: boolean },
) => {
  await run("go", [
    "build",
    ...(target?.stripped ? ["-ldflags=-s -w"] : []),
    "-o",
    binary,
    file,
  ], {
    GOCACHE: cache,
    CGO_ENABLED: "0",
    ...(target ? { GOOS: target.os, GOARCH: target.arch } : {}),
  });
};
const syntax = output + "renderer.go";
Deno.writeTextFileSync(syntax, goRendererFixture());
await run("gofmt", ["-w", syntax]);
await build(syntax, output + "renderer");
await run(output + "renderer", []);
console.log(
  "PASS Go renderer: loop continues, latch conditions, fallthrough, gotos, boolean conversions and pointers execute correctly",
);
const runtimeSource = output + "runtime.go";
Deno.writeTextFileSync(runtimeSource, goRuntimeFixture());
await run("gofmt", ["-w", runtimeSource]);
await build(runtimeSource, output + "runtime");
const runtimeResult = await run(output + "runtime", []);
if (runtimeResult.stdout !== "" || runtimeResult.stderr !== "7 true\n") {
  throw new Error("Go recovered println changed output or spacing");
}
console.log(
  "PASS Go runtime recovery: byte-bounded strings, overlapping copy, clear and println execute correctly",
);
const harness = (identity: string, identity64: string, word = "int64") => `
func main() {
  hello()
  for n := ${word}(-12); n <= 15; n++ {
    println(int64(add(n, 7)), int64(sum(n)), int64(choose(n)), int64(sparse(n)), int64(branch(n)), int64(nested(n)), int64(${identity}), int64(${identity64}), int64(forward(n)))
  }
  for n := ${word}(0); n < 12; n++ { println(int64(factorial(n))) }
}
`;
// All source fixture scalar types are native words, 64 bits on both targets.
const referenceSource = source.replace(
  "func main()",
  "func fixtureMain()",
);
const reference = output + "reference.go";
Deno.writeTextFileSync(
  reference,
  referenceSource + harness("identity(n)", "identity(int64(n))", "int"),
);
await build(reference, output + "reference");
const expected = await run(output + "reference", []);
const names = [
  "add",
  "sum",
  "choose",
  "hello",
  "sparse",
  "branch",
  "nested",
  "factorial",
  "forward",
  "identity_go.shape.int_",
  "identity_go.shape.int64_",
];
for (
  const target of [
    { os: "darwin", arch: "arm64", stripped: false },
    { os: "linux", arch: "amd64", stripped: false },
    { os: "darwin", arch: "arm64", stripped: true },
  ]
) {
  const id = `${target.os}-${target.arch}${target.stripped ? "-stripped" : ""}`,
    binary = output + id;
  await build(fixture, binary, target);
  const commands = [
    "aaa",
    "a:gopclntab apply",
    "pdqe.lang=go",
    "pdqe.export=false",
    ...names.flatMap(
      (name) => [
        `?e GO_BEGIN=${name}`,
        `pdq @ main.${name}`,
        `?e GO_END=${name}`,
      ],
    ),
  ].join(";");
  const result = await run(Deno.env.get("R2") || "r2", [
    "-N",
    "-e",
    "scr.color=0",
    "-i",
    Deno.env.get("PLUGIN") || root + "reflow.r2.js",
    "-q",
    "-c",
    commands,
    binary,
  ]);
  Deno.writeTextFileSync(output + id + ".raw", result.stdout + result.stderr);
  const functions = names.map((name) => {
    const begin = `GO_BEGIN=${name}\n`, end = `GO_END=${name}`;
    const at = result.stdout.indexOf(begin);
    if (at < 0) throw new Error(`Missing output for ${id} ${name}`);
    const code = result.stdout.slice(
      at + begin.length,
      result.stdout.indexOf(end, at),
    );
    if (!code.includes("func ")) {
      throw new Error(`No recovered function for ${id} ${name}: ${code}`);
    }
    return code;
  }).join("\n");
  const recovered = output + id + ".go";
  Deno.writeTextFileSync(
    recovered,
    "package main\n" + functions +
      harness("identity_go_shape_int_(0,n)", "identity_go_shape_int64_(0,n)"),
  );
  await run("gofmt", ["-w", recovered]);
  await build(recovered, output + id + "-recovered");
  const actual = await run(output + id + "-recovered", []);
  if (actual.stdout !== expected.stdout || actual.stderr !== expected.stderr) {
    throw new Error(
      `${id}: recovered behavior differs\nEXPECTED\n${
        expected.stdout + expected.stderr
      }\nACTUAL\n${actual.stdout + actual.stderr}`,
    );
  }
  const helloBinary = output + id + "-hello";
  await build(root + "test/fixtures/go/hello.go", helloBinary, target);
  const hello = await run(Deno.env.get("R2") || "r2", [
    "-N",
    "-e",
    "scr.color=0",
    "-i",
    Deno.env.get("PLUGIN") || root + "reflow.r2.js",
    "-q",
    "-c",
    "aaa;a:gopclntab apply;pdqe.lang=go;pdqe.export=false;?e HELLO_BEGIN;pdq @ main.main;?e HELLO_END",
    helloBinary,
  ]);
  const helloCode = hello.stdout.split("HELLO_BEGIN\n")[1]?.split(
    "HELLO_END",
  )[0];
  if (!helloCode?.includes("func main()")) {
    throw new Error(`${id}: no recovered hello main`);
  }
  const helloRecovered = output + id + "-hello.go";
  Deno.writeTextFileSync(helloRecovered, "package main\n" + helloCode);
  await build(helloRecovered, helloBinary + "-recovered");
  const helloActual = await run(helloBinary + "-recovered", []);
  if (helloActual.stdout !== "" || helloActual.stderr !== "hello world\n") {
    throw new Error(`${id}: hello-world round trip failed`);
  }
  console.log(
    `PASS Go ${id}: hello-world main and 11 recovered functions compile and match native source over 28 signed inputs and 12 recursion depths`,
  );
}
