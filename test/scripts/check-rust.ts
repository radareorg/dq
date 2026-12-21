// Compile recovered Rust and compare its behavior with the native fixtures.
import { RustCodeGenerator } from "../../src/codegen/RustCodeGenerator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../../src/ir/IR.ts";
import { BinaryOperator, UnaryOperator } from "../../src/ir/IRTypes.ts";
if (Deno.build.os !== "darwin" || Deno.build.arch !== "aarch64") {
  throw new Error(
    "Rust runtime checks use the committed Darwin arm64 fixtures",
  );
}

// Source-level control flow that does not appear in the three native fixtures.
const range: [number, number] = [1, 2];
const integer = TypeInfo.integer(32);
const ref = (name: string) => new VarRefExpr(range, name, integer);
const constant = (n: number) => new ConstExpr(range, n, integer);
const binary = (op: BinaryOperator, a: string, b: number) =>
  new BinaryExpr(range, op, ref(a), constant(b));
const increment = new AssignmentNode(
  range,
  ref("i"),
  binary(BinaryOperator.Add, "i", 1),
);
const block = (...statements: any[]) => new BlockNode(range, statements);
const declaration = (name: string) =>
  new VariableDeclNode(range, name, integer as any, constant(0));
const functionNode = (name: string, body: BlockNode, params: string[] = []) =>
  new FunctionNode(
    range,
    name,
    {
      name,
      returnType: integer,
      parameters: params.map((name) => ({ name, type: integer })),
    } as any,
    body,
  );
const counted = functionNode(
  "counted",
  block(
    declaration("i"),
    declaration("sum"),
    new LoopNode(
      range,
      LoopType.For,
      undefined,
      binary(BinaryOperator.Lt, "i", 4),
      increment,
      block(
        new IfNode(
          range,
          binary(BinaryOperator.Eq, "i", 1),
          block(new ContinueNode(range)),
        ),
        new AssignmentNode(
          range,
          ref("sum"),
          new BinaryExpr(range, BinaryOperator.Add, ref("sum"), ref("i")),
        ),
      ),
    ),
    new ReturnNode(range, ref("sum")),
  ),
);
const rotated = functionNode(
  "rotated",
  block(
    declaration("i"),
    new LoopNode(
      range,
      LoopType.DoWhile,
      undefined,
      binary(BinaryOperator.Lt, "i", 5),
      undefined,
      block(
        increment,
        new IfNode(
          range,
          binary(BinaryOperator.Lt, "i", 3),
          block(new ContinueNode(range)),
        ),
      ),
    ),
    new ReturnNode(range, ref("i")),
  ),
);
const logical = functionNode(
  "logical",
  block(
    new AssignmentNode(range, ref("n"), binary(BinaryOperator.Add, "n", 1)),
    new ReturnNode(
      range,
      new ConditionalExpr(
        range,
        new UnaryExpr(range, UnaryOperator.LogicalNot, ref("n")),
        constant(1),
        constant(2),
      ),
    ),
  ),
  ["n"],
);
const matched = functionNode(
  "matched",
  block(
    declaration("sum"),
    new SwitchNode(range, ref("n"), [
      new SwitchCase(
        range,
        0,
        block(
          new IfNode(
            range,
            binary(BinaryOperator.Eq, "n", 0),
            block(new BreakNode(range)),
          ),
        ),
      ),
      new SwitchCase(
        range,
        1,
        block(
          new AssignmentNode(range, ref("sum"), constant(2)),
          new BreakNode(range),
        ),
      ),
      new SwitchCase(
        range,
        "default",
        block(
          new AssignmentNode(range, ref("sum"), constant(7)),
          new BreakNode(range),
        ),
      ),
    ]),
    new ReturnNode(range, ref("sum")),
  ),
  ["n"],
);
const generator = new RustCodeGenerator();
const syntaxProgram =
  [counted, rotated, logical, matched].map((f) => generator.generateFunction(f))
    .join("\n") + `\nfn main() {
  assert_eq!(counted(), 5); assert_eq!(rotated(), 5);
  assert_eq!(logical(-1), 1); assert_eq!(logical(0), 2);
  assert_eq!(matched(0), 0); assert_eq!(matched(1), 2); assert_eq!(matched(2), 7);
}\n`;
async function checkRendererControlFlow() {
  await run(await compile("renderer_control_flow", syntaxProgram));
  console.log(
    "PASS Rust renderer: continue, match breaks, mutable parameters and scalar booleans compile and execute",
  );
}
const fixture = new URL("../bin/rust/", import.meta.url).pathname;
const output = new URL("../.out/rust-runtime/", import.meta.url).pathname;
Deno.mkdirSync(output, { recursive: true });
const decoder = new TextDecoder();
const run = async (command: string, args: string[] = []) => {
  const child = new Deno.Command(command, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  }, 60000);
  let result;
  try {
    result = await child.output();
  } finally {
    clearTimeout(timer);
  }
  if (!result.success) {
    throw new Error(`${command} failed:\n${decoder.decode(result.stderr)}`);
  }
  return decoder.decode(result.stdout);
};
const compile = async (name: string, source: string): Promise<string> => {
  const path = output + name;
  Deno.writeTextFileSync(path + ".rs", source);
  await run(Deno.env.get("RUSTC") ?? "rustc", [
    "--edition=2024",
    "--crate-name",
    name,
    "-C",
    "opt-level=1",
    path + ".rs",
    "-o",
    path,
  ]);
  return path;
};
for (
  const [name, addresses] of [
    ["rust-hello", "0x10000090c"],
    ["rust-hello-format", "0x10000090c"],
    ["rust-loop-functions", "0x10000090c 0x10000098c 0x1000009b8"],
  ]
) {
  const original = fixture + name + "-darwin-arm64";
  const printed = await run(Deno.env.get("R2") ?? "r2", [
    "-N",
    "-q",
    "-e",
    "scr.color=0",
    "-i",
    Deno.env.get("PLUGIN") ??
      new URL("../../r2dq.r2.js", import.meta.url).pathname,
    "-c",
    `aaa;pdqe.lang=rust;pdqe.export=false;pdql ${addresses};q`,
    original,
  ]);
  const start = printed.indexOf("fn ");
  if (start < 0 || printed.includes("unimplemented!")) throw new Error(printed);
  const source = printed.slice(start);
  const binary = await compile(name.replaceAll("-", "_"), source);
  const expected = await run(original);
  const actual = await run(binary);
  if (actual !== expected) {
    throw new Error(
      `${name}: expected ${JSON.stringify(expected)}, got ${
        JSON.stringify(actual)
      }`,
    );
  }
  console.log(`PASS ${name}: recovered source compiles and matches stdout`);
  if (name === "rust-loop-functions") {
    const cases =
      `\nfn main() {\nfor limit in [-2, 0, 1, 2, 5] { run(limit); }\nfor value in [-10, -1, 0, 1, 100] { assert_eq!(step(value), value + 1); }\n}\n`;
    const reference = Deno.readTextFileSync(fixture + "loop-functions.rs");
    const originalCases = await compile(
      "reference_edges",
      reference.replace("fn main()", "fn sample_main()") + cases,
    );
    const recoveredCases = await compile(
      "recovered_edges",
      source.replace("fn main()", "fn sample_main()") + cases,
    );
    if (await run(originalCases) !== await run(recoveredCases)) {
      throw new Error("Rust loop/helper boundary cases changed behavior");
    }
    console.log(
      "PASS Rust loop entry, iteration count and signed helper boundaries",
    );
  }
}
await checkRendererControlFlow();

