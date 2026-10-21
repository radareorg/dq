import { countAst } from "../src/ast/AstTraversal.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { ValaCodeGenerator } from "../src/codegen/ValaCodeGenerator.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { recoverValaSemantics } from "../src/semantics/Vala.ts";
import {
  safeValaGirPath,
  valaBindingsFromGir as parseGir,
} from "../src/semantics/ValaBindings.ts";
import { Config } from "../src/utils/Config.ts";
const fixtureVapi = Deno.readTextFileSync(
  new URL("./bin/vala-semantics/vala-semantics.vapi", import.meta.url),
);
function valaBindingsFromGir(xml: string, vapi = fixtureVapi) {
  return parseGir(xml, vapi);
}
function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}
const range: [number, number] = [0, 4];
const pointer = new TypeInfo("gchar const *", 64, true);
const v = (name: string, type = pointer) => new VarRefExpr(range, name, type);
function compare(
  op = BinaryOperator.Eq,
  reversed = false,
  call = new CallExpr(range, "sym.imp._g_strcmp0", [v("left"), v("right")]),
) {
  const expression = new BinaryExpr(
    range,
    op,
    reversed ? new ConstExpr(range, 0) : call,
    reversed ? call : new ConstExpr(range, 0),
  );
  return new FunctionNode(
    range,
    "equal",
    {
      name: "equal",
      returnType: new TypeInfo("gboolean", 32),
      parameters: [{ name: "left", type: pointer }, {
        name: "right",
        type: pointer,
      }],
    } as any,
    new BlockNode(range, [new ReturnNode(range, expression)]),
  );
}
for (const op of [BinaryOperator.Eq, BinaryOperator.Ne]) {
  for (const reversed of [false, true]) {
    const fn = compare(op, reversed);
    recoverValaSemantics(fn);
    const source = new ValaCodeGenerator().generateFunction(fn);
    assert(
      `${op} zero comparison reversed=${reversed} becomes nullable string content comparison`,
      source.includes(`left ${op} right`) && source.includes("string? left") &&
        !source.includes("strcmp"),
    );
  }
}
const raw = compare(BinaryOperator.Lt);
recoverValaSemantics(raw);
assert(
  "ordering remains a comparison function, not string equality",
  new ValaCodeGenerator().generateFunction(raw).includes("GLib.strcmp") &&
    countAst(raw, (node) => node instanceof CallExpr) === 1,
);
const sideEffects = new CallExpr(range, "g_strcmp0", [
  new CallExpr(range, "take_left", [], pointer),
  new CallExpr(range, "take_right", [], pointer),
]);
const effectful = compare(BinaryOperator.Eq, false, sideEffects);
recoverValaSemantics(effectful);
const source = new ValaCodeGenerator().generateFunction(effectful);
assert(
  "string operands preserve evaluation order and execute once",
  source.indexOf("take_left()") < source.indexOf("take_right()") &&
    countAst(
        effectful,
        (node) => node instanceof CallExpr && node.func === "take_left",
      ) === 1 &&
    countAst(
        effectful,
        (node) => node instanceof CallExpr && node.func === "take_right",
      ) === 1,
);
const shadowCall = new CallExpr(range, "g_strcmp0", [v("left"), v("right")]);
shadowCall.callee = v("local_compare");
const shadow = compare(BinaryOperator.Eq, false, shadowCall);
recoverValaSemantics(shadow);
assert(
  "indirect callee spelling does not prove GLib semantics",
  countAst(shadow, (node) => node === shadowCall) === 1,
);
const extraCall = new CallExpr(range, "g_strcmp0", [
  v("left"),
  v("right"),
  new ConstExpr(range, 1),
]);
const extra = compare(BinaryOperator.Eq, false, extraCall);
recoverValaSemantics(extra);
assert(
  "unexpected strcmp0 arguments retain their effects",
  countAst(extra, (node) => node === extraCall) === 1,
);
const nonzero = compare();
(nonzero.body.statements[0] as ReturnNode).expr = new BinaryExpr(
  range,
  BinaryOperator.Eq,
  new CallExpr(range, "g_strcmp0", [v("left"), v("right")]),
  new ConstExpr(range, 1),
);
recoverValaSemantics(nonzero);
assert(
  "nonzero result comparisons remain numeric",
  countAst(nonzero, (node) => node instanceof CallExpr) === 1,
);
const nil = compare(
  BinaryOperator.Eq,
  false,
  new CallExpr(range, "g_strcmp0", [v("left"), new ConstExpr(range, 0)]),
);
recoverValaSemantics(nil);
assert(
  "null string operands retain nullable equality",
  new ValaCodeGenerator().generateFunction(nil).includes("left == null"),
);
const sharedPointer = compare();
sharedPointer.body.statements.unshift(
  new ExprStmtNode(
    range,
    new BinaryExpr(
      range,
      BinaryOperator.Add,
      v("left"),
      new ConstExpr(range, 1),
    ),
  ),
);
recoverValaSemantics(sharedPointer);
assert(
  "additional pointer uses retain pointer signature and explicit string cast",
  sharedPointer.signature.parameters[0].type.name !== "string?" &&
    new ValaCodeGenerator().generateFunction(sharedPointer).includes(
      "((string?) left)",
    ),
);

