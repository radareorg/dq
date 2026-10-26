#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Raw instruction fixtures: never rebuild or overwrite committed test binaries.
const directory = await Deno.makeTempDir({ prefix: "reflow-global-pointers-" });
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const decoder = new TextDecoder();
async function run(command: string, args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const output = decoder.decode(result.stdout);
  if (
    !result.success ||
    /Invalid tmpseek address|Invalid command/.test(
      decoder.decode(result.stderr),
    )
  ) {
    throw Error(`${command}\n${decoder.decode(result.stderr)}\n${output}`);
  }
  return output;
}
const fixtures = [
  {
    name: "mips_gp",
    arch: "mips",
    hex: "f0ff82270800e00300000000",
    setup: "e anal.gp=0x1800000",
    signature: "uint32_t recovered(void)",
    expected: "25165808u",
    inputs: false,
  },
  {
    name: "mips_readonly",
    arch: "mips",
    hex: "211004020800e00300000000",
    setup: "ar s0=0x20000;e anal.roregs=s0",
    signature: "uint32_t recovered(uint32_t input)",
    expected: "(uint32_t)(input + 0x20000u)",
    inputs: true,
  },
  {
    name: "v850_gp",
    arch: "v850",
    hex: "444681fe2846e80608507f00",
    setup: "e anal.gp=0x1800000",
    signature: "uint32_t recovered(void)",
    expected: "0x106e8u",
    inputs: false,
  },
  {
    name: "v850_readonly",
    arch: "v850",
    hex: "05507f00",
    setup: "ar tp=0x20000;e anal.roregs=tp",
    signature: "uint32_t recovered(void)",
    expected: "0x20000u",
    inputs: false,
  },
];
try {
  for (const fixture of fixtures) {
    // Exercise both MIPS byte orders with the same instruction words.
    for (const bigEndian of fixture.arch === "mips" ? [false, true] : [false]) {
      const name = fixture.name + (bigEndian ? "_be" : "_le");
      const words = fixture.hex.match(/.{8}/g);
      const hex = bigEndian
        ? words!.map((word) => word.match(/../g)!.reverse().join("")).join("")
        : fixture.hex;
      const binary = `${directory}/${name}.bin`;
      await Deno.writeFile(
        binary,
        Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))),
      );
      const code = await run(Deno.env.get("R2") || "r2", [
        "-NN",
        "-a",
        fixture.arch,
        "-b",
        "32",
        "-n",
        "-e",
        `cfg.bigendian=${bigEndian}`,
        "-e",
        "scr.color=0",
        "-i",
        plugin,
        "-qc",
        `af;${fixture.setup};afs ${fixture.signature};pdqe.export=false > /dev/null;pdq`,
        binary,
      ]);
      if (
        /unknown_effect|18446744073684451328|\bgp\b|\btp\b|\bs0\b/.test(code)
      ) throw Error(`${name}: unresolved fixed register\n${code}`);
      const stem = `${directory}/${name}`;
      await Deno.writeTextFile(
        `${stem}.c`,
        `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
${code}
int main(void) {
  const uint32_t values[] = {0, 1, 255, 0x7fffffff, 0x80000000, 0xffffffff};
  for (unsigned i = 0; i < sizeof(values)/sizeof(values[0]); i++) {
    uint32_t input = values[i];
    if (recovered(${
          fixture.inputs ? "input" : ""
        }) != ${fixture.expected}) abort();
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
          "-Werror=int-conversion",
          `${stem}.c`,
          "-o",
          stem,
        ]);
        await run(stem, []);
      }
      console.log(
        `PASS ${name}: recovered fixed values execute correctly at -O0/-O2 with UBSan`,
      );
    }
  }
  const comparisons = `${directory}/v850-negative-immediates.bin`;
  await Deno.writeFile(
    comparisons,
    Uint8Array.from(
      "0506c4ff0506c2ff0506d1ff0506a4ff0506c6ff050684ff7f00".match(/../g)!.map((
        b,
      ) => parseInt(b, 16)),
    ),
  );
  await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-a",
    "v850",
    "-b",
    "32",
    "-n",
    "-i",
    plugin,
    "-qc",
    "af;pdq",
    comparisons,
  ]);
  console.log(
    "PASS V850 signed immediates never generate malformed address queries",
  );
  // The exact V850 table materialization from the tacos firmware, followed by
  // a variable scaled load; MIPS uses the equivalent gp + (index << 2).
  for (
    const [arch, hex, setup] of [
      [
        "v850",
        "444681fe2846e806c232c831265701007f00",
        "e anal.gp=0x1800000;f crc32_table=0x106e8",
      ],
      [
        "mips",
        "ff0088308040080021401c010000028d0800e00300000000",
        "e anal.gp=0x106e8;f crc32_table=0x106e8",
      ],
    ]
  ) {
    const binary = `${directory}/${arch}-table.bin`;
    await Deno.writeFile(
      binary,
      Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))),
    );
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      arch,
      "-b",
      "32",
      "-n",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      `af;${setup};afs uint32_t recovered(uint32_t input);pdq`,
      binary,
    ]);
    if (
      !code.includes("crc32_table") || !/\)\s*\[[^\]]+\]/.test(code) ||
      code.includes("unknown_effect")
    ) throw Error(`${arch}: lost table subscript\n${code}`);
    const stem = `${directory}/${arch}-table`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
static uint32_t crc32_table[256];
${code}
int main(void) {
  for (unsigned i = 0; i < 256; i++) crc32_table[i] = i * 7919 + 17;
  for (unsigned i = 0; i < 256; i++) {
    if (recovered(i) != crc32_table[i]) abort();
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
      "-Werror=int-conversion",
      `${stem}.c`,
      "-o",
      stem,
    ]);
    await run(stem, []);
    console.log(
      `PASS ${arch}: named global table subscript executes all 256 entries with UBSan`,
    );
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
