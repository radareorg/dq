// Explicit compiler/runtime check: deno run --allow-read --allow-write --allow-run --allow-env test/scripts/check-vala.ts
import {
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemberAccessExpr,
  ReturnNode,
  VarRefExpr,
} from "../../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../../src/ir/IR.ts";
import { BinaryOperator } from "../../src/ir/IRTypes.ts";
import { recoverValaSemantics } from "../../src/semantics/Vala.ts";
import { valaBindingsFromGir } from "../../src/semantics/ValaBindings.ts";
import { ValaCodeGenerator } from "../../src/codegen/ValaCodeGenerator.ts";
if (Deno.build.os !== "darwin" || Deno.build.arch !== "aarch64") {
  throw new Error("This runtime check uses the committed Darwin arm64 fixture");
}
const fixture = new URL("../bin/vala-semantics/", import.meta.url).pathname;
const bindings = valaBindingsFromGir(
  Deno.readTextFileSync(fixture + "ValaSamples-1.0.gir"),
  Deno.readTextFileSync(fixture + "vala-semantics.vapi"),
);
const range: [number, number] = [0, 4];
const owner = new TypeInfo("ValaSamplesCounter *", 64, true);
const string = new TypeInfo("gchar *", 64, true);
const sources: string[] = [];
const plugin = Deno.env.get("PLUGIN") ??
  new URL("../../r2dq.r2.js", import.meta.url).pathname;
