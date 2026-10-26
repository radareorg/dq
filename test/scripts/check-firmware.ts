#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Synthetic instructions only: exercise the complete r2 -> IR -> recovered C path.
const directory = await Deno.makeTempDir({ prefix: "reflow-firmware-" });
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const decoder = new TextDecoder();
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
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
const svd = `${directory}/device.svd`;
await Deno.writeTextFile(
  svd,
  `<device><size>8</size><peripherals><peripheral>
<name>SYNTH</name><baseAddress>0x5100</baseAddress><registers><register>
<name>CTRL</name><addressOffset>2</addressOffset>
</register></registers></peripheral></peripherals></device>`,
);
try {
  for (
    const [arch, bits, hex, value] of [
      ["stm8", "16", "9ba62ac751029a81", 42],
      ["v850", "32", "e0076001013240370251e08760017f00", 1],
    ] as const
  ) {
    const binary = `${directory}/${arch}.bin`;
    await Deno.writeFile(
      binary,
      Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))),
    );
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      arch,
      "-b",
      bits,
      "-n",
      "-m",
      "0x8000",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `af;afs void critical(void);pdqe.export=false > /dev/null;pdqe.hardware.svd=${svd} > /dev/null;pdq`,
      binary,
    ]);
    const disable = `__reflow_${arch}_irq_disable()`;
    const enable = `__reflow_${arch}_irq_enable()`;
    if (
      code.includes("unknown_effect") || !code.includes("SYNTH_CTRL =") ||
      code.indexOf(disable) < 0 || code.indexOf(enable) < code.indexOf(disable)
    ) {
      throw Error(`lost IRQ or MMIO operation\n${code}`);
    }
    const source = `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
static volatile uint8_t control;
static unsigned phase;
static void __reflow_${arch}_irq_disable(void) {
  if (phase != 0 || control != 0xa5) abort();
  phase = 1;
}
static void __reflow_${arch}_irq_enable(void) {
  if (phase != 1 || control != ${value}) abort();
  phase = 2;
}
${code.replace(/^#define SYNTH_CTRL .+$/m, "#define SYNTH_CTRL control")}
int main(void) {
  for (unsigned i = 0; i < 1000; i++) {
    phase = 0;
    control = 0xa5;
    critical();
    if (phase != 2 || control != ${value}) abort();
  }
  return 0;
}
`;
    const stem = `${directory}/${arch}`;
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
      await run(stem, []);
      console.log(
        `PASS ${arch} IRQ -> MMIO -> IRQ ordering ${optimization}: 1000 executions with UBSan`,
      );
    }
  }
  for (
    const [name, hex, expected] of [
      ["mul_x_low", "429f81", "(a * b) & 255"],
      ["mul_x_high", "429e81", "(a * b) >> 8"],
      ["mul_y_low", "9042909f81", "(a * b) & 255"],
      ["mul_y_high", "9042909e81", "(a * b) >> 8"],
      ["mul_x_accumulator", "4281", "a"],
      ["mul_y_accumulator", "904281", "a"],
      ["mul_x_carry", "99422503a60181a60081", "1"],
      ["mul_y_carry", "9990422503a60181a60081", "1"],
    ]
  ) {
    const binary = `${directory}/${name}.bin`;
    await Deno.writeFile(
      binary,
      Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))),
    );
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      "stm8",
      "-b",
      "16",
      "-n",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `af;afs uint8_t ${name}(uint16_t x_input, uint16_t y_input, uint8_t accumulator);pdq`,
      binary,
    ]);
    if (code.includes("unknown_effect")) throw Error(code);
    const stem = `${directory}/${name}`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
${code}
int main(void) {
  for (unsigned a = 0; a < 256; a++) {
    for (unsigned b = 0; b < 256; b++) {
      if (${name}(0xa500 | b, 0x5a00 | b, a) != (${expected})) abort();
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
      console.log(
        `PASS ${name} ${optimization}: all 65536 operand pairs with UBSan`,
      );
    }
  }
  for (
    const [arch, bits, hex, operation, trap, vector] of [
      ["v850", "32", "e0074001", "reti", "", -1],
      ["v850", "32", "e0074801", "eiret", "", -1],
      ["v850", "32", "e0074a01", "feret", "", -1],
      ["v850", "32", "e5070001e0074001", "reti", "trap", 5],
      ["v850", "32", "ffd76039e0074001", "reti", "syscall", 255],
      ["stm8", "16", "80", "iret", "", -1],
      ["stm8", "16", "8380", "iret", "trap", -1],
    ] as const
  ) {
    const name = `${arch}_${trap || operation}`;
    const binary = `${directory}/${name}.bin`;
    await Deno.writeFile(
      binary,
      Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))),
    );
    const code = await run(Deno.env.get("R2") || "r2", [
      "-NN",
      "-a",
      arch,
      "-b",
      bits,
      "-n",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      "pdqe.casts=true > /dev/null",
      "-qc",
      `${arch === "v850" ? "e asm.cpu=e2v3;" : ""}af;afn handler;pdq`,
      binary,
    ]);
    const terminal = `__reflow_${arch}_${operation}`;
    const gate = `__reflow_${arch}_${trap}`;
    if (
      !code.includes("void handler(") || !code.includes(`${terminal}();`) ||
      /\breturn\b|unknown_effect|__syscall/.test(code) ||
      trap && !code.includes(`${gate}(${vector >= 0 ? vector : ""});`)
    ) {
      throw Error(`lost firmware transfer semantics\n${code}`);
    }
    const stem = `${directory}/${name}`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `
#include <stdint.h>
#include <stdlib.h>
#include <setjmp.h>
static jmp_buf escape;
static unsigned phase;
${
        trap
          ? `static void ${gate}(${vector >= 0 ? "unsigned vector" : "void"}) {
  if (phase != 0${vector >= 0 ? ` || vector != ${vector}` : ""}) abort();
  phase = 1;
}`
          : ""
      }
static _Noreturn void ${terminal}(void) {
  if (phase != ${trap ? 1 : 0}) abort();
  phase = 2;
  longjmp(escape, 1);
}
${code}
int main(void) {
  if (setjmp(escape) == 0) { handler(); abort(); }
  if (phase != 2) abort();
  return 0;
}
`,
    );
    for (const optimization of ["-O0", "-O2", "-O3"]) {
      await run(Deno.env.get("CC") || "cc", [
        "-std=c11",
        optimization,
        "-fsanitize=undefined",
        "-fno-sanitize-recover=all",
        `${stem}.c`,
        "-o",
        stem,
      ]);
      await run(stem, []);
      console.log(
        `PASS ${name} vector preservation and interrupt return ${optimization}`,
      );
    }
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
