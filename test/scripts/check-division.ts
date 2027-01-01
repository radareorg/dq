#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Synthesize V850, Thumb and x86-64 instructions in memory, compile their recovered C, and run it.
const plugin = new URL("../../dq.r2.js", import.meta.url).pathname;
const directory = await Deno.makeTempDir({ prefix: "reflow-division-" });
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const output = new TextDecoder().decode(result.stdout);
  if (!result.success) {
    throw Error(
      `${command}: ${new TextDecoder().decode(result.stderr)}\n${output}`,
    );
  }
  return output;
}
async function check(name: string, source: string, count: number) {
  const stem = `${directory}/${name}`;
  await Deno.writeTextFile(`${stem}.c`, source);
  for (const optimization of ["-O0", "-O2", "-O3"]) {
    await run(Deno.env.get("CC") || "cc", [
      "-std=c99",
      optimization,
      "-fsanitize=undefined",
      "-fno-sanitize-recover=all",
      "-Werror=implicit-function-declaration",
      `${stem}.c`,
      "-o",
      stem,
    ]);
    await run(stem, []);
    console.log(
      `PASS ${name} ${optimization}: ${count} division cases with UBSan`,
    );
  }
}
const cases = [
  {
    name: "unsigned_quotient",
    opcode: "e50fc232",
    result: "0150",
    signed: false,
    half: false,
    remainder: false,
    zero: "dividend",
  },
  {
    name: "unsigned_remainder",
    opcode: "e50fc232",
    result: "0650",
    signed: false,
    half: false,
    remainder: true,
    zero: "dividend",
  },
  {
    name: "half_remainder",
    opcode: "e50f8232",
    result: "0650",
    signed: false,
    half: true,
    remainder: true,
    zero: "dividend",
  },
  {
    name: "aliased_outputs",
    opcode: "e50f820a",
    result: "0150",
    signed: false,
    half: true,
    remainder: true,
    zero: "dividend",
  },
  {
    name: "clobbered_divisor",
    opcode: "e50f822a",
    result: "0550",
    signed: false,
    half: true,
    remainder: true,
    zero: "divisor",
  },
  {
    name: "signed_quotient",
    opcode: "e50fc032",
    result: "0150",
    signed: true,
    half: false,
    remainder: false,
    zero: "dividend",
  },
  {
    name: "signed_remainder",
    opcode: "e50fc032",
    result: "0650",
    signed: true,
    half: false,
    remainder: true,
    zero: "dividend",
  },
  // udiv/sdiv r0, r0, r1 followed by bx lr. The destination aliases
  // the dividend. With divide traps disabled a zero divisor yields zero.
  {
    name: "thumb_udiv",
    thumb: "b0fbf1f07047",
    signed: false,
    half: false,
    remainder: false,
    zero: "0",
  },
  {
    name: "thumb_sdiv",
    thumb: "90fbf1f07047",
    signed: true,
    half: false,
    remainder: false,
    zero: "0",
  },
] as const;
try {
  for (const spec of cases) {
    const thumb = "thumb" in spec;
    // The V850 ABI wrapper moves r6/r7 into the instruction's r1/tp operands.
    const bytes = thumb
      ? spec.thumb
      : `06080728${spec.opcode}${spec.result}7f00`;
    const code = await run(Deno.env.get("R2") || "r2", [
      "-N",
      "-w",
      "-n",
      "-a",
      thumb ? "arm" : "v850",
      "-b",
      thumb ? "16" : "32",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `wx ${bytes};af;${
        thumb ? "" : "afc stdc;"
      }afs uint32_t ${spec.name}(uint32_t dividend, uint32_t divisor);pdq`,
      "malloc://64",
    ]);
    const source = `
#include <stdint.h>
#include <stdio.h>
${code}
int main(void) {
  const uint32_t edges[] = {0, 1, 10, 96, 65535, 65536, 0xabcd000a, 0x7fffffff, 0x80000000, 0xffffffff};
  uint32_t random = 0x785e14;
  for (unsigned i = 0; i < 1024; i++) {
    random = random * 1664525u + 1013904223u;
    uint32_t dividend = i < 10 ? edges[i] : random;
    for (unsigned j = 0; j < 10; j++) {
      uint32_t divisor = edges[j];
      int64_t left = ${spec.signed ? "(int32_t)dividend" : "dividend"};
      int64_t right = ${
      spec.signed
        ? "(int32_t)divisor"
        : spec.half
        ? "divisor & 65535"
        : "divisor"
    };
      uint32_t expected = right ? (uint32_t)(left ${
      spec.remainder ? "%" : "/"
    } right) : ${spec.zero};
      uint32_t actual = ${spec.name}(dividend, divisor);
      if (actual != expected) {
        fprintf(stderr, "${spec.name}: %08x / %08x expected %08x got %08x\\n", dividend, divisor, expected, actual);
        return 1;
      }
    }
  }
  return 0;
}`;
    await check(spec.name, source, 10240);
  }
  for (const bits of [32, 64]) {
    for (const remainder of [false, true]) {
      const type = `int${bits}_t`;
      const name = `idiv${bits}_${remainder ? "remainder" : "quotient"}`;
      // mov eax, edi / cdq / idiv esi / [mov eax, edx] / ret.
      // REX.W selects the corresponding 64-bit instructions, including CQO.
      const w = bits === 64 ? "48" : "";
      const bytes = `${w}89f8${w}99${w}f7fe${remainder ? w + "89d0" : ""}c3`;
      const code = await run(Deno.env.get("R2") || "r2", [
        "-N",
        "-w",
        "-n",
        "-a",
        "x86",
        "-b",
        "64",
        "-e",
        "scr.color=0",
        "-i",
        plugin,
        "-qc",
        `wx ${bytes};af;afc amd64;afs ${type} ${name}(${type} dividend, ${type} divisor);pdq`,
        "malloc://64",
      ]);
      // Exclude the two cases where the processor raises a division error.
      await check(
        name,
        `
#include <stdint.h>
#include <stdio.h>
${code}
int main(void) {
  const ${type} values[] = {INT${bits}_MIN, INT${bits}_MIN + 1, -32769, -7, -1,
                            0, 1, 3, 65537, INT${bits}_MAX};
  for (int i = 0; i < 10; ++i) {
    for (int j = 0; j < 10; ++j) {
      ${type} x = values[i], y = values[j];
      if (!y || (x == INT${bits}_MIN && y == -1)) continue;
      ${type} expected = x ${remainder ? "%" : "/"} y;
      if (${name}(x, y) != expected) {
        fprintf(stderr, "${name} failed for %lld and %lld\\n", (long long)x, (long long)y);
        return 1;
      }
    }
  }
  return 0;
}`,
        89,
      );
    }
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
