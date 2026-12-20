#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Raw instruction fixtures: never rebuild or overwrite committed test binaries.
const directory = await Deno.makeTempDir({ prefix: "reflow-global-pointers-" });
const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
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
        "-c",
        "pdqe.casts=true > /dev/null",
        "-qc",
        `af;${fixture.setup};afs ${fixture.signature};pdqe.export=false > /dev/null;pdq`,
        binary,
      ]);
      // Entry assumptions name the resolved register in a header comment.
      const executable = code.replace(/\/\*[\s\S]*?\*\//g, "");
      if (
        /unknown_effect|18446744073684451328|\bgp\b|\btp\b|\bs0\b/.test(
          executable,
        )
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
    "-c",
    "pdqe.casts=true > /dev/null",
    "-qc",
    "af;pdq",
    comparisons,
  ]);
  console.log(
    "PASS V850 signed immediates never generate malformed address queries",
  );
  // A return-classified opcode can transfer to a replacement link value.
  for (
    const [arch, hex, link] of [
      ["v850", "ffff612f290000087f00", "lp"],
      ["mips", "602fff970800e00300000000", "ra"],
    ]
  ) {
    const stem = `${directory}/${arch}-computed-return`;
    await Deno.writeFile(
      `${stem}.bin`,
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
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      "af;afs void recovered(void);pdq",
      `${stem}.bin`,
    ]);
    if (
      !code.includes("uint16_t") || !code.includes("6064") ||
      !code.includes("__reflow_control_indirect_jump") ||
      code.includes("return 0")
    ) throw Error(`lost replacement return destination\n${code}`);
    // Let the host hold the fixture's initial machine link as a full-width
    // pointer. The recovered halfword load still narrows the destination.
    const executable = code.replace(
      `int32_t ${link};`,
      `uintptr_t ${link} = initial_link;`,
    ).replaceAll(`(uintptr_t)(uint32_t)${link}`, `(uintptr_t)${link}`);
    if (executable === code) throw Error(`missing link input\n${code}`);
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <setjmp.h>
static jmp_buf landing;
static uintptr_t initial_link, observed;
static unsigned transfers;
static uint16_t slot;
static __attribute__((noreturn)) void __reflow_control_indirect_jump(uintptr_t target) {
  observed = target;
  transfers++;
  longjmp(landing, 1);
}
${executable}
int main(void) {
  const uint16_t values[] = {0, 1, 0x7fff, 0x8000, 0xffff};
  for (unsigned i = 0; i < sizeof(values)/sizeof(values[0]); i++) {
    slot = values[i];
    initial_link = (uintptr_t)&slot - 12128;
    transfers = 0;
    if (!setjmp(landing)) {
      recovered();
      abort();
    }
    if (observed != ${
        arch === "v850" ? "(slot & 0xfffeu)" : "slot"
      } || transfers != 1) abort();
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
      `PASS ${arch}: replacement link load and non-returning transfer execute with UBSan`,
    );
  }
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
      "-c",
      "pdqe.casts=true > /dev/null",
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
