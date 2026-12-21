// Exercise the same typed AST through three real language runtimes.
import {
  BinaryExpr,
  BlockNode,
  ConditionalExpr,
  ConstExpr,
  FunctionNode,
  ReturnNode,
  VarRefExpr,
} from "../../src/ast/HighLevelAST.ts";
import { BinaryOperator as Op } from "../../src/ir/IRTypes.ts";
import { TypeInfo } from "../../src/ir/IR.ts";
import { CSharpCodeGenerator } from "../../src/codegen/CSharpCodeGenerator.ts";
import { DartCodeGenerator } from "../../src/codegen/DartCodeGenerator.ts";
import { JavaScriptCodeGenerator } from "../../src/codegen/JavaScriptCodeGenerator.ts";

const r: [number, number] = [0, 4],
  int = new TypeInfo("int", 32),
  bool = new TypeInfo("bool", 8);
const value = new VarRefExpr(r, "x", int);
const positive = new BinaryExpr(r, Op.Gt, value, new ConstExpr(r, 0), bool);
const small = new BinaryExpr(r, Op.Lt, value, new ConstExpr(r, 41), bool);
const test = new BinaryExpr(r, Op.LogAnd, positive, small, bool);
const result = new ConditionalExpr(
  r,
  test,
  new ConstExpr(r, 1),
  new ConstExpr(r, 0),
);
const fn = new FunctionNode(r, "inside", {
  name: "inside",
  parameters: [{ name: "x", type: int }],
  returnType: bool,
}, new BlockNode(r, [new ReturnNode(r, result)]));
const target = Deno.args[0];
const renderer = target === "csharp"
  ? new CSharpCodeGenerator()
  : target === "dart"
  ? new DartCodeGenerator()
  : target === "javascript"
  ? new JavaScriptCodeGenerator()
  : undefined;
if (!renderer) throw Error("Expected csharp, dart or javascript");
const source = renderer.generateFunction(fn);
const js = target === "javascript";
const checks = [-2147483648, -1, 0, 1, 40, 41, 2147483647].map((x) =>
  `inside(${x}) ${js ? "!==" : "!="} ${x > 0 && x < 41}`
).join(" || ");
const dir = await Deno.makeTempDir();
async function run(command: string, ...args: string[]) {
  const proc = new Deno.Command(command, {
    args,
    cwd: dir,
    stdout: "inherit",
    stderr: "inherit",
    env: { DART_SUPPRESS_ANALYTICS: "true" },
  }).spawn();
  if (!(await proc.status).success) {
    throw Error(`${command} failed for ${target}\n${source}`);
  }
}
try {
  if (target === "csharp") {
    await Deno.writeTextFile(
      dir + "/Probe.cs",
      `class Probe {
${source}
void Check(){if(${checks}) throw new System.Exception();}
static void Main(){new Probe().Check();}
}`,
    );
    await run("mcs", "-warnaserror", "Probe.cs");
    await run("mono", "Probe.exe");
  } else {
    const file = js ? "probe.js" : "probe.dart";
    const check = `if (${checks}) throw "wrong range result";`;
    await Deno.writeTextFile(
      dir + "/" + file,
      source + "\n" + (js ? check : `void main(){${check}}`),
    );
    await run(js ? "node" : "dart", file);
  }
  console.log(`${target} passed 7 runtime cases`);
} finally {
  await Deno.remove(dir, { recursive: true });
}