// Resolve fresh symbols in each build. Only the driver is shared with the recovered program.
const sample = Deno.readTextFileSync(
  new URL("../fixtures/rust/values.rs", import.meta.url),
);
const names = [...sample.matchAll(/pub fn (\w+)\(/g)].map((m) => m[1]);
const driver = sample.slice(sample.indexOf("fn main()"));
for (const level of [1, 2]) {
  const binary = output + "values_" + level;
  await run(Deno.env.get("RUSTC") ?? "rustc", [
    "--edition=2024",
    "-g",
    "-C",
    "opt-level=" + level,
    new URL("../fixtures/rust/values.rs", import.meta.url).pathname,
    "-o",
    binary,
  ]);
  const printed = await run(Deno.env.get("R2") ?? "r2", [
    "-NN",
    "-q",
    "-e",
    "scr.color=0",
    "-i",
    Deno.env.get("PLUGIN") ??
      new URL("../../r2dq.r2.js", import.meta.url).pathname,
    "-c",
    `aaa;pdqe.lang=rust;pdqe.export=false;?e BEGIN;pdql ${
      names.map((n) => "dbg." + n).join(" ")
    }`,
    binary,
  ]);
  const functions = printed.split("BEGIN\n")[1] ?? "";
  if (
    names.some((n) => !functions.includes("fn " + n + "(")) ||
    !functions.includes("core::num::NonZero::new(") ||
    !functions.includes("xs.get(i)?.checked_mul(k)") ||
    !functions.includes("x.copied().unwrap_or(") ||
    ![
      "checked_add",
      "checked_sub",
      "checked_mul",
      "overflowing_add",
      "overflowing_sub",
      "saturating_add",
      "saturating_sub",
      "is_empty",
      "len",
      "first",
      "is_ok",
      "is_some",
      "unwrap_or",
    ].every((m) => functions.includes("." + m + "("))
  ) {
    throw new Error(
      `Rust opt-level=${level} failed to recover value operations\n${printed}`,
    );
  }
  const recovered = await compile(
    "recovered_values_" + level,
    functions + "\n" + driver,
  );
  if (await run(binary) !== await run(recovered)) {
    throw new Error("Rust value operations changed behavior");
  }
  console.log(
    `PASS Rust opt-level=${level} checked, overflowing and saturating arithmetic, Option, Result and slice boundaries`,
  );
}
