import { TypeInfo } from "../src/ir/IR.ts";
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  ReturnNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import { JvmSourceFile } from "../src/codegen/JvmSourceFile.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import {
  GoCodeGenerator,
  GoSourceFile,
} from "../src/codegen/GoCodeGenerator.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { createRenderer, SourceRenderer } from "../src/codegen/Renderers.ts";
import type { Radare2Client } from "../src/r2/Radare2Client.ts";
import { GlobalConfig } from "../src/utils/Config.ts";

const range: [number, number] = [0x1000, 0x1010];
function sample(name: string, call?: string) {
  return new FunctionNode(
    range,
    name,
    {
      name,
      parameters: [],
      returnType: new TypeInfo("void", 0),
    },
    new BlockNode(
      range,
      call ? [new ExprStmtNode(range, new CallExpr(range, call, []))] : [],
    ),
  );
}

{
  const stream = new SourceRenderer();
  const generate = (fn: FunctionNode, target = stream) =>
    target.render(new CCodeGenerator(false, true), fn).code;
  const divide = (name: string) => {
    const fn = sample(name);
    fn.signature.returnType = new TypeInfo("int32_t", 0);
    fn.signature.parameters.push({
      name: "x",
      type: new TypeInfo("int32_t", 0),
    });
    const value = new BinaryExpr(
      range,
      BinaryOperator.SDiv,
      new VarRefExpr(range, "x"),
      new VarRefExpr(range, "x"), // A variable divisor needs the zero guard.
    );
    value.integer = integerSemantics(32, true);
    fn.body.statements.push(new ReturnNode(range, value));
    return fn;
  };
  const helper = "static inline uint32_t reflow_sdiv32(";
  const second = divide("second");
  if (
    !generate(divide("first")).includes(helper) ||
    generate(second).includes(helper) ||
    !generate(second, new SourceRenderer()).includes(helper)
  ) {
    throw Error("Integer helpers must be scoped to a single C output stream");
  }
  const callee = sample("bytes");
  callee.signature.parameters.push({
    name: "data",
    type: new TypeInfo("uint8_t *", 0),
  });
  generate(callee);
  const caller = sample("caller");
  caller.addrRange = [0x1100, 0x1110];
  const text = new TypeInfo("char *", 0, true);
  caller.signature.parameters.push({ name: "str", type: text });
  const call = new CallExpr(range, "bytes", [
    new VarRefExpr(range, "str", text),
  ]);
  call.targetAddr = callee.addrRange[0];
  caller.body.statements.push(new ExprStmtNode(range, call));
  const code = generate(caller);
  if (
    !code.includes("bytes((uint8_t *)str)") ||
    !generate(caller, new SourceRenderer()).includes("bytes(str)")
  ) throw Error(code);
}

const client = {
  getJavaMethodAt: () => undefined,
  getCSharpMethodAt: () =>
    "Demo.App.Program.Run(System.Collections.Generic.List`1<Models.Item>:items):void",
  isDartSnapshot: () => false,
  getCPlusPlusFunctionAt: () => undefined,
  findCPlusPlusFunction: () => undefined,
} as unknown as Radare2Client;

function check(language: string, fn: FunctionNode, expected: string) {
  const renderer = createRenderer(language, client);
  const bare = new SourceRenderer({ includes: false }).render(renderer, fn);
  const full = new SourceRenderer({ includes: true }).render(
    renderer,
    fn,
    true,
  );
  if (
    full.code !== (expected ? expected + "\n\n" : "") + bare.code ||
    full.addrs?.length !== full.code.trimEnd().split("\n").length ||
    full.addrs.slice(0, full.headerLines ?? 0).some((addr) =>
      addr !== undefined
    )
  ) throw Error(`Unexpected ${language} header or origins\n${full.code}`);
}