const gir = Deno.readTextFileSync(
  new URL("./bin/vala-semantics/ValaSamples-1.0.gir", import.meta.url),
);
const bindings = valaBindingsFromGir(gir);
const method = bindings.methods.get("sample_counter_add");
assert(
  "real valac GIR binds custom C symbol to source method and owner",
  method?.member === "add" && method.owner === "ValaSamples.Counter" &&
    method.ownerCType === "ValaSamplesCounter",
);
function use(
  symbol = "sample_counter_add",
  owner = "ValaSamplesCounter *",
  arity = 2,
) {
  const receiverType = new TypeInfo(owner, 64, true),
    integer = new TypeInfo("gint", 32);
  const args: ExprNode[] = [v("counter", receiverType), v("amount", integer)]
    .slice(
      0,
      arity,
    );
  if (arity > 2) args.push(new ConstExpr(range, 1));
  const call = new CallExpr(range, symbol, args, integer);
  const fn = new FunctionNode(
    range,
    "use_counter",
    {
      name: "use_counter",
      returnType: integer,
      parameters: [{ name: "counter", type: receiverType }, {
        name: "amount",
        type: integer,
      }],
    } as any,
    new BlockNode(range, [new ReturnNode(range, call)]),
  );
  return { fn, call };
}
const positive = use();
recoverValaSemantics(positive.fn, bindings);
assert(
  "exact GIR instance fact plus matching type recovers receiver syntax",
  positive.call.callee instanceof MemberAccessExpr &&
    positive.call.args.length === 1 &&
    new ValaCodeGenerator(bindings).generateFunction(positive.fn).includes(
      "counter.add(amount)",
    ),
);
const mismatch = use("sample_counter_add", "UnrelatedCounter *");
recoverValaSemantics(mismatch.fn, bindings);
assert(
  "method name and unrelated pointer cannot invent receiver binding",
  mismatch.call.callee === undefined && mismatch.call.args.length === 2,
);
const staticCall = use("sample_static_peek");
recoverValaSemantics(staticCall.fn, bindings);
assert(
  "static function with first owner pointer keeps explicit argument",
  staticCall.call.callee === undefined && staticCall.call.args.length === 2,
);
const wrongArity = use("sample_counter_add", "ValaSamplesCounter *", 3);
recoverValaSemantics(wrongArity.fn, bindings);
assert(
  "method arity mismatch does not discard ABI arguments",
  wrongArity.call.callee === undefined && wrongArity.call.args.length === 3,
);
const unbound = use();
recoverValaSemantics(unbound.fn);
assert(
  "absent source bindings preserve native function call",
  unbound.call.callee === undefined && unbound.call.args.length === 2,
);
assert(
  "missing or malformed GIR stays empty",
  valaBindingsFromGir("<repository/>").methods.size === 0 &&
    valaBindingsFromGir(gir.replace("</repository>", "")).methods.size === 0,
);
assert(
  "DTD/entity definitions are not expanded",
  valaBindingsFromGir(
    '<!DOCTYPE repository [<!ENTITY name SYSTEM "file:///tmp/private">]>' + gir,
  ).methods.size === 0,
);
assert(
  "unsafe metadata paths cannot become r2 commands",
  safeValaGirPath("/tmp/ValaSamples-1.0.gir") &&
    !safeValaGirPath("/tmp/file.gir;quit") &&
    !safeValaGirPath("/tmp/$(command).gir") &&
    !safeValaGirPath("/tmp/has space.gir"),
);
const config = new Config();
assert(
  "Vala backend and explicit GIR metadata input are discoverable",
  config.getOptions("lang")?.includes("vala") === true &&
    config.has("vala.gir"),
);
assert(
  "real GIR static function is not imported as instance method",
  gir.includes('c:identifier="sample_static_peek"') &&
    !bindings.methods.has("sample_static_peek"),
);
const duplicate = gir.replace(
  "</class>",
  gir.match(/<method name="add"[\s\S]*?<\/method>/)![0] + "</class>",
);
assert(
  "duplicate C-symbol bindings remain ambiguous",
  !valaBindingsFromGir(duplicate).methods.has("sample_counter_add"),
);
const badTransfer = gir.replace(
  '<parameter name="value" transfer-ownership="none">',
  '<parameter name="value" transfer-ownership="full">',
);
assert(
  "uncertain input ownership does not become implicit method syntax",
  !valaBindingsFromGir(badTransfer).methods.has("sample_counter_add"),
);
const nonleading = gir.replace(
  /(<instance-parameter[\s\S]*?<\/instance-parameter>)(\s*)(<parameter name="value"[\s\S]*?<\/parameter>)/,
  "$3$2$1",
);
assert(
  "nonleading receivers retain explicit C argument evaluation order",
  !valaBindingsFromGir(nonleading).methods.has("sample_counter_add"),
);
const overflow = use();
overflow.call.args[1] = new ConstExpr(range, 2 ** 40);
recoverValaSemantics(overflow.fn, bindings);
assert(
  "method argument constants must fit the declared native integer range",
  overflow.call.callee === undefined,
);
const wrongValueType = use();
wrongValueType.fn.signature.parameters[1].type = new TypeInfo(
  "double",
  64,
) as any;
recoverValaSemantics(wrongValueType.fn, bindings);
assert(
  "method binding does not reinterpret floating inputs as integer values",
  wrongValueType.call.callee === undefined,
);
const bare = new FunctionNode(
  range,
  "compare_strings",
  {
    name: "compare_strings",
    returnType: new TypeInfo("gint", 32),
    parameters: [{ name: "left", type: pointer }, {
      name: "right",
      type: pointer,
    }],
  } as any,
  new BlockNode(range, [
    new ReturnNode(
      range,
      new CallExpr(range, "g_strcmp0", [v("left"), v("right")]),
    ),
  ]),
);
recoverValaSemantics(bare);
assert(
  "bare comparison result remains numeric with both string arguments",
  new ValaCodeGenerator().generateFunction(bare).includes(
    "return GLib.strcmp",
  ) && countAst(bare, (node) => node instanceof CallExpr) === 1,
);
const { parseSpecConfig } = await import("./harness/spec.ts");
const settings = parseSpecConfig({
  "vala.gir": "ValaSamples-1.0.gir",
  "lift.callables": false,
  "inline.gotos": 0,
});
assert(
  "integration config retains typed values and relative GIR path",
  settings["vala.gir"] === "ValaSamples-1.0.gir" &&
    settings["lift.callables"] === false && settings["inline.gotos"] === 0,
);
for (
  const invalid of [
    { "unknown.setting": true },
    { "lift.callables": "false" },
    { "vala.gir": "file.gir;quit" },
    { debug: "error\nquit" },
  ]
) {
  let rejected = false;
  try {
    parseSpecConfig(invalid as any);
  } catch {
    rejected = true;
  }
  assert(
    `invalid integration config is rejected: ${JSON.stringify(invalid)}`,
    rejected,
  );
}

