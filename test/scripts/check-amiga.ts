// Run after make, with radare2 and its test bins in the sibling checkout.
const root = new URL("../../", import.meta.url);
for (const variant of ["020", "kick13"]) {
  const file = "../radare2/test/bins/amiga/amigaterm_" + variant;
  const result = await new Deno.Command("r2", {
    cwd: root,
    args: [
      "-N",
      "-e",
      "scr.color=0",
      "-e",
      "bin.relocs.apply=true",
      ...(variant === "kick13" ? ["-B", "0x10000"] : []),
      "-A",
      "-i",
      "../radare2/scripts/workbench.r2.js",
      "-i",
      "r2dq.r2.js",
      "-qc",
      "pdql",
      file,
    ],
  }).output();
  const code = new TextDecoder().decode(result.stdout);
  if (!result.success || !/^int main\(/m.test(code)) {
    throw Error(file + "\n" + new TextDecoder().decode(result.stderr));
  }
  for (
    const fragment of [
      'IntuitionBase = OpenLibrary("intuition.library", 1);',
      'GfxBase = OpenLibrary("graphics.library", 1);',
      "Can't open intuition library",
      "Can't open graphics library",
      "Can't open window",
      " = OpenWindow(",
      "AllocMem(82, 65537)",
      '("Read_RS", 0)',
      '("Write_RS", 0)',
      ' = "Ascii Capture";',
      ' = "Xmodem Send";',
      "amiga_lib_BeginIO(",
      "ClearMenuStrip(",
      "ScrollRaster(",
      "d3 = (int16_t)a5;",
    ]
  ) {
    if (!code.includes(fragment)) throw Error(file + " missing " + fragment);
  }
  if (/\b(d[0-7]) = \(\1\);|& (0xff(?:ff)?)\) & \2\)/.test(code)) {
    throw Error(file + " contains a lost sign extension or repeated mask");
  }
  const unknown = code.match(
    /.*(?:unsupported m68k instruction|unlifted ESIL tokens).*/,
  );
  if (unknown) throw Error(file + "\n" + unknown[0]);
  const devices = [
    ...code.matchAll(/OpenDevice\("serial\.device", 0, (\w+), 0\)/g),
  ];
  if (devices.length !== 2 || devices[0][1] === devices[1][1]) {
    throw Error(file + " expected two different serial.device requests");
  }
  console.log("PASS " + file);
}
