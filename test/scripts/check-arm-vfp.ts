#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run
// Independent ARM/VFP source: load x; if (x>90) x-=180;
// if (x<-90) x+=180; return x through the soft-float r0 ABI.
// Assembled with clang for armv7-none-eabi, using s0/s1 and local literal pools.
const hex =
  "000a90ed0a0adfed600ab4ee10faf1ee080adfcd600a30ce070adfed600ab4ee10faf1ee030adf4d200a304e100a10ee1eff2fe10000b442000034430000b4c2";
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const result = await new Deno.Command("r2", {
  args: [
    "-NN",
    "-a",
    "arm",
    "-b",
    "32",
    "-m",
    "0x1000",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-c",
    "pdqe.casts=true > /dev/null",
    "-qc",
    `wx ${hex};af;afs float wrap_angle(float *values);pdqe.export=false;pdqe.lang=cpp;pdq`,
    "malloc://128",
  ],
  stdout: "piped",
  stderr: "piped",
}).output();
if (!result.success) throw Error(new TextDecoder().decode(result.stderr));
const output = new TextDecoder().decode(result.stdout);
const start = output.indexOf("float wrap_angle(");
if (start < 0 || /unknown_effect|fpscr|reflow_esil/.test(output)) {
  throw Error(output);
}
const code = output.slice(start);
console.log(code);
const directory = await Deno.makeTempDir({ prefix: "reflow-vfp-" });
try {
  const source = `${directory}/recovered.cpp`,
    binary = `${directory}/recovered`;
  await Deno.writeTextFile(
    source,
    `#include <cstdint>\n#include <cmath>\n#include <cstring>\n#define UT32_MAX UINT32_MAX\n${code}
int main() {
  const float values[] = {-270.0f,-180.0f,-91.0f,-90.0f,-0.0f,0.0f,89.0f,90.0f,91.0f,180.0f,270.0f,NAN,INFINITY,-INFINITY};
  for (float input : values) {
    float expected = input;
    if (expected > 90.0f) expected -= 180.0f;
    if (expected < -90.0f) expected += 180.0f;
    float actual = wrap_angle(&input);
    if (std::isnan(expected)) { if (!std::isnan(actual)) return 1; }
    else if (std::memcmp(&actual, &expected, sizeof(float))) return 2;
  }
}
`,
  );
  const compiled = await new Deno.Command("clang++", {
    args: ["-std=c++17", "-O0", "-Werror=uninitialized", source, "-o", binary],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!compiled.success) throw Error(new TextDecoder().decode(compiled.stderr));
  const ran = await new Deno.Command(binary, {
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!ran.success) {
    throw Error(
      `recovered VFP function failed runtime comparison: ${ran.code}`,
    );
  }
  console.log(
    "PASS recovered ARM32 VFP output compiles as C++17 and matches 14 float cases, including NaN, infinities and signed zero",
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