check(
  "cs",
  sample("Run", "System.IO.Path.GetTempPath():string"),
  "using Models;\nusing System;\nusing System.Collections.Generic;\nusing System.IO;\n\nnamespace Demo.App;",
);
check(
  "java",
  sample(
    "Ldemo/Widget.method.show([Lui/Card;Ldemo/Item;Ljava/lang/String;)Lui/Card;",
  ),
  "package demo;\n\nimport ui.Card;",
);
check(
  "java",
  sample("Ldemo/Widget.method.show(La/Card;Lb/Card;)V"),
  "package demo;",
);
check("java", sample("unknown"), "");
check(
  "go",
  sample("main.sample", "fmt.Println"),
  'package main\n\nimport "fmt"',
);
{
  const fn = sample("example.org/hello.say", "fmt.Println");
  const stream = new SourceRenderer();
  const ordinary = createRenderer("go", client);
  GlobalConfig.set("recompile", true);
  const generator = createRenderer("go", client);
  GlobalConfig.set("recompile", false);
  if (
    !generator.recompile || ordinary.recompile ||
    !stream.render(generator, fn).code.startsWith(
      'package hello\n\nimport "fmt"\n\nfunc say(',
    ) ||
    !stream.render(generator, sample("main")).code.startsWith(
      "package main\n",
    ) ||
    stream.render(ordinary, fn).code.includes("package ") ||
    new SourceRenderer({ includes: false }).render(generator, fn).code.includes(
      "package ",
    )
  ) {
    throw Error("Unexpected Go recompilation header");
  }
}
{
  const file = new GoSourceFile();
  const generator = new GoCodeGenerator(true, true);
  file.append(generator, sample("main.first"));
  file.append(generator, sample("main.second", "strings.Compare"));
  file.append(generator, sample("main.third", "fmt.Println"));
  file.append(generator, sample("main.last", "strings.Compare"));
  const text = file.render();
  if (
    !text.startsWith(
      'package main\n\nimport "fmt"\nimport "strings"\n\nfunc first(',
    ) ||
    text.match(/package main/g)?.length !== 1 ||
    text.match(/import "/g)?.length !== 2 ||
    !text.includes("func last(")
  ) throw Error("Bad Go file header\n" + text);
}
check("swift", sample("sample"), "import Foundation");
check("vala", sample("sample"), "using GLib;");
check("js", sample("sample"), "");
{
  const main = sample("main");
  main.signature.returnType = new TypeInfo("int", 0);
  main.signature.parameters.push(
    { name: "argc", type: new TypeInfo("int", 0) },
    { name: "argv", type: new TypeInfo("char **", 0, true) },
  );
  const render = (lang: string) =>
    new SourceRenderer().render(createRenderer(lang, client), main).code;
  const swift = render("swift"), cpp = render("cpp");
  GlobalConfig.set("recompile", true);
  const entry = "exit(main(CommandLine.argc, CommandLine.unsafeArgv))";
  const program = render("swift");
  if (
    !program.startsWith("import Foundation") || !program.includes(entry) ||
    !render("cpp").startsWith("#include <cstdint>") ||
    render("objc").includes("#import")
  ) throw Error("Unexpected renderer in recompilation mode");
  main.signature.parameters[0].type.name = "Int64";
  if (render("swift").includes("CommandLine.")) {
    throw Error("Called a nonstandard main with Swift's Int32 argc");
  }
  main.signature.parameters[0].type.name = "int";
  GlobalConfig.set("recompile", false);
  if (
    swift.includes("CommandLine.") || swift.includes("import Foundation") ||
    cpp.includes("#include") || render("swift") !== swift ||
    render("cpp") !== cpp
  ) throw Error("Recompilation settings leaked into ordinary output");
}
{
  const layouts = new Map([
    ["Node", [
      { name: "point", type: "Point", offset: 0, size: 4 },
      { name: "next", type: "Node *", offset: 8, size: 8 },
    ]],
    ["Point", [{ name: "x", type: "int", offset: 0, size: 4 }]],
    ["Unused", [{ name: "x", type: "int", offset: 0, size: 4 }]],
  ]);
  const records = {
    ...client,
    getStructLayouts: () => layouts,
  } as Radare2Client;
  const functionUsingNode = (name: string) => {
    const fn = sample(name);
    fn.signature.parameters.push({
      name: "node",
      type: new TypeInfo("Node *", 0),
    });
    return fn;
  };
  const first = functionUsingNode("first");
  const headers = new SourceRenderer({ includes: true }).render(
    createRenderer("c", records),
    first,
  );
  GlobalConfig.set("recompile", true);
  const bare = new SourceRenderer({ includes: false }).render(
    createRenderer("c", records),
    first,
  );
  const stream = new SourceRenderer();
  const full = stream.render(createRenderer("c", records), first, true);
  const second = stream.render(
    createRenderer("c", records),
    functionUsingNode("second"),
  );
  GlobalConfig.set("recompile", false);
  if (
    headers.code.includes("typedef") || !full.code.startsWith("#include") ||
    bare.code.includes("typedef") || second.code.includes("typedef") ||
    full.code.includes("Unused") ||
    !/typedef struct Point [^]*typedef struct Node [^]*Point point;[^]*padding_4\[4\];[^]*struct Node \* next;[^]*void first\(/
      .test(full.code) ||
    full.addrs?.length !== full.code.trimEnd().split("\n").length ||
    full.addrs.slice(0, full.headerLines).some((addr) => addr !== undefined)
  ) {
    throw Error(
      `Unexpected C declarations or origins\n${full.code}\n${second.code}`,
    );
  }
}
for (
  const [language, first] of [["c++", "#include <cstdint>"], [
    "objc",
    "#import <Foundation/Foundation.h>",
  ]]
) {
  const generator = createRenderer(language, client);
  const { code } = new SourceRenderer({ includes: true }).render(
    generator,
    sample("sample"),
  );
  if (!code.startsWith(first)) throw Error(`Wrong ${language} header\n${code}`);
}
{
  const staticFn = sample("method.public.static.run");
  const resolve = () => "Ldemo/Worker.method.run()V";
  const java = new JavaCodeGenerator(true, resolve, true);
  const source = new SourceRenderer().render(java, staticFn, true);
  if (
    !source.code.startsWith(
      "package demo;\n\nclass Worker {\n    public static void run()",
    ) ||
    source.headerLines !== 3 || source.addrs?.[3] !== range[0] ||
    source.addrs?.length !== source.code.trimEnd().split("\n").length ||
    source.addrs.at(-1) !== undefined
  ) throw Error(source.code);
  const file = new JvmSourceFile();
  file.append(new KotlinCodeGenerator(true, resolve, true), staticFn);
  file.append(
    new KotlinCodeGenerator(true, () => "Ldemo/Worker.method.stop()V", true),
    sample("method.public.final.stop"),
  );
  const { code } = file.render();
  if (
    !code.startsWith("package demo\n\nopen class Worker {\n    fun stop()") ||
    !code.includes(
      "    companion object {\n        @JvmStatic\n        fun run()",
    ) ||
    code.split("class Worker").length !== 2
  ) throw Error(code);
}
console.log(
  "PASS language-specific includes, imports, packages and line origins",
);

for (
  const mode of [
    "signed",
    "unsigned",
    "call",
    "other",
    "volatile",
    "width",
    "nonzero",
  ]
) {
  const fn = sample("divide");
  const word = TypeInfo.integer(32);
  fn.signature.returnType = word;
  fn.signature.parameters.push({
    name: "x",
    type: mode === "volatile" ? new TypeInfo("volatile int32_t", 32) : word,
  }, { name: "y", type: mode === "width" ? TypeInfo.integer(64) : word });
  const ref = (s: string) => new VarRefExpr(range, s);
  const div = new BinaryExpr(
    range,
    mode === "signed" ? BinaryOperator.SDiv : BinaryOperator.Div,
    mode === "call" ? new CallExpr(range, "read", []) : ref("x"),
    ref("y"),
  );
  div.integer = integerSemantics(32, mode === "signed");
  const select = new ConditionalExpr(
    range,
    new UnaryExpr(
      range,
      UnaryOperator.LogicalNot,
      ref(mode === "other" ? "x" : "y"),
    ),
    new ConstExpr(range, mode === "nonzero" ? 1 : 0),
    div,
  );
  fn.body.statements.push(new ReturnNode(range, select));
  const code = new CCodeGenerator(false, true).generateFunction(fn).split(
    " divide(",
  ).at(-1)!;
  if (
    !code.includes("reflow_") ||
    code.includes("?") === ["signed", "unsigned"].includes(mode)
  ) throw Error(mode + code);
}

{
  const fn = sample("read_time");
  const layouts = new Map([
    [
      "stat",
      ["st_dev", "st_ino", "st_mode", "st_size"].map((name, i) => ({
        name,
        offset: i * 8,
        size: 8,
        type: "uint64_t",
      })),
    ],
    [
      "timespec",
      ["tv_sec", "tv_nsec"].map((name, i) => ({
        name,
        offset: i * 8,
        size: 8,
        type: "int64_t",
      })),
    ],
  ]);
  const render = () =>
    new SourceRenderer().render(
      new CCodeGenerator(false, true, () => layouts),
      fn,
    ).code;
  for (const name of layouts.keys()) {
    fn.signature.parameters.push({
      name: "p_" + name,
      type: new TypeInfo("struct " + name + " *", 64, true),
    });
  }
  const code = render();
  if (
    !code.includes("#include <sys/stat.h>") ||
    !code.includes("#include <time.h>") || code.includes("typedef struct")
  ) throw new Error(code);
  layouts.set("stat", [{ name: "count", type: "int", size: 4, offset: 0 }]);
  if (!render().includes("typedef struct stat")) {
    throw new Error("Unrelated user tag was lost");
  }
}

{
  const pointer = TypeInfo.pointer(TypeInfo.integer(8), 64, "char *");
  for (const reverse of [false, true]) {
    const call = new CallExpr(range, "read_string", [], pointer);
    for (const literal of [0, 1]) {
      const zero = new ConstExpr(range, literal);
      const select = new ConditionalExpr(
        range,
        new VarRefExpr(range, "ok"),
        reverse ? zero : call,
        reverse ? call : zero,
      );
      select.typeInfo = pointer;
      const code = new CCodeGenerator().generateExpression(select, 0);
      if (
        code.includes("(char *)0") !== (literal === 0) ||
        code.split("read_string()").length !== 2
      ) throw Error(code);
      select.typeInfo = TypeInfo.integer(64);
      if (
        new CCodeGenerator().generateExpression(select, 0).includes("(char *)0")
      ) throw Error("integer conditional changed");
    }
  }
}