const contradictory = gir.replaceAll(
  '<type name="gint" c:type="gint"/>',
  '<type name="gint" c:type="double"/>',
);
assert(
  "contradictory GIR scalar declaration is rejected",
  !valaBindingsFromGir(contradictory).methods.has("sample_counter_add"),
);
for (const bits of [32, 64]) {
  const longBindings = valaBindingsFromGir(
    gir.replace(/name="gint" c:type="gint"/g, 'name="glong" c:type="glong"'),
    fixtureVapi.replaceAll("int", "long"),
  );
  const longUse = use();
  longUse.call.args[1] = new ConstExpr(range, 4294967296);
  recoverValaSemantics(longUse.fn, longBindings, bits);
  assert(
    `native long bounds follow ${bits}-bit target`,
    !!longUse.call.callee === (bits === 64),
  );
}
function matches(text: ExprNode, enabled: ExprNode) {
  const result = use("sample_counter_matches");
  result.call.args = [result.call.args[0], text, enabled];
  result.fn.signature.returnType = new TypeInfo("gboolean", 32) as any;
  result.fn.signature.parameters.push({ name: "text", type: pointer } as any);
  return result;
}
for (const flag of [0, 1]) {
  const literal = matches(
    new ConstExpr(range, "ready"),
    new ConstExpr(range, flag),
  );
  recoverValaSemantics(literal.fn, bindings);
  const code = new ValaCodeGenerator(bindings).generateFunction(literal.fn);
  assert(
    `GIR string literal and boolean ${flag} become source arguments`,
    code.includes(`counter.matches("ready", ${flag ? "true" : "false"})`),
  );
}
const nullable = matches(v("text"), new ConstExpr(range, 1));
recoverValaSemantics(nullable.fn, bindings);
assert(
  "nullable string method argument recovers source parameter",
  new ValaCodeGenerator(bindings).generateFunction(nullable.fn).includes(
    "string? text",
  ) && !!nullable.call.callee,
);
const noncanonical = matches(
  new ConstExpr(range, "ready"),
  new ConstExpr(range, 2),
);
recoverValaSemantics(noncanonical.fn, bindings);
assert(
  "noncanonical numeric boolean remains explicit native call",
  !noncanonical.call.callee,
);
for (const op of [BinaryOperator.Eq, BinaryOperator.Ne]) {
  const boolResult = matches(
    new ConstExpr(range, "ready"),
    new ConstExpr(range, 1),
  );
  (boolResult.fn.body.statements[0] as ReturnNode).expr = new BinaryExpr(
    range,
    op,
    boolResult.call,
    new ConstExpr(range, 0),
  );
  recoverValaSemantics(boolResult.fn, bindings);
  const code = new ValaCodeGenerator(bindings).generateFunction(boolResult.fn);
  assert(
    `typed boolean method result ${op} zero has boolean syntax`,
    code.includes(
      op === BinaryOperator.Eq
        ? 'return !(counter.matches("ready", true));'
        : 'return counter.matches("ready", true);',
    ),
  );
}
const indirect = use();
indirect.call.args[0] = new MemExpr(
  range,
  v("address", new TypeInfo("ValaSamplesCounter **", 64, true)),
  new TypeInfo("ValaSamplesCounter *", 64, true),
);
recoverValaSemantics(indirect.fn, bindings);
assert(
  "dereferenced method receiver preserves postfix precedence",
  new ValaCodeGenerator(bindings).generateFunction(indirect.fn).includes(
    "(*(address)).add(amount)",
  ),
);
const boolLocal = compare();
boolLocal.body.statements = [
  new VariableDeclNode(range, "answer", new TypeInfo("bool", 1) as any),
  new AssignmentNode(
    range,
    v("answer", new TypeInfo("bool", 1)),
    new ConstExpr(range, 1),
  ),
  new ReturnNode(range, v("answer", new TypeInfo("bool", 1))),
];
assert(
  "boolean local assignments use source bool values",
  new ValaCodeGenerator().generateFunction(boolLocal).includes(
    "answer = true;",
  ),
);

