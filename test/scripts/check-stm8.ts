#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run
// Independent synthetic STM8 device accesses; no firmware input is used.
const directory = await Deno.makeTempDir({ prefix: "reflow-stm8-" });
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const svd = `${directory}/device.svd`;
const binary = `${directory}/sample.bin`;
await Deno.writeTextFile(
  svd,
  `<device><size>8</size><peripherals><peripheral>
<name>SYNTH</name><baseAddress>0x5100</baseAddress><registers><register>
<name>CTRL</name><addressOffset>2</addressOffset><fields>
<field><name>READY</name><bitOffset>2</bitOffset><bitWidth>1</bitWidth></field>
<field><name>ENABLE</name><bitOffset>3</bitOffset><bitWidth>1</bitWidth></field>
</fields></register></registers></peripheral></peripherals></device>`,
);
async function decompile(hex: string): Promise<string> {
  await Deno.writeFile(
    binary,
    Uint8Array.from(hex.match(/../g)!.map((byte) => parseInt(byte, 16))),
  );
  const command =
    `af @ 0x8000;afn sample @ 0x8000;pdqe.export=false;pdqe.hardware.svd=${svd};pdq @ 0x8000`;
  const result = await new Deno.Command("r2", {
    args: [
      "-NN",
      "-a",
      "stm8",
      "-b",
      "16",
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
      command,
      binary,
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) throw Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout);
}
function assert(name: string, okay: boolean, code: string) {
  if (!okay) throw Error(`FAIL ${name}\n${code}`);
  console.log(`PASS ${name}`);
}
try {
  // LD A,$5102; LD $40,A; BSET $5102,#2; BRES $5102,#3; RET
  const code = await decompile("c65102b740721451027217510281");
  assert(
    "real r2 produces typed volatile names and SVD field masks",
    code.includes("#define SYNTH_CTRL (*(volatile uint8_t *)0x5102)") &&
      code.includes("SYNTH_CTRL_READY_Msk") &&
      code.includes("~SYNTH_CTRL_ENABLE_Msk"),
    code,
  );
  assert(
    "device read captured once and returned through its saved register",
    /uint8_t a = SYNTH_CTRL;/.test(code) && code.includes("return a;") &&
      !code.includes("return SYNTH_CTRL") && !code.includes("unknown_effect"),
    code,
  );
  // LD A,$5102; LD A,#$2A; RET: the first read can have device side effects.
  const unused = await decompile("c65102a62a81");
  assert(
    "unused device read survives the complete optimizer pipeline",
    /a = SYNTH_CTRL;/.test(unused) && unused.includes("return 42;"),
    unused,
  );
  // PUSHW X; LDW X,#$1234; LD A,(X); AND A,#$10; POPW X; RET
  const saved = await decompile("89ae1234f6a4108581");
  assert(
    "saved index register does not change an earlier load's address",
    saved.includes("0x1234") && saved.includes("& 16") && !saved.includes("sp"),
    saved,
  );
  // LD A,#$FF; SCF; ADC A,#0; JRC carry; LD A,#0; RET; carry: LD A,#1; RET
  const carry = await decompile("a6ff99a9002503a60081a60181");
  assert(
    "carry survives full-width arithmetic and constant folding",
    carry.includes("return 1;") && !carry.includes("unknown_effect"),
    carry,
  );
  // BTJT $5102,#2,set; LD A,#0; RET; set: LD A,#1; RET
  const tested = await decompile("7204510203a60081a60181");
  assert(
    "bit-test branches preserve the unconditional carry definition",
    /stm8_c = .*SYNTH_CTRL/.test(tested) && /if \(/.test(tested) &&
      tested.includes("return 0;") && tested.includes("return 1;"),
    tested,
  );
  // LDW X,#$1234; LD A,#$56; LD XH,A; LD A,XL; RET
  const high = await decompile("ae1234a656959f81");
  assert(
    "writing XH preserves XL through the complete pipeline",
    high.includes("return 52;"),
    high,
  );
  // LDW X,#$1234; LD A,#$56; LD XL,A; LD A,XH; RET
  const low = await decompile("ae1234a656979e81");
  assert(
    "writing XL preserves XH through the complete pipeline",
    low.includes("return 18;"),
    low,
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
