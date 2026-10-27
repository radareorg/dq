#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Execute recovered loops from raw instruction bytes, including implicit latches.
const directory = await Deno.makeTempDir({ prefix: "reflow-xtensa-loops-" });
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
    !result.success || /unknown_effect|ERROR|unsupported expr/.test(out + err)
  ) {
    throw Error(`${command}\n${out}\n${err}`);
  }
  return out;
}
try {
  for (
    const spec of [
      {
        name: "loop",
        bytes: "3681000c037682031b333df02d031df0",
        expected: "count",
        counts: "1,2,3,31,255,1024",
      },
      {
        name: "loop_last_add",
        bytes: "3681000c037682011b332d031df0",
        expected: "count",
        counts: "1,2,3,31,255,1024",
      },
      {
        name: "loopnez",
        bytes: "3681000c037692011b332d031df0",
        expected: "count",
        counts: "0,1,2,3,31,255,1024",
      },
      {
        name: "loopgtz",
        bytes: "3681000c0376a2011b332d031df0",
        expected: "(int32_t)count > 0 ? count : 0",
        counts: "0,1,2,3,31,255,1024,0x80000000u,0xffffffffu",
      },
      {
        name: "captured_count",
        bytes: "3681000c037692030c021b332d031df0",
        expected: "count",
        counts: "0,1,2,3,31,255,1024",
      },
      {
        name: "sequential_loops",
        bytes: "3681000c037692011b337692011b332d031df0",
        expected: "count * 2",
        counts: "0,1,2,3,31,255,1024",
      },
      {
        name: "early_exit",
        bytes: "3681000c037692061b332633013df02d031df0",
        expected: "count < 3 ? count : 3",
        counts: "0,1,2,3,31,255,0x80000000u,0xffffffffu",
      },
      {
        name: "loop_zero",
        bytes: "3681000c037682061b332633013df02d031df0",
        expected: "count == 0 || count > 3 ? 3 : count",
        counts: "0,1,2,3,31,255,0x80000000u,0xffffffffu",
      },
      {
        name: "continue_latch",
        bytes: "3681000c030c043df07692081b332633011b443df02d041df0",
        expected: "count >= 3 ? count-1 : count",
        counts: "0,1,2,3,31,255,1024",
      },
    ]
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
      `wx ${spec.bytes};af;afs uint32_t recovered(uint32_t count);pdqe.casts=true > /dev/null;pdq`,
      "malloc://256",
    ]);
    if (!/\b(?:while|for)\s*\(/.test(code)) {
      throw Error(`missing loop\n${code}`);
    }
    const stem = `${directory}/${spec.name}`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
${code}
int main(void) {
  const uint32_t counts[] = {${spec.counts}};
  for (unsigned i=0;i<sizeof(counts)/sizeof(counts[0]);i++) {
    uint32_t count=counts[i], expected=(${spec.expected});
    uint32_t actual=recovered(count);
    if (actual != expected) { fprintf(stderr,"count=%u expected=%u actual=%u\\n",count,expected,actual); return 1; }
  }
  return 0;
}
`,
    );
    for (const optimization of ["-O0", "-O2"]) {
      await run(Deno.env.get("CC") || "cc", [
        "-std=c99",
        "-Werror=int-conversion",
        "-Wno-parentheses-equality",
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
      `PASS Xtensa ${spec.name}: recovered loop executes at -O0/-O2 with UBSan`,
    );
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