const alias = use();
alias.fn.body.statements.unshift(
  new VariableDeclNode(
    range,
    "borrowed",
    new TypeInfo("ValaSamplesCounter *", 64, true) as any,
    v("counter", new TypeInfo("ValaSamplesCounter *", 64, true)),
  ),
);
alias.fn.body.statements.push(
  new ExprStmtNode(
    range,
    new CallExpr(range, "g_object_unref", [
      v("borrowed", new TypeInfo("ValaSamplesCounter *", 64, true)),
    ]),
  ),
);
recoverValaSemantics(alias.fn, bindings);
const aliasCode = new ValaCodeGenerator(bindings).generateFunction(alias.fn);
assert(
  "borrowed object pointer locals do not introduce implicit ownership",
  aliasCode.includes("unowned ValaSamples.Counter? borrowed = counter;") &&
    aliasCode.includes("g_object_unref(borrowed)"),
);
const pointerReturn = use();
pointerReturn.fn.signature.returnType = new TypeInfo(
  "ValaSamplesCounter *",
  64,
  true,
) as any;
assert(
  "object returns without transfer metadata retain raw pointer type",
  new ValaCodeGenerator(bindings).generateFunction(pointerReturn.fn).startsWith(
    "public static ValaSamplesCounter*",
  ),
);

