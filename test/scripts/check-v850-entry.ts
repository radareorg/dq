#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Exact caller/store bytes from the tacos firmware, in a fresh synthetic image.
const directory = await Deno.makeTempDir({ prefix: "reflow-v850-entry-" });
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const decoder = new TextDecoder();
async function run(command: string, args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const stderr = decoder.decode(result.stderr),
    stdout = decoder.decode(result.stdout);
  if (
    !result.success || /Invalid tmpseek address|Invalid command/.test(stderr)
  ) throw Error(`${command}\n${stderr}\n${stdout}`);
  return stdout;
}
try {
  const base = 0x98298, entry = 0x9af94;
  const bytes = new Uint8Array(entry - base + 8).fill(0xff);
  bytes.set([0x80, 0xff, 0xfc, 0x2c, 0x7f, 0x00]); // jarl 0x9af94, lp; jmp [lp]
  bytes.set([0x61, 0x2f, 0x29, 0x00, 0x00, 0x08, 0x7f, 0x00], entry - base);
  const binary = `${directory}/entry.bin`;
  await Deno.writeFile(binary, bytes);
  const args = [
    "-NN",
    "-a",
    "v850",
    "-b",
    "32",
    "-n",
    "-m",
    `0x${base.toString(16)}`,
    "-e",
    "anal.cc=iar",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-c",
    "pdqe.casts=true > /dev/null",
  ];
  const diagnosed = await run(Deno.env.get("R2") || "r2", [
    ...args,
    "-qc",
    "af @ 0x98298;af @ 0x9af92;pdq @ 0x9af92",
    binary,
  ]);
  if (
    !diagnosed.includes(
      "overlaps a verified call target at 0x9af94 (from 0x98298)",
    )
  ) throw Error(`missed the misaligned firmware entry\n${diagnosed}`);
  const code = await run(Deno.env.get("R2") || "r2", [
    ...args,
    "-qc",
    "af @ 0x9af94;afs int recovered(int *object, int value) @ 0x9af94;pdq @ 0x9af94",
    binary,
  ]);
  if (
    !/object\[10\]\s*=\s*value/.test(code) || !code.includes("return 0;") ||
    code.includes("__reflow_control_indirect_jump") || /\blp\b/.test(code)
  ) throw Error(`lost the real store-and-return function\n${code}`);
  const stem = `${directory}/entry`;
  await Deno.writeTextFile(
    `${stem}.c`,
    `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
${code}
int main(void) {
  const int values[] = {0, 1, -1, INT32_MAX, INT32_MIN};
  for (unsigned i = 0; i < sizeof(values)/sizeof(values[0]); i++) {
    int object[16];
    for (unsigned j = 0; j < 16; j++) object[j] = 1234;
    if (recovered(object, values[i]) != 0) abort();
    for (unsigned j = 0; j < 16; j++) {
      if (object[j] != (j == 10 ? values[i] : 1234)) abort();
    }
  }
  return 0;
}
`,
  );
  for (const optimization of ["-O0", "-O2", "-O3"]) {
    await run(Deno.env.get("CC") || "cc", [
      "-std=c99",
      optimization,
      "-fsanitize=undefined",
      "-fno-sanitize-recover=all",
      "-Werror=int-conversion",
      `${stem}.c`,
      "-o",
      stem,
    ]);
    await run(stem, []);
  }
  console.log(
    "PASS V850 real call target 0x9af94: store at byte 40 and return zero, -O0/-O2/-O3 with UBSan",
  );
  const disposeCode = await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-a",
    "v850",
    "-b",
    "32",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-qc",
    "wx 8007610080ff3c00000840067f00;wx 7f00 @ 0x40;af @ 0x40;afs void tick(void) @ 0x40;af @ 0;afs uint32_t restored_return(void) @ 0;pdq",
    "malloc://128",
  ]);
  if (
    !disposeCode.includes("return 0;") ||
    /indirect_jump|\blp\b|\bsp\b/.test(disposeCode)
  ) throw Error(`DISPOSE lost its restored return\n${disposeCode}`);
  const disposeStem = `${directory}/dispose`;
  await Deno.writeTextFile(
    `${disposeStem}.c`,
    `
#include <stdint.h>
#include <stdbool.h>
static unsigned calls;
static void tick(void) { calls++; }
${disposeCode}
int main(void) { return restored_return() != 0 || calls != 1; }
`,
  );
  for (const optimization of ["-O0", "-O2"]) {
    await run(Deno.env.get("CC") || "cc", [
      "-std=c99",
      optimization,
      "-fsanitize=undefined",
      "-fno-sanitize-recover=all",
      `${disposeStem}.c`,
      "-o",
      disposeStem,
    ]);
    await run(disposeStem, []);
  }
  const reported = await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-a",
    "v850",
    "-b",
    "32",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-qc",
    "wx 8007610001ea440e4402a10f1dd3610a8a15440e4402e10f83bcbfff56348100e009ba0500e8d505440e440241071dd31d0840067f00;af;afs void reported_dispose(void);pdq",
    "malloc://128",
  ]);
  if (
    !reported.includes("return;") ||
    reported.includes("__reflow_control_indirect_jump")
  ) throw Error(`reported V850 epilogue is not a return\n${reported}`);
  console.log(
    "PASS V850 DISPOSE after a call: restored link returns, including the reported 54-byte function",
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
