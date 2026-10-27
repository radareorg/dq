#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Independent Xtensa instruction sequences; compile and execute recovered C.
const directory = await Deno.makeTempDir({ prefix: "reflow-xtensa-" });
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const out = new TextDecoder().decode(result.stdout);
  const err = new TextDecoder().decode(result.stderr);
  if (
    !result.success || /ERROR|Unlifted ESIL|unsupported expr/.test(out + err)
  ) {
    throw Error(`${command}\n${err}\n${out}`);
  }
  return out;
}
try {
  for (
    const spec of [
      {
        name: "unsigned_ge",
        bytes: "3641000c1437b2010c042d041df0",
        expression: "x >= y",
      },
      {
        name: "signed_ge",
        bytes: "3641000c1437a2010c042d041df0",
        expression: "(int32_t)x >= (int32_t)y",
      },
      {
        name: "arithmetic_shift",
        bytes: "3641002023211df0",
        expression: "(uint32_t)((int32_t)x >> 3)",
      },
      {
        name: "negative_add",
        bytes: "36410022c2ec1df0",
        expression: "x - 20u",
      },
      {
        name: "unsigned_min",
        bytes: "3641003022631df0",
        expression: "x < y ? x : y",
      },
      {
        name: "signed_min",
        bytes: "3641003022431df0",
        expression: "(int32_t)x < (int32_t)y ? x : y",
      },
      {
        name: "windowed_loop",
        bytes: "3641000c0316b200ad031b330b2225030006fcff2d031df0",
        expression: "x",
        setup: "wx 3641001df0 @ 0x40;af @ 0x40;afn tick @ 0x40;",
        values: "0, 1, 2, 3, 10, 31",
      },
      {
        name: "shared_return",
        bytes: "3641000c724600001df016a3ff0b33c6fdff",
        expression: "7",
        values: "0, 1, 2, 3, 10, 31",
      },
    ] as Array<
      {
        name: string;
        bytes: string;
        expression: string;
        setup?: string;
        values?: string;
      }
    >
  ) {
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      "xtensa",
      "-b",
      "32",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      `wx ${spec.bytes};${
        spec.setup ?? ""
      }af;afs uint32_t ${spec.name}(uint32_t x, uint32_t y);pdqe.casts=true > /dev/null;pdq`,
      "malloc://256",
    ]);
    const stem = `${directory}/${spec.name}`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#define UT32_MAX UINT32_MAX
static int32_t tick(int32_t x) { return x + 42; }
${code}
int main(void) {
  const uint32_t values[] = {${
        spec.values ??
          "0, 1, 19, 20, 21, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff"
      }};
  for (unsigned i = 0; i < sizeof(values)/sizeof(values[0]); i++) {
    for (unsigned j = 0; j < sizeof(values)/sizeof(values[0]); j++) {
      uint32_t x = values[i], y = values[j];
      if (${spec.name}(x, y) != (uint32_t)(${spec.expression})) abort();
    }
  }
  return 0;
}
`,
    );
    for (const optimization of ["-O0", "-O2"]) {
      await run(Deno.env.get("CC") || "cc", [
        "-std=c99",
        optimization,
        "-fsanitize=undefined",
        "-fno-sanitize-recover=all",
        `${stem}.c`,
        "-o",
        stem,
      ]);
      await run(stem, []);
    }
    console.log(`PASS Xtensa ${spec.name}: recovered C at -O0/-O2 with UBSan`);
  }
  const caller = await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-a",
    "xtensa",
    "-b",
    "32",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-qc",
    "wx 3641000c7a0c9ba503002d0a1df0;wx 3641003a221df0 @ 0x40;af @ 0x40;afn callee @ 0x40;af @ 0;afn windowed_result @ 0;pdq @ 0",
    "malloc://256",
  ]);
  const stem = `${directory}/windowed-result`;
  await Deno.writeTextFile(
    `${stem}.c`,
    `
#include <stdint.h>
#include <stdlib.h>
static int callee(int x, int y) { return x + y; }
${caller}
int main(void) { if (windowed_result() != 16) abort(); return 0; }
`,
  );
  for (const optimization of ["-O0", "-O2"]) {
    await run(Deno.env.get("CC") || "cc", [
      "-std=c99",
      optimization,
      "-fsanitize=undefined",
      "-fno-sanitize-recover=all",
      `${stem}.c`,
      "-o",
      stem,
    ]);
    await run(stem, []);
  }
  console.log(
    "PASS Xtensa CALL8: arguments a10/a11 and copied a10 result, -O0/-O2 with UBSan",
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