const nullableObjectResult = gir.replaceAll(
  '<type name="gint" c:type="gint"/>',
  '<type name="Counter" c:type="ValaSamplesCounter*"/>',
);
assert(
  "nullable object results require ownership recovery",
  !valaBindingsFromGir(
    nullableObjectResult.replace(
      '<return-value transfer-ownership="none">',
      '<return-value transfer-ownership="none" nullable="1">',
    ),
  ).methods.has("sample_counter_add"),
);
const standardGir = gir.replace('name="ValaSamples"', 'name="GObject"');
assert(
  "source namespace comes from VAPI rather than GIR spelling",
  valaBindingsFromGir(standardGir, fixtureVapi).methods.get(
    "sample_counter_add",
  )?.owner ===
    "ValaSamples.Counter",
);

const boolParameter = compare();
boolParameter.signature.parameters = [{
  name: "enabled",
  type: new TypeInfo("gboolean", 32),
}] as any;
boolParameter.body.statements = [
  new IfNode(
    range,
    new VarRefExpr(range, "enabled"),
    new BlockNode(range, [
      new ReturnNode(range, new VarRefExpr(range, "enabled")),
    ]),
  ),
  new ReturnNode(range, new ConstExpr(range, 0)),
];
const boolParameterCode = new ValaCodeGenerator().generateFunction(
  boolParameter,
);
assert(
  "declared bool parameters classify untyped reads in conditions and returns",
  boolParameterCode.includes("if (enabled)") &&
    boolParameterCode.includes("return enabled;") &&
    !boolParameterCode.includes("enabled != 0"),
);

const standardObjectGir =
  `<repository xmlns="http://www.gtk.org/introspection/core/1.0" xmlns:c="http://www.gtk.org/introspection/c/1.0"><namespace name="GObject"><class name="Object" c:type="GObject"><method name="is_floating" c:identifier="g_object_is_floating"><return-value transfer-ownership="none"><type name="gboolean" c:type="gboolean"/></return-value><parameters><instance-parameter name="object" transfer-ownership="none"><type name="Object" c:type="gpointer"/></instance-parameter></parameters></method></class></namespace></repository>`;
const objectVapi =
  `[CCode(cprefix="G",lower_case_cprefix="g_")] namespace GLib { public class Object { public bool is_floating(); } }`;
