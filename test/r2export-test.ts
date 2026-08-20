// test/r2export-test.ts
// The r2 exporter must emit a valid C signature to `afs`: Swift entity names
// carry dots and Swift/display type names (Void/String/int128_t) are not C
// types, both of which made r2's type parser warn.

import { R2Exporter } from "../src/export/r2export.ts";
import { BlockNode, FunctionNode } from "../src/ast/HighLevelAST.ts";
import { TypeKind } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const cmds: string[] = [];
const r2: any = {
  cmd(c: string): string {
    cmds.push(c);
    return c.startsWith("afvj") ? "{}" : "";
  },
};

const fn = new FunctionNode(
  [0x100001b34, 0x100001c94],
  "PasswordCheck.ContentView.body.closure00",
  {
    kind: TypeKind.Function,
    name: "PasswordCheck.ContentView.body.closure00",
    returnType: { name: "Void" } as any,
    parameters: [
      { name: "arg1", type: { name: "int64_t" } as any },
      { name: "s", type: { name: "String" } as any },
      { name: "flag", type: { name: "Bool" } as any },
      { name: "buf", type: { name: "int128_t" } as any },
    ],
  } as any,
  new BlockNode([0x100001b34, 0x100001c94], []),
);

new R2Exporter(r2).exportFunction(fn);
const afs = cmds.find((c) => c.startsWith("afs ")) ?? "";
const afn = cmds.find((c) => c.startsWith("afn ")) ?? "";

assert("afs command was emitted", afs.length > 0);
assert(
  "afn renames to a C identifier (dots break r2's func.<name> type keys)",
  afn.includes("PasswordCheck_ContentView_body_closure00") &&
    !afn.includes("PasswordCheck.ContentView"),
);
assert(
  "dotted Swift name is sanitized to a C identifier",
  afs.includes("PasswordCheck_ContentView_body_closure00") &&
    !afs.includes("PasswordCheck.ContentView"),
);
assert("Void return maps to C void", /\bvoid\s+PasswordCheck/.test(afs));
assert("String param maps to char *", afs.includes("char * s"));
assert("Bool param maps to bool", afs.includes("bool flag"));
assert("int64_t passes through", afs.includes("int64_t arg1"));
assert(
  "non-C int128_t becomes void *",
  afs.includes("void * buf"),
);

console.log("r2export: all assertions passed");
