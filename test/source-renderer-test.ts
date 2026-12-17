import {
  BlockNode,
  CallExpr,
  ExprStmtNode,
  FunctionNode,
} from "../src/ast/HighLevelAST.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";
import { createRenderer, SourceRenderer } from "../src/codegen/Renderers.ts";
import type { Radare2Client } from "../src/r2/Radare2Client.ts";

const range: [number, number] = [0x1000, 0x1010];
function sample(name: string, call?: string) {
  return new FunctionNode(
    range,
    name,
    {
      name,
      kind: TypeKind.Function,
      parameters: [],
      returnType: { name: "void" },
    },
    new BlockNode(
      range,
      call ? [new ExprStmtNode(range, new CallExpr(range, call, []))] : [],
    ),
  );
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
check("swift", sample("sample"), "import Foundation");
check("vala", sample("sample"), "using GLib;");
check("js", sample("sample"), "");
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
console.log(
  "PASS language-specific includes, imports, packages and line origins",
);
