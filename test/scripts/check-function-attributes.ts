#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
// Exercise current r2 attributes without rebuilding any committed fixture.
import { functionAttributes } from "../../src/analysis/FunctionAttributes.ts";
import {
  AssignmentNode,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemberAccessExpr,
  ReturnNode,
  VarRefExpr,
} from "../../src/ast/HighLevelAST.ts";
import { CCodeGenerator } from "../../src/codegen/CCodeGenerator.ts";
import { SwiftCodeGenerator } from "../../src/codegen/SwiftCodeGenerator.ts";
const plugin = new URL("../../r2dq.r2.js", import.meta.url).pathname;
const directory = await Deno.makeTempDir({ prefix: "reflow-attributes-" });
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
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}
async function decompile(setup: string, commands: string, arch = "x86") {
  return await run(Deno.env.get("R2") || "r2", [
    "-NN",
    "-q",
    "-a",
    arch,
    "-b",
    "64",
    "-i",
    plugin,
    "-c",
    "pdqe.export=false > /dev/null",
    "-c",
    "pdqe.color=false > /dev/null",
    "-c",
    setup,
    "-c",
    commands,
    "malloc://512",
  ]);
}
try {
  const setup =
    "wx bf07000000e836000000c3;wx e91b000000 @ 0x40;wx e91b000000 @ 0x60;wx 8d4703c3 @ 0x80;af target @ 0x80;af bridge @ 0x60;af alias @ 0x40;af caller @ 0;afs int target(int value) @ 0x80";
  const code = await decompile(setup, "pdq @ 0x80;pdq @ 0x40;pdq @ 0");
  assert(
    "thunk chains recover typed forwarding and direct caller arguments",
    code.includes("int alias(int value)") &&
      code.includes("return target(value)") &&
      code.includes("return target(7)"),
  );
  const source = `${directory}/thunks.c`, executable = `${directory}/thunks`;
  await Deno.writeTextFile(
    source,
    `#include <stdint.h>\n${code}\nint main(void) { return caller() != 10 || alias(8) != 11; }\n`,
  );
  await run(Deno.env.get("CC") || "cc", [
    "-std=c11",
    "-Werror=implicit-function-declaration",
    source,
    "-o",
    executable,
  ]);
  await run(executable, []);
  console.log("PASS recovered thunk C compiles and executes");
  const arm = await decompile(
    "wx fd7bbfa9fd030091e00080520d000094fd7bc1a8c0035fd6;wx 101080d200021fd6 @ 0x40;wx 000c0011c0035fd6 @ 0x80;af target @ 0x80;af alias @ 0x40;af caller @ 0;afs int target(int value) @ 0x80",
    "pdq @ 0x80;pdq @ 0x40;pdq @ 0",
    "arm",
  );
  assert(
    "ARM64 register veneers recover the target and forwarded parameter",
    arm.includes("return target(value)") && arm.includes("target(7)"),
  );
  await Deno.writeTextFile(
    source,
    `#include <stdint.h>\n${arm}\nint main(void) { return caller() != 10 || alias(8) != 11; }\n`,
  );
  await run(Deno.env.get("CC") || "cc", [
    "-std=c11",
    "-Werror=implicit-function-declaration",
    source,
    "-o",
    executable,
  ]);
  await run(executable, []);
  console.log("PASS recovered ARM64 veneer C executes");
  const voidVeneer = await decompile(
    "wx 101080d200021fd6 @ 0x40;wx 200000b9c0035fd6 @ 0x80;af target @ 0x80;af alias @ 0x40;afs void target(int a, int *b, int c, int d, int e, int f, int g, int h, int ninth, int tenth) @ 0x80",
    "pdq @ 0x40",
    "arm",
  );
  assert(
    "void ARM64 veneers forward stack parameters in a call statement",
    /^\s+target\(a, b, c, d, e, f, g, h, ninth, tenth\);$/m.test(voidVeneer),
  );
  const untyped = await decompile(
    "wx e93b000000 @ 0x40;wx c3 @ 0x80;af target @ 0x80;af alias @ 0x40",
    "pdq @ 0x40",
  );
  assert(
    "a named target without a prototype retains the machine transfer",
    untyped.includes("__reflow_control_indirect_jump(") &&
      !untyped.includes("target("),
  );
  const variadic = await decompile(
    "wx 101080d200021fd6 @ 0x40;wx c0035fd6 @ 0x80;af target @ 0x80;af alias @ 0x40;afs int target(int value, ...) @ 0x80",
    "pdq @ 0x40",
    "arm",
  );
  assert(
    "ARM64 variadic veneers retain the machine transfer",
    variadic.includes("__reflow_control_indirect_jump(") &&
      !variadic.includes("target("),
  );
  const adjusted = await decompile(
    "wx bf07000000e836000000c3;wx 83c701e938000000 @ 0x40;wx 8d4703c3 @ 0x80;af target @ 0x80;af alias @ 0x40;af caller @ 0;afs int target(int value) @ 0x80;afia+ T @ 0x40",
    "pdq @ 0",
  );
  assert(
    "an argument-adjusting wrapper keeps its identity despite a T marker",
    adjusted.includes("alias(7)") && !adjusted.includes("target(7)"),
  );
  const terminal = await decompile(
    "wx e83b000000b807000000c3;wx c3 @ 0x40;af stop @ 0x40;af caller @ 0;afia+ N @ 0x40",
    "pdq @ 0;afia- N @ 0x40;pdq @ 0",
  );
  assert(
    "attribute edits refresh nonreturning call continuations",
    (terminal.match(/return 7;/g) ?? []).length === 1 &&
      (terminal.match(/stop\(/g) ?? []).length === 1,
  );
  const unused = await decompile(
    "wx bf07000000e836000000b809000000c3;wx 8d4703c3 @ 0x40;af leaf @ 0x40;af caller @ 0;afs int leaf(int value) @ 0x40",
    "pdq @ 0",
  );
  assert(
    "unused verified pure arithmetic calls disappear",
    !unused.includes("leaf(") && unused.includes("return 9;"),
  );
  const writes = await decompile(
    "wx bf07000000e836000000b809000000c3;wx c70701000000b803000000c3 @ 0x40;af leaf @ 0x40;af caller @ 0;afs int leaf(int *value) @ 0x40",
    "pdq @ 0",
  );
  assert(
    "writes through an argument block pure-call elimination",
    writes.includes("leaf("),
  );
  const range: [number, number] = [0, 1];
  const startup = new FunctionNode(
    range,
    "on_start",
    { returnType: { name: "void" }, parameters: [] } as any,
    new BlockNode(range, [
      new AssignmentNode(
        range,
        new VarRefExpr(range, "counter"),
        new ConstExpr(range, 5),
      ),
    ]),
  );
  startup.attributes = functionAttributes("SC");
  const shutdown = new FunctionNode(
    range,
    "on_exit",
    startup.signature,
    new BlockNode(range, [
      new ExprStmtNode(
        range,
        new CallExpr(range, "puts", [new ConstExpr(range, "finished")]),
      ),
    ]),
  );
  shutdown.attributes = functionAttributes("SD");
  const annotated = `${directory}/annotations.c`;
  await Deno.writeTextFile(
    annotated,
    `#include <stdint.h>\n#include <stdio.h>\nstatic int counter;\n${
      new CCodeGenerator().generateFunction(startup)
    }${
      new CCodeGenerator().generateFunction(shutdown)
    }int main(void) { return counter != 5; }\n`,
  );
  await run(Deno.env.get("CC") || "cc", [
    "-std=c11",
    annotated,
    "-o",
    executable,
  ]);
  assert(
    "C constructor and destructor annotations execute at process boundaries",
    (await run(executable, [])).trim() === "finished",
  );
  const getter = new FunctionNode(
    range,
    "Widget.read",
    {
      returnType: { name: "int" },
      parameters: [{
        name: "self",
        storage: "x20",
        type: { name: "Widget *" },
      }],
    } as any,
    new BlockNode(range, [
      new ReturnNode(
        range,
        new MemberAccessExpr(range, new VarRefExpr(range, "self"), "value"),
      ),
    ]),
  );
  getter.receiver = { name: "self", storage: "x20", owner: "Widget" };
  getter.attributes = functionAttributes("M");
  const never = new FunctionNode(
    range,
    "stop",
    { returnType: { name: "int" }, parameters: [] } as any,
    new BlockNode(range, [
      new ExprStmtNode(range, new CallExpr(range, "fatalError", [])),
    ]),
  );
  never.attributes = functionAttributes("NIS");
  const swift = `${directory}/attributes.swift`;
  await Deno.writeTextFile(
    swift,
    `struct Widget { var value: Int32 }\n${
      new SwiftCodeGenerator().generateFunction(getter)
    }${
      new SwiftCodeGenerator().generateFunction(never)
    }if Widget(value: 7).read() != 7 { fatalError() }\n`,
  );
  await run(Deno.env.get("SWIFTC") || "swiftc", [
    "-module-cache-path",
    `${directory}/swift-modules`,
    swift,
    "-o",
    executable,
  ]);
  await run(executable, []);
  console.log(
    "PASS Swift receiver extensions, inline and Never annotations compile and execute",
  );
} finally {
  await Deno.remove(directory, { recursive: true });
}
