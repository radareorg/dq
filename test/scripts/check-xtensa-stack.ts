#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
const directory = await Deno.makeTempDir({ prefix: "reflow-xtensa-stack-" });
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const r2 = Deno.env.get("R2") || "r2";
const cc = Deno.env.get("CC") || "cc";
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const out = new TextDecoder().decode(result.stdout),
    err = new TextDecoder().decode(result.stderr);
  if (!result.success || /ERROR|unsupported expr/.test(out + err)) {
    throw Error(`${command}\n${out}\n${err}`);
  }
  return out;
}
const flags = [
  "-std=c99",
  "-Werror=int-conversion",
  "-Werror=int-to-pointer-cast",
  "-Werror=pointer-to-int-cast",
  "-Wno-deprecated-non-prototype",
  "-Wno-parentheses-equality",
];
try {
  for (
    const spec of [
      {
        name: "stack_slot",
        bytes: "3681002931a2c10c65030028311df0",
        type: "int",
        args: "int value",
        callee: "void mutate_slot(int *slot)",
        body: "static void mutate_slot(int *slot) { *slot += 7; }",
        expected: "value + 7",
        metadata: "",
      },
      {
        name: "stack_byte",
        bytes: "3681002931a2c10c65030022010c1df0",
        type: "int",
        args: "int value",
        callee: "void mutate_slot(uint8_t *slot)",
        body: "static void mutate_slot(uint8_t *slot) { slot[0] ^= 0xff; }",
        expected: "((uint32_t)value & 255) ^ 255",
        metadata: "",
      },
      {
        name: "stack_buffer",
        bytes: "368100a2c114a5030028511df0",
        type: "uint32_t",
        args: "void",
        callee: "void mutate_slot(uint32_t *slot)",
        body:
          "static void mutate_slot(uint32_t *slot) { for (unsigned i=0;i<6;i++) slot[i]=77+i; }",
        expected: "77",
        metadata: "afvs 44 var_2ch int32_t;",
      },
    ]
  ) {
    const code = await run(r2, [
      "-NN",
      "-a",
      "xtensa",
      "-b",
      "32",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      `wx ${spec.bytes};wx 3641001df0 @ 0x40;af @ 0x40;afs ${spec.callee} @ 0x40;af @ 0;${spec.metadata}afs ${spec.type} ${spec.name}(${spec.args}) @ 0;pdqe.casts=true > /dev/null;pdq @ 0`,
      "malloc://128",
    ]);
    const stem = `${directory}/${spec.name}`;
    await Deno.writeTextFile(
      `${stem}.c`,
      `#include <stdint.h>\n#include <stdbool.h>\n#include <stdlib.h>\n${spec.body}\n${code}\nint main(void) { for(int value=-255;value<256;value++) if (${spec.name}(${
        spec.args === "void" ? "" : "value"
      }) != (${spec.expected})) abort(); return 0; }\n`,
    );
    for (const optimization of ["-O0", "-O2"]) {
      await run(cc, [
        ...flags,
        optimization,
        "-fsanitize=address,undefined",
        "-fno-sanitize-recover=all",
        `${stem}.c`,
        "-o",
        stem,
      ]);
      await run(stem, []);
    }
    console.log(
      `PASS Xtensa ${spec.name}: escaped stack storage, -O0/-O2 with ASan/UBSan`,
    );
  }
  // Optional original firmware: syntax-check verbatim output with external declarations.
  if (Deno.args[0]) {
    const code = await run(r2, [
      "-NN",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-qc",
      "aaa;pdqe.casts=true > /dev/null;pdq @ entry0;pdq @ 0x4008b2f0",
      Deno.args[0],
    ]);
    const functions = [...new Set(code.match(/\bfcn_[0-9a-f]+(?=\()/g))].filter(
      (n) => n !== "fcn_4008b2f0",
    );
    const locations = [...new Set(code.match(/\bloc_[A-Za-z0-9_]+/g))];
    const objects = [
      ...new Set(code.match(/\b(?:global_|str_)[A-Za-z0-9_]+/g)),
    ];
    const declarations = [...functions, ...locations].map((n) =>
      `extern int32_t ${n}();`
    ).join("\n") + "\n" + objects.map((n) =>
      `extern uintptr_t ${n};`
    ).join("\n");
    const path = `${directory}/firmware.c`;
    await Deno.writeTextFile(
      path,
      `#include <stdint.h>\n#include <stdbool.h>\n#define UT32_MAX UINT32_MAX\n${declarations}\n${code}`,
    );
    await run(cc, [...flags, "-fsyntax-only", path]);
    console.log(
      "PASS Xtensa firmware entry0 and 0x4008b2f0: verbatim recovered C compiles",
    );
  }
} finally {
  await Deno.remove(directory, { recursive: true });
}
