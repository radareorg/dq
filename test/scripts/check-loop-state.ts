#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Execute recovered C from immutable machine-code samples on the host.
const root = new URL("../../", import.meta.url).pathname;
const plugin = `${root}dq.r2.js`;
const directory = await Deno.makeTempDir({ prefix: "reflow-loop-state-" });
const decoder = new TextDecoder();
async function run(
  command: string,
  args: string[],
  timeout = 30000,
): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(timeout),
  }).output();
  if (!result.success) {
    throw Error(
      `${command} ${args.join(" ")}\n${decoder.decode(result.stderr)}\n${
        decoder.decode(result.stdout)
      }`,
    );
  }
  return decoder.decode(result.stdout);
}
const cases = [
  ["x86_64-state.o", "xor_bytes", false],
  ["arm64.o", "xor_bytes", false],
  ["v850-state.elf", "xor_bytes", false],
  ["v850-state.elf", "crc_bytes", true],
  ["x86_64-state.o", "xor_even", false],
  // These loops copy EDX to ECX and test ECX. Exercise compact output
  // with unrelated high bits in the incoming RDX register.
  ["x86_64-state.o", "xor_bytes", false, true],
  ["x86_64-state.o", "xor_even", false, true],
] as const;
const harness = `
#include <stdint.h>
#include <stdio.h>
#define UT32_MAX UINT32_MAX
@CODE@
static uint32_t next(uint32_t *state) {
  *state = *state * 1664525u + 1013904223u;
  return *state;
}
int main(void) {
  uint8_t buffer[257];
  uint32_t table[256], random = 0x85349u;
  for (unsigned i = 0; i < 257; i++) buffer[i] = (uint8_t)next(&random);
  for (unsigned i = 0; i < 256; i++) table[i] = next(&random);
  for (unsigned length = 0; length <= 257; length++) {
    for (unsigned trial = 0; trial < 8; trial++) {
      uint32_t seed = trial == 0 ? 0 : trial == 1 ? UINT32_MAX : next(&random);
      uint32_t expected = seed;
      for (unsigned i = 0; i < length; i++) {
        expected = @UPDATE@;
      }
      uint32_t actual = @CALL@;
      if (actual != expected) {
        fprintf(stderr, "length=%u seed=%08x expected=%08x actual=%08x\\n", length, seed, expected, actual);
        return 1;
      }
    }
  }
  return 0;
}
`;
try {
  for (const [binary, name, crc, wide] of cases) {
    const signature = `uint32_t ${name}(uint32_t seed, const uint8_t *buffer, ${
      wide ? "uint64_t" : "uint32_t"
    } length${crc ? ", const uint32_t *table" : ""})`;
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      `pdqe.casts=${!wide} > /dev/null`,
      "-qc",
      `aaa;s sym.${name};af;afs ${signature};pdq`,
      `${root}test/bin/loop-state/${binary}`,
    ]);
    if (
      !/while\s*\(|for\s*\(/.test(code) || code.includes("unknown_effect")
    ) {
      throw Error(code);
    }
    const source = harness.replace("@CODE@", code)
      .replace(
        "@UPDATE@",
        name === "xor_even"
          ? "expected ^ ((buffer[i] & 1) ? 0 : buffer[i])"
          : crc
          ? "(expected >> 8) ^ table[(expected ^ buffer[i]) & 255]"
          : "expected ^ buffer[i]",
      )
      .replace(
        "@CALL@",
        `${name}(seed, buffer, ${
          wide ? "length | (UINT64_C(1) << 32)" : "length"
        }${crc ? ", table" : ""})`,
      );
    const stem = `${directory}/${binary}-${name}`;
    await Deno.writeTextFile(`${stem}.c`, source);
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
      await run(stem, [], 5000);
      console.log(
        `PASS ${binary} ${name}${
          wide ? " high bits" : ""
        } ${optimization}: 2064 executions with UBSan`,
      );
    }
  }

  // AArch64 r_mem_is_zero (libr_util). The nonzero path leaves the loop
  // before the increment and joins the success path at the return slot.
  const scan =
    "ff8300d1e00b00f9e10f00b9ff0b00b901000014e80b40b9e90f40b90801096b" +
    "4a02005401000014e80b40f9e90b80b90801098b08014039e800003401000014" +
    "080080520801001208010012e87f00390b00001401000014e80b40b908050011" +
    "e80b00b9ecffff17280080520801001208010012e87f003901000014e87f4039" +
    "00010012ff830091c0035fd6";
  const scanCode = await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-a",
    "arm",
    "-b",
    "64",
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-c",
    "pdqe.casts=true > /dev/null",
    "-qc",
    `wx ${scan};af;afs uint32_t all_zero(const uint8_t *buf, int32_t n);pdq`,
    "malloc://256",
  ]);
  const scanStem = `${directory}/scan`;
  await Deno.writeTextFile(
    `${scanStem}.c`,
    `
#include <stdint.h>
${scanCode}
int main(void) {
  uint8_t data[32] = {0};
  if (!all_zero(data, -1)) return 1;
  for (int n = 0; n <= 32; ++n) {
    if (!all_zero(data, n)) return 2;
    for (int i = 0; i < 32; ++i) {
      data[i] = 0x80;
      if (all_zero(data, n) != (i >= n)) return 3;
      data[i] = 0;
    }
  }
  return 0;
}
`,
  );
  await run(Deno.env.get("CC") || "cc", [
    "-std=c99",
    "-O2",
    "-fsanitize=undefined",
    "-fno-sanitize-recover=all",
    `${scanStem}.c`,
    "-o",
    scanStem,
  ]);
  await run(scanStem, [], 5000);
  console.log("PASS AArch64 loop with two exits and a shared return slot");
} finally {
  await Deno.remove(directory, { recursive: true });
}