for (
  const name of [
    "sample_equal",
    "sample_not_equal",
    "sample_use_counter",
    "sample_check_counter",
  ]
) {
  const command =
    `aaa;pdqe.lang=vala;pdqe.vala.gir=${fixture}ValaSamples-1.0.gir;pdqe.vala.vapi=${fixture}vala-semantics.vapi;s dbg.${name};pdq;q`;
  const decompile = await new Deno.Command(Deno.env.get("R2") ?? "r2", {
    args: [
      "-N",
      "-q",
      "-e",
      "scr.color=0",
      "-i",
      plugin,
      "-c",
      command,
      fixture + "vala-semantics-darwin-arm64.dylib",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const output = new TextDecoder().decode(decompile.stdout),
    start = output.indexOf("public static ");
  if (!decompile.success || start < 0) {
    throw new Error(`Native ${name} decompilation failed: ${output}`);
  }
  sources.push(
    output.slice(start).replace(
      new RegExp(`\\b${name}(?=\\()`),
      "recovered_" + name,
    ),
  );
}
const boolIdentity = new FunctionNode(
  range,
  "bool_identity",
  {
    name: "bool_identity",
    returnType: new TypeInfo("gboolean", 32),
    parameters: [{ name: "enabled", type: new TypeInfo("gboolean", 32) }],
  } as any,
  new BlockNode(range, [
    new ReturnNode(range, new VarRefExpr(range, "enabled")),
  ]),
);
sources.push(new ValaCodeGenerator().generateFunction(boolIdentity));
for (
  const [name, flag, nullable, negated] of [
    ["literal_true", 1, false, false],
    ["literal_false", 0, false, false],
    ["nullable_text", 1, true, false],
    ["negated_text", 1, true, true],
  ] as const
) {
  const call = new CallExpr(range, "sample_counter_matches", [
    new VarRefExpr(range, "counter", owner),
    nullable
      ? new VarRefExpr(range, "text", string)
      : new ConstExpr(range, "ready"),
    new ConstExpr(range, flag),
  ]);
  const fn = new FunctionNode(
    range,
    name,
    {
      name,
      returnType: new TypeInfo("gboolean", 32),
      parameters: [
        { name: "counter", type: owner },
        ...(nullable ? [{ name: "text", type: string }] : []),
      ],
    } as any,
    new BlockNode(range, [
      new ReturnNode(
        range,
        negated
          ? new BinaryExpr(
            range,
            BinaryOperator.Eq,
            call,
            new ConstExpr(range, 0),
          )
          : call,
      ),
    ]),
  );
  recoverValaSemantics(fn, bindings);
  sources.push(new ValaCodeGenerator(bindings).generateFunction(fn));
}
const standardBindings = valaBindingsFromGir(
  Deno.readTextFileSync("/opt/homebrew/share/gir-1.0/GObject-2.0.gir"),
  Deno.readTextFileSync("/opt/homebrew/share/vala-0.56/vapi/gobject-2.0.vapi"),
);
const objectType = new TypeInfo("GObject *", 64, true);
const standardCall = new CallExpr(range, "g_object_is_floating", [
  new VarRefExpr(range, "object", objectType),
]);
const standardFunction = new FunctionNode(
  range,
  "object_floating",
  {
    name: "object_floating",
    returnType: new TypeInfo("gboolean", 32),
    parameters: [{ name: "object", type: objectType }],
  } as any,
  new BlockNode(range, [new ReturnNode(range, standardCall)]),
);
recoverValaSemantics(standardFunction, standardBindings);
sources.push(
  new ValaCodeGenerator(standardBindings).generateFunction(standardFunction),
);
const notifyCall = new CallExpr(range, "g_object_notify", [
  new VarRefExpr(range, "object", objectType),
  new ConstExpr(range, "property"),
]);
const notifyFunction = new FunctionNode(
  range,
  "notify_bound_property",
  {
    name: "notify_bound_property",
    returnType: new TypeInfo("void", 0),
    parameters: [{ name: "object", type: objectType }],
  } as any,
  new BlockNode(range, [new ExprStmtNode(range, notifyCall)]),
);
recoverValaSemantics(notifyFunction, standardBindings);
if (
  !(notifyCall.callee instanceof MemberAccessExpr) ||
  notifyCall.callee.member !== "notify_property"
) throw new Error("GObject VAPI rename was not recovered");
sources.push(
  new ValaCodeGenerator(standardBindings).generateFunction(notifyFunction),
);
sources.push(`public static void main() {
 var counter = new ValaSamples.Counter();
 counter.current = 5;
 assert(recovered_sample_equal(null,null));
 assert(recovered_sample_equal("same","same"));
 assert(!recovered_sample_equal(null,"text")); assert(!recovered_sample_equal("text",null));
 assert(!recovered_sample_equal("left","right"));
 assert(!recovered_sample_not_equal(null,null)); assert(recovered_sample_not_equal(null,"text"));
 assert(recovered_sample_not_equal("left","right"));
 assert(recovered_sample_use_counter(counter,7)==12); assert(recovered_sample_use_counter(null,7)==-1);
 assert(!recovered_sample_check_counter(null,"ready",true));
 assert(recovered_sample_check_counter(counter,"ready",true));
 assert(!recovered_sample_check_counter(counter,"ready",false));
 assert(!recovered_sample_check_counter(counter,"other",true));
 assert(!recovered_sample_check_counter(counter,null,true));
 assert(bool_identity(true)); assert(!bool_identity(false));
 assert(literal_true(counter)); assert(!literal_false(counter));
 assert(nullable_text(counter,"ready")); assert(!nullable_text(counter,null));
 assert(!nullable_text(counter,"other")); assert(negated_text(counter,null));
 assert(!negated_text(counter,"ready"));
 assert(!object_floating(new GLib.Object()));
}`);
const directory = Deno.makeTempDirSync({ prefix: "reflow-vala-runtime-" });
try {
  const input = directory + "/recovered.vala",
    output = directory + "/recovered";
  Deno.writeTextFileSync(input, sources.join("\n"));
  const compile = await new Deno.Command("valac", {
    args: [
      "--vapidir=" + fixture,
      "--pkg=vala-semantics",
      "-X",
      "-I" + fixture,
      "-X",
      fixture + "vala-semantics-darwin-arm64.dylib",
      input,
      "-o",
      output,
    ],
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!compile.success) throw new Error("Generated Vala did not compile");
  const run = await new Deno.Command(output, {
    env: { DYLD_LIBRARY_PATH: fixture },
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!run.success) throw new Error("Generated Vala failed runtime assertions");
  console.log(
    "PASS actual native wrappers and generated string/nullable/bool VAPI method calls compile and execute",
  );
} finally {
  Deno.removeSync(directory, { recursive: true });
}
