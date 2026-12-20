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
async function checkC(name: string, source: string, checks: string) {
  const stem = `${directory}/${name}`;
  await Deno.writeTextFile(
    `${stem}.c`,
    `
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#define UT32_MAX UINT32_MAX
#define UT64_MAX UINT64_MAX
${source}`,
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
    console.log(`PASS ${name} ${optimization}: ${checks} with UBSan`);
  }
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
    // The second test samples r0 before overwriting it. The loop returns
    // the remaining count, so taking the second exit must skip the decrement.
    name: "packet_side_copy",
    arch: "kvx",
    bits: "64",
    cc: "reg",
    bytes: "42018008000180880300006ac2ff0861fcffff170000d08f0200006a",
    signature:
      "int64_t packet_side_copy(int64_t n, uint32_t *base, int64_t count, int64_t other)",
    check:
      "packet_side_copy(i & 1, buffer, i >> 1, 7) == ((i & 1) ? 0 : (i >> 1))",
  },
  {
    // Same guards, returning the copied register. A zero count bypasses the copy.
    name: "packet_copy_result",
    arch: "kvx",
    bits: "64",
    cc: "reg",
    bytes: "42018008000180880300006ac2ff0861fcffff170000d00f",
    signature:
      "int64_t packet_copy_result(int64_t n, uint32_t *base, int64_t count, int64_t other)",
    check:
      "packet_copy_result(i & 1, buffer, i >> 1, 7) == ((i >> 1) ? 7 : (i & 1))",
  },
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
    await checkC(
      sample.name,
      `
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
      "64 address checks",
    );
  }

  // Both loops store the countdown through zero. Only the latch version
  // decrements on the final iteration. An initial exit skips every store.
  for (
    const [name, bytes, last] of [
      [
        "packet_countdown",
        "0300006a42018008c0ff7f88c0ff00e1010104e1010001260000d00f",
        -1,
      ],
      [
        "packet_side_store",
        "0300006a8201800840018088010104e101000126c0ff0061fbffff170000d00f",
        0,
      ],
    ] as const
  ) {
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      "kvx",
      "-b",
      "64",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `af;afc reg;afs int64_t ${name}(int64_t n, uint32_t *base, int64_t enabled, int64_t start);pdq`,
      "hex://" + bytes,
    ]);
    await checkC(
      name,
      `
${code}
int main(void) {
  for (int enabled = 0; enabled <= 1; enabled++) {
    for (int start = 0; start < 32; start++) {
      uint32_t buffer[33];
      for (int i = 0; i < 33; i++) buffer[i] = UINT32_MAX;
      if (${name}(42, buffer, enabled, start) != (enabled ? ${last} : start)) return 1;
      for (int i = 0; i < 33; i++) {
        uint32_t expected = enabled && i <= start ? start - i : UINT32_MAX;
        if (buffer[i] != expected) return 2;
      }
    }
  }
  return 0;
}`,
      "64 countdowns",
    );
  }

  // Supply an explicit block so this also checks decoders that expose
  // the predicates but lack conditional trap edges.
  function simtCode(bytes: string) {
    return run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      "ptx",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      `e asm.cpu=sm_110;af+ 0 simt;afb+ 0 0 ${
        bytes.length / 2
      };afs void simt(void);pdq`,
      "hex://" + bytes,
    ]);
  }

  // Opposite execution guards with the same target guard. Nesting the
  // first call in the second would execute it on exactly the wrong lanes.
  const calls = await simtCode(
    "44092400000000000000c00000ea0f00" +
      "4483dc02fcffffffffffc30000ea3f00" +
      "4d890000000000000000800300ea0f00",
  );
  await checkC(
    "simt_calls",
    `
static bool p0, p1;
static int direct, indirect, exits;
static int32_t _160(void) { direct++; return 0; }
static int32_t invoke(void) { indirect++; return 0; }
#define r2 (&invoke)
#define __reflow_unknown_effect(msg) (++exits)
${calls}
int main(void) {
  for (unsigned active = 0; active < 16; active++)
  for (unsigned exec = 0; exec < 16; exec++)
  for (unsigned target = 0; target < 16; target++)
  for (unsigned bit = 1; bit < 16; bit <<= 1) {
    p0 = exec & bit;
    p1 = target & bit;
    direct = indirect = exits = 0;
    bool enabled = active & bit;
    if (enabled) simt();
    if (direct != (enabled && p0 && p1) ||
        indirect != (enabled && !p0 && p1) ||
        exits != (enabled && !p0)) return 1;
  }
  return 0;
}`,
    "16384 lane checks",
  );

  // r5 = 7, @p0 r5 = 11, @p1 STG r5. Observe the opaque store without
  // assuming a host address for its descriptor. The harness selects lanes.
  for (const inverted of [false, true]) {
    const bytes = "0278050007000000000f000000e20f00" +
      (inverted ? "0288" : "0208") + "05000b000000000f000000e20f00" +
      (inverted ? "8699" : "8619") + "0002050000002419100c00e21f00";
    const code = await simtCode(bytes);
    await checkC(
      inverted ? "simt_inverse" : "simt",
      `
static bool p0, p1;
static int stores, stored;
#define __reflow_unknown_effect(msg) do { stores++; stored = r5; } while (0)
${code}
int main(void) {
  const unsigned invert = ${inverted ? 15 : 0};
  for (unsigned active = 0; active < 16; active++)
  for (unsigned writes = 0; writes < 16; writes++)
  for (unsigned accesses = 0; accesses < 16; accesses++)
  for (unsigned bit = 1; bit < 16; bit <<= 1) {
    p0 = writes & bit;
    p1 = accesses & bit;
    stores = stored = 0;
    if (active & bit) simt();
    int expected = (active & (accesses ^ invert) & bit) != 0;
    int value = ((writes ^ invert) & bit) ? 11 : 7;
    if (stores != expected || stored != expected * value) return 1;
  }
  return 0;
}`,
      "16384 lane checks",
    );
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