const standardObjectBindings = valaBindingsFromGir(
  standardObjectGir,
  objectVapi,
);
assert(
  "GObject gpointer instance requires explicit logical owner proof",
  standardObjectBindings.methods.get("g_object_is_floating")?.owner ===
      "GLib.Object" &&
    !valaBindingsFromGir(
      standardObjectGir.replace(
        'name="Object" c:type="gpointer"',
        'name="Unrelated" c:type="gpointer"',
      ),
    ).methods.has("g_object_is_floating"),
);

assert(
  "known GIR to VAPI renamed methods stay explicit",
  !valaBindingsFromGir(
    standardObjectGir.replace(
      'name="is_floating" c:identifier="g_object_is_floating"',
      'name="notify" c:identifier="g_object_notify"',
    ),
  ).methods.has("g_object_notify"),
);
assert(
  "nonintrospectable GIR methods stay explicit",
  !valaBindingsFromGir(
    standardObjectGir.replace(
      '<method name="is_floating"',
      '<method introspectable="0" name="is_floating"',
    ),
  ).methods.has("g_object_is_floating"),
);

for (
  const attribute of ['shadowed-by="new_method"', 'moved-to="Other.method"']
) {
  assert(
    `GIR ${attribute} requires source binding override`,
    !valaBindingsFromGir(
      standardObjectGir.replace(
        '<method name="is_floating"',
        `<method ${attribute} name="is_floating"`,
      ),
    ).methods.has("g_object_is_floating"),
  );
}
const int64Bindings = valaBindingsFromGir(
  gir.replaceAll('name="gint" c:type="gint"', 'name="gint64" c:type="gint64"'),
  fixtureVapi.replaceAll("int", "int64"),
);
for (
  const [integer, accepted] of [[(1n << 63n) - 1n, true], [1n << 63n, false], [
    -(1n << 63n),
    true,
  ], [-(1n << 63n) - 1n, false]] as const
) {
  const big = use();
  big.call.args[1] = new ConstExpr(
    range,
    integer as any,
    new TypeInfo("gint64", 64),
  );
  recoverValaSemantics(big.fn, int64Bindings);
  assert(
    `bigint argument ${integer} obeys declared int64 bounds`,
    !!big.call.callee === accepted,
  );
}
for (
  const keyword of [
    "foreach",
    "switch",
    "while",
    "try",
    "throw",
    "using",
    "yield",
  ]
) {
  const keywordFn = compare();
  keywordFn.name = keyword;
  keywordFn.signature.parameters = [{
    name: keyword,
    type: new TypeInfo("gboolean", 32),
  }] as any;
  keywordFn.body.statements = [
    new ReturnNode(range, new VarRefExpr(range, keyword)),
  ];
  const keywordCode = new ValaCodeGenerator().generateFunction(keywordFn);
  assert(
    `Vala reserved word ${keyword} is escaped in declarations and reads`,
    keywordCode.includes(`bool @${keyword}(bool @${keyword})`) &&
      keywordCode.includes(`return @${keyword};`),
  );
}

assert(
  "GIR alone cannot prove Vala source names",
  parseGir(gir).methods.size === 0 && parseGir(gir).objectTypes.size === 0,
);
assert(
  "missing or malformed VAPI keeps calls raw",
  parseGir(gir, "namespace Broken {").methods.size === 0,
);
assert(
  "static VAPI method never consumes a receiver",
  parseGir(
        gir,
        fixtureVapi.replace(
          "public int add (int value)",
          "public static int add (int value)",
        ),
      ).methods.size === 0 ||
    !parseGir(
      gir,
      fixtureVapi.replace(
        "public int add (int value)",
        "public static int add (int value)",
      ),
    ).methods.has("sample_counter_add"),
);
const renamedVapi = fixtureVapi.replace(
  "public int add (int value)",
  "public int increment (int value)",
);
assert(
  "explicit VAPI cname proves source method rename",
  parseGir(gir, renamedVapi).methods.get("sample_counter_add")?.member ===
    "increment",
);
assert(
  "VAPI source signature mismatch rejects native binding",
  !parseGir(
    gir,
    fixtureVapi.replace(
      "public int add (int value)",
      "public int add (double value)",
    ),
  ).methods.has("sample_counter_add"),
);
assert(
  "VAPI property declaration does not become a callable",
  !parseGir(
    gir,
    fixtureVapi.replace(
      "public int add (int value);",
      "public int add { get; set; }",
    ),
  ).methods.has("sample_counter_add"),
);
assert(
  "unknown VAPI ABI parameter attributes remain explicit",
  !parseGir(
    gir,
    fixtureVapi.replace(
      "int add (int value)",
      'int add ([CCode (type="double")] int value)',
    ),
  ).methods.has("sample_counter_add"),
);
assert(
  "VAPI ownership-changing annotation is not ignored",
  !parseGir(
    gir,
    fixtureVapi.replace(
      '[CCode (cname = "sample_counter_add")]',
      '[DestroysInstance] [CCode (cname = "sample_counter_add")]',
    ),
  ).methods.has("sample_counter_add"),
);

