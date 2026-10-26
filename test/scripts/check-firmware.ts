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
} finally {
  await Deno.remove(directory, { recursive: true });
}
