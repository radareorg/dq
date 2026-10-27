#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Exercise the real plugin and compile/run recovered C without rebuilding fixtures.
const plugin = new URL("../../reflow.r2.js", import.meta.url).pathname;
const directory = await Deno.makeTempDir({ prefix: "reflow-inline-" });
async function run(command: string, args: string[]): Promise<string> {
  const result = await new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30000),
  }).output();
  const output = new TextDecoder().decode(result.stdout);
  if (!result.success) {
    throw Error(
      `${command}: ${new TextDecoder().decode(result.stderr)}\n${output}`,
    );
  }
  return output;
}
function assert(name: string, value: boolean): void {
  if (!value) throw Error(name);
  console.log(`PASS ${name}`);
}
async function decompile(
  setup: string,
  commands = "pdq @ 0",
  bits = 64,
  arch = "x86",
) {
  return await run(Deno.env.get("R2") || "r2", [
    "-N",
    "-q",
    "-a",
    arch,
    "-b",
    String(bits),
    "-e",
    "scr.color=0",
    "-i",
    plugin,
    "-c",
    "pdqe.export=false > /dev/null",
    "-c",
    "pdqe.color=false > /dev/null",
    "-c",
    "pdqe.casts=true > /dev/null",
    "-c",
    setup,
    "-c",
    commands,
    "malloc://512",
  ]);
}
const basic =
  "wx e83b00000083c002c3;wx b807000000c3 @ 0x40;af child @ 0x40;af caller @ 0";
const enable = "pdqe.inline=true > /dev/null";
try {
  const toggles = await decompile(
    basic,
    `pdqe.inline;pdq @ 0;${enable};pdq @ 0;afia+ inline @ 0x40;pdq @ 0;pdqe.inline=false > /dev/null;pdq @ 0;${enable};afia- inline @ 0x40;pdq @ 0`,
  );
  assert(
    "inline defaults off and honors both the config toggle and function attribute",
    toggles.startsWith("inline = false\n") &&
      (toggles.match(/child\(/g) ?? []).length === 4 &&
      (toggles.match(/inline_0_result;/g) ?? []).length === 1,
  );

  const cases = [
    { name: "constant", setup: basic, checks: "caller() != 9" },
    {
      name: "external_map",
      setup:
        "o malloc://256 0x1000;ompg +x;wx b807000000c3 @ 0x1000;wx e8fb0f000083c002c3 @ 0;af sym.imp.child @ 0x1000;af caller @ 0",
      mark: 0x1000,
      checks: "caller() != 9",
    },
    {
      name: "register_argument",
      setup:
        "wx bf07000000e83600000083c002c3;wx 8d4703c3 @ 0x40;af child @ 0x40;af caller @ 0;td int child(int x)",
      checks: "caller() != 12",
    },
    {
      name: "early_returns",
      setup:
        "wx e83b00000083c002c3;wx 85ff7406b807000000c3b809000000c3 @ 0x40;af child @ 0x40;af caller @ 0",
      checks: "caller(0) != 11 || caller(1) != 9",
    },
    {
      name: "nested_repeated",
      setup:
        "wx e83b00000089c3e83400000001d8c3;wx e83b00000083c003c3 @ 0x40;wx b807000000c3 @ 0x80;af leaf @ 0x80;af child @ 0x40;af caller @ 0;afia+ inline @ 0x80",
      checks: "caller() != 20",
    },
    {
      name: "zero_address",
      setup:
        "wx b807000000c3;wx e8bbffffff83c002c3 @ 0x40;af child @ 0;af caller @ 0x40",
      mark: 0,
      caller: 0x40,
      checks: "caller() != 9",
    },
    {
      name: "arm64",
      arch: "arm",
      setup:
        "wx fd7bbfa9fd0300910e00009400080011fd7bc1a8c0035fd6;wx 20008052c0035fd6 @ 0x40;af child @ 0x40;af caller @ 0",
      checks: "caller(0) != 3",
    },
  ];
  for (const spec of cases) {
    const code = await decompile(
      `${spec.setup};afia+ inline @ 0x${
        (spec.mark ?? 0x40).toString(16)
      };${enable}`,
      `pdq @ 0x${(spec.caller ?? 0).toString(16)}`,
      64,
      spec.arch,
    );
    assert(
      `${spec.name} expands marked callees`,
      !/\b(?:child|leaf)\(/.test(code) && code.includes("inline_"),
    );
    const source = `${directory}/${spec.name}.c`;
    const binary = `${directory}/${spec.name}`;
    await Deno.writeTextFile(
      source,
      `#include <stdint.h>\n${code}\nint main(void) { return ${spec.checks}; }\n`,
    );
    await run(Deno.env.get("CC") || "cc", [
      "-std=c11",
      "-Werror=implicit-function-declaration",
      source,
      "-o",
      binary,
    ]);
    await run(binary, []);
    console.log(`PASS ${spec.name} recovered C executes correctly`);
    if (spec.name === "early_returns") {
      await run(Deno.env.get("CXX") || "c++", [
        "-x",
        "c++",
        "-std=c++17",
        source,
        "-o",
        binary,
      ]);
      await run(binary, []);
      console.log("PASS early-return exit scopes compile and execute as C++");
    }
  }

  const origins = await decompile(
    `${basic};afia+ inline @ 0x40;${enable}`,
    "pdqo @ 0;pdqa @ 0",
  );
  assert(
    "located modes include callee source offsets and assembly",
    /0x45\s+inline_0_result =/.test(origins) &&
      /0x40\s+\| mov eax, 7/.test(origins) && /0x45\s+\| ret/.test(origins),
  );
  const recursive = await decompile(
    "wx e83b00000083c002c3;wx e8fbffffff83c001c3 @ 0x40;af child @ 0x40;af caller @ 0;afia+ inline @ 0x40;" +
      enable,
  );
  assert(
    "recursive call remains inside a bounded expansion",
    recursive.includes("inline_0_result") &&
      (recursive.match(/child\(/g) ?? []).length === 1,
  );
  const noBody = await decompile(
    `wx e83b000000c3;af+ 0x40 child;af caller @ 0;afia+ inline @ 0x40;${enable}`,
  );
  assert(
    "marked functions without bodies remain calls",
    noBody.includes("child(") && !noBody.includes("inline_"),
  );
  const unbound = await decompile(
    `wx 6a07e83900000083c404c3;wx 8b44240483c003c3 @ 0x40;af child @ 0x40;af caller @ 0;td int child(int x);afia+ inline @ 0x40;${enable}`,
    "pdq @ 0",
    32,
  );
  assert(
    "unbound stack argument names remain calls",
    unbound.includes("child(") && !unbound.includes("inline_"),
  );
  const implicit = await decompile(
    `wx b807000000e83600000083c002c3;wx 83c001c3 @ 0x40;af child @ 0x40;af caller @ 0;afia+ inline @ 0x40;${enable}`,
  );
  assert(
    "implicit entry-register inputs remain calls",
    implicit.includes("child(") && !implicit.includes("inline_"),
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
