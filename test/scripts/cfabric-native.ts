// Exercise the shared entry point inside a clean r2 session. The tiny in-memory
// arithmetic functions keep the target architecture independent of the host.
const [r2, library] = Deno.args;
function run(program: string, args: string[]): string {
  const result = new Deno.Command(program, { args }).outputSync();
  const decoder = new TextDecoder();
  if (!result.success) throw Error(decoder.decode(result.stderr));
  return decoder.decode(result.stdout).trim();
}

const darwin = Deno.build.os === "darwin";
const dependencies = run(darwin ? "otool" : "readelf", [
  darwin ? "-L" : "-d",
  library,
]);
const imports = run("nm", darwin ? ["-u", library] : ["-D", "-u", library]);
if (
  /JavaScriptCore|quickjs|libr_lang/i.test(dependencies) ||
  /\b_?(JS[A-Z_]|r_lang_)/.test(imports)
) {
  throw Error("AOT build depends on a JS engine");
}

function check(arch: string, bytes: string, expected: string) {
  const load = "L " + library;
  const output = run(r2, [
    "-NN",
    "-q",
    "-e",
    "scr.color=false",
    "-a",
    arch,
    "-b",
    "64",
    "-c",
    load,
    "-c",
    "pdqj",
    "-c",
    "wx " + bytes + ";af sample;pdqinfo;pdqj;pdq",
    "-c",
    "L-r2dq_cfabric",
    "-c",
    load,
    "-c",
    "pdqj",
    "malloc://" + bytes.length / 2,
  ]);
  const lines = output.split("\n");
  if (
    JSON.parse(lines[0]).error !== "No function at the current seek" ||
    JSON.parse(lines[1]).name !== "sample" ||
    lines[2] !== lines[lines.length - 1] ||
    lines.slice(3, -1).join("\n") !== expected
  ) throw Error(output);
  const json = JSON.parse(lines[2]);
  if ((json.code ?? json.error) !== expected) throw Error(output);
}

check(
  "arm",
  "00040011c0035fd6",
  "uint32_t sample(uint32_t arg1) {\n    return (arg1 + 1U);\n}",
);
check(
  "arm",
  "4005805200040011c0035fd6",
  "uint32_t sample(void) {\n    return 43U;\n}",
);
check(
  "arm",
  "0000018b000400d1c0035fd6",
  "uint64_t sample(uint64_t arg1, uint64_t arg2) {\n    return ((arg1 + arg2) - 1ULL);\n}",
);
check(
  "x86",
  "4889f8c3",
  "uint64_t sample(uint64_t arg1) {\n    return arg1;\n}",
);
check("x86", "b82a000000c3", "uint64_t sample(void) {\n    return 42ULL;\n}");
// These require the production lifter. Cover shifted operands, a temporary
// register with explicit zero extension, and an x86 flag-writing addition.
check(
  "arm",
  "0008018bc0035fd6",
  "uint64_t sample(uint64_t arg1, uint64_t arg2) {\n    return (arg1 + (arg2 << 2ULL));\n}",
);
check(
  "arm",
  "0800010b00050051c0035fd6",
  "uint32_t sample(uint32_t arg1, uint32_t arg2) {\n    return ((arg1 + arg2) - 1U);\n}",
);
check(
  "x86",
  "4889f84801f0c3",
  "uint64_t sample(uint64_t arg1, uint64_t arg2) {\n    return (arg1 + arg2);\n}",
);
// A clobbered argument must resolve to its new value.
check(
  "x86",
  "4889f94889c8c3",
  "uint64_t sample(uint64_t arg1) {\n    return arg1;\n}",
);
// Neither a read of an undefined scratch register nor a callee-saved write
// has a sound translation in this subset.
check("arm", "000500d1c0035fd6", "Unsupported function for native pdq");
check("x86", "4889fb4889f8c3", "Unsupported function for native pdq");
// A memory read and a conditional branch must never become plausible output.
check("x86", "488b07c3", "Unsupported function for native pdq");
check("arm", "4000003400040011c0035fd6", "Unsupported function for native pdq");
console.log("CFabric AOT pdq and pdqj passed without a JavaScript engine");

if (run(r2, ["-NNqc", "afi?", "malloc://8"]).includes("afim")) {
  const output = run(r2, [
    "-NNq",
    "-a",
    "arm",
    "-b",
    "64",
    "-c",
    "L " + library,
    "-c",
    "wx 00040011c0035fd6;af sample;afim demo;afic Type;afio app;pdqinfo;pdqj",
    "malloc://8",
  ]);
  const [info, code] = output.split("\n").map((line) => JSON.parse(line));
  for (const row of [info.attributes, code]) {
    if (
      row.module !== "demo" || row.object !== "Type" || row.origin !== "app"
    ) {
      throw Error(output);
    }
  }
}
