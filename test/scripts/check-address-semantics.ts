#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const directory = await Deno.makeTempDir({
  prefix: "reflow-address-semantics-",
});
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const decoder = new TextDecoder(), output = decoder.decode(result.stdout);
  if (!result.success) {
    throw Error(`${decoder.decode(result.stderr)}\n${output}`);
  }
  return output;
}
const samples = [
  {
    name: "unsigned_char_load",
    arch: "x86",
    bits: "64",
    cc: "amd64",
    bytes: "0fb60437c3",
    signature: "uint32_t unsigned_char_load(const char *base, uint64_t index)",
    check:
      "unsigned_char_load((const char *)buffer, i) == ((const uint8_t *)buffer)[i]",
  },
  {
    name: "word_advance",
    arch: "x86",
    bits: "64",
    cc: "amd64",
    bytes: "488d0437c3",
    signature:
      "const uint32_t* word_advance(const uint32_t *base, int64_t offset)",
    check:
      "(uintptr_t)word_advance(buffer + 32, ((int64_t)i - 32) * 4) == (uintptr_t)&buffer[i]",
  },
  {
    name: "word_load",
    arch: "x86",
    bits: "64",
    cc: "amd64",
    bytes: "8b04b7c3",
    signature: "uint32_t word_load(const uint32_t *base, uint64_t index)",
    check: "word_load(buffer, i) == buffer[i]",
  },
  {
    name: "pointer_echo",
    arch: "x86",
    bits: "64",
    cc: "amd64",
    bytes: "4889f8c3",
    signature: "uint64_t pointer_echo(const uint32_t *base)",
    check: "pointer_echo(&buffer[i]) == (uintptr_t)&buffer[i]",
  },
  {
    name: "masked_pointer",
    arch: "x86",
    bits: "64",
    cc: "amd64",
    bytes: "4889f883e0f0c3",
    signature: "uint64_t masked_pointer(const uint32_t *base)",
    check:
      "masked_pointer(&buffer[i]) == ((uintptr_t)&buffer[i] & UINT32_C(0xfffffff0))",
  },
  {
    // Both the branch predicate (r0) and the store base (r1) are
    // overwritten in the packet. Only the fallthrough returns the new r0.
    name: "packet_store",
    arch: "kvx",
    bits: "64",
    cc: "reg",
    bytes: "40010088020000ea030004ea010009260000d00f0300006a0000d00f",
    signature:
      "int64_t packet_store(int64_t flag, uint32_t *base, uint32_t value, int64_t other)",
    check:
      "packet_store(i & 1, &buffer[i], i + 17, 99) == ((i & 1) ? 99 : i + 17) && buffer[i] == i + 17",
  },
  // The test shares an address with the store and both register updates.
  // With next = 0 only a nonzero entry flag reaches the second store.
  ...[
    ["packet_latch", "00000088020000ea030004ea010001260000d00f"],
    ["packet_header", "40010088020000ea030004ea010001260000d00ffbffff17"],
  ].map(([name, bytes]) => ({
    name,
    bytes,
    arch: "kvx",
    bits: "64",
    cc: "reg",
    signature:
      `int64_t ${name}(uint32_t flag, uint32_t *base, uint32_t next, uint32_t *other)`,
    check:
      `${name}(i & 1, &buffer[i], 0, &other) == 0 && buffer[i] == (i & 1) && other == ((i & 1) ? 0 : 99)`,
  })),
  {
    name: "v850_byte_load",
    arch: "v850",
    bits: "32",
    cc: "stdc",
    bytes: "0608c709815701007f00",
    signature: "uint32_t v850_byte_load(const uint8_t *base, uint32_t index)",
    check:
      "v850_byte_load((const uint8_t *)buffer, i) == ((const uint8_t *)buffer)[i]",
  },
] as const;
try {
  for (const sample of samples) {
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-w",
      "-n",
      "-a",
      sample.arch,
      "-b",
      sample.bits,
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `wx ${sample.bytes};af;afc ${sample.cc};afs ${sample.signature};pdq`,
      "malloc://128",
    ]);
    const stem = `${directory}/${sample.name}`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#define UT32_MAX UINT32_MAX
#define UT64_MAX UINT64_MAX
${code}
int main(void) {
  uint32_t buffer[64];
  for (unsigned i = 0; i < 64; i++) buffer[i] = 0x87654321u ^ (i * 0x1234567u);
  for (unsigned i = 0; i < 64; i++) {
    uint32_t other = 99;
    if (!(${sample.check})) {
      fprintf(stderr, "${sample.name}: index=%u\\n", i);
      return 1;
    }
  }
  return 0;
}`,
    );
    for (const optimization of ["-O0", "-O2", "-O3"]) {
      await run(Deno.env.get("CC") || "cc", [
        "-std=c99",
        optimization,
        "-fsanitize=undefined",
        "-fno-sanitize-recover=all",
        "-Werror=int-conversion",
        "-Werror=pointer-to-int-cast",
        "-Werror=int-to-pointer-cast",
        `${stem}.c`,
        "-o",
        stem,
      ]);
      await run(stem, []);
      console.log(
        `PASS ${sample.name} ${optimization}: 64 address checks with UBSan`,
      );
    }
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