const notifyGir = standardObjectGir.replace(
  'name="is_floating" c:identifier="g_object_is_floating"',
  'name="notify" c:identifier="g_object_notify"',
).replace(
  '<type name="gboolean" c:type="gboolean"/>',
  '<type name="none" c:type="void"/>',
).replace(
  "</instance-parameter>",
  '</instance-parameter><parameter name="property_name" transfer-ownership="none"><type name="utf8" c:type="const gchar*"/></parameter>',
);
const notifyVapi =
  '[CCode(cprefix="G",lower_case_cprefix="g_")] namespace GLib { public class Object { [CCode(cname="g_object_notify")] public void notify_property(string property_name); } }';
assert(
  "GObject notify requires exact VAPI source rename",
  parseGir(notifyGir, notifyVapi).methods.get("g_object_notify")?.member ===
    "notify_property",
);
const applicationGir = standardObjectGir.replaceAll(
  'name="Object"',
  'name="Application"',
).replaceAll('c:type="GObject"', 'c:type="GApplication"').replace(
  'name="is_floating" c:identifier="g_object_is_floating"',
  'name="set_default" c:identifier="g_application_set_default"',
).replace(
  '<type name="gboolean" c:type="gboolean"/>',
  '<type name="none" c:type="void"/>',
);
const applicationVapi =
  '[CCode(cprefix="G",lower_case_cprefix="g_")] namespace GLib { public class Application { public static void set_default(GLib.Application application); } }';
assert(
  "Gio Application set_default is a static VAPI call",
  !parseGir(applicationGir, applicationVapi).methods.has(
    "g_application_set_default",
  ),
);

assert(
  "unterminated VAPI comments cannot supply declarations",
  parseGir(gir, fixtureVapi + "/*").methods.size === 0,
);
assert(
  "malformed conditional VAPI metadata stays unknown",
  parseGir(gir, "#endif\n" + fixtureVapi + "\n#if TEST").methods.size === 0,
);

const symbolFunction = new FunctionNode(
  range,
  "sym._sample(int)",
  {
    name: "sample",
    returnType: new TypeInfo("gboolean", 32),
    parameters: [{ name: "foreach", type: new TypeInfo("gboolean", 32) }],
  } as any,
  new BlockNode(range, [
    new ReturnNode(range, new VarRefExpr(range, "foreach")),
  ]),
);
for (const humanize of [true, false]) {
  const source = new ValaCodeGenerator(undefined, humanize).generateFunction(
    symbolFunction,
  );
  assert(
    `Vala humanize=${humanize} controls symbol spelling`,
    source.includes(
      `public static bool ${
        humanize ? "sample" : "_sample_int_"
      }(bool @foreach)`,
    ),
  );
  assert(
    `Vala keywords remain escaped with humanize=${humanize}`,
    source.includes("return @foreach;"),
  );
}
assert(
  "Vala standalone renderer retains humanized default",
  new ValaCodeGenerator().generateFunction(symbolFunction) ===
    new ValaCodeGenerator(undefined, true).generateFunction(symbolFunction),
);
