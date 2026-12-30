import { jvmRanges, recoverJvmLoops } from "../src/semantics/JvmLoops.ts";
import { prepareKotlinFunction } from "../src/semantics/Kotlin.ts";
// Focused tests for the Kotlin renderer (`pdqe.lang=kotlin`) and the idiom
// recovery it runs: parameter names from kotlinc intrinsics, extension
// receivers, string templates, elvis/safe calls, property accessors, and
// guard chains rendered as `when`.

import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  type AstNode,
  BinaryExpr,
  BlockNode,
  BreakNode,
  CallExpr,
  ConditionalExpr,
  ConstExpr,
  ContinueNode,
  type ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  SwitchCase,
  SwitchNode,
  TryNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean, text?: string): void {
  if (!ok) throw new Error(`FAIL ${name}${text ? `\n${text}` : ""}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];
const typed = <T extends ExprNode>(
  node: T,
  javaType: string,
  bits = 32,
  reference = false,
) => {
  node.typeInfo = new TypeInfo(javaType, bits, reference, false);
  node.javaType = javaType;
  return node;
};
const str = (text: string) =>
  typed(new ConstExpr(range, text), "java.lang.String", 32, true);
const call = (
  func: string,
  args: ExprNode[],
  kind: string,
  javaType?: string,
) => {
  const node = new CallExpr(range, func, args);
  node.callKind = kind;
  if (javaType) typed(node, javaType, 32, /[A-Z.]/.test(javaType));
  return node;
};
const fn = (
  rawName: string,
  params: string[],
  body: AstNode[],
  ret = "int32_t",
): FunctionNode =>
  new FunctionNode(
    range,
    rawName,
    {
      name: rawName,
      returnType: new TypeInfo(ret, 0),
      parameters: params.map((name) => ({
        name,
        type: new TypeInfo("int32_t", 0),
      })),
    },
    new BlockNode(range, body),
  );

assert(
  "kotlin is an advertised output language",
  new Config().getOptions("lang")?.includes("kotlin") === true,
);
{
  const ast = fn("LExample;->value()I", [], [
    new ReturnNode(range, new ConstExpr(range, 42)),
  ]);
  const slots = prepareKotlinFunction(
    fn("LExample;.method.wide(JI)V", ["self", "low", "high", "count"], []),
  );
  assert(
    "Kotlin preparation resolves receiver and wide parameter slots before rendering",
    slots.receiverRegister === "self" &&
      slots.parameterRegisters.join() === "low,count",
  );
  const renderer = new KotlinCodeGenerator();
  renderer.prepareFunction(ast);
  const prepared = JSON.stringify(ast);
  const first = renderer.generateFunction(ast);
  const second = renderer.generateFunction(ast);
  assert(
    "prepared Kotlin AST is stable across rendering",
    JSON.stringify(ast) === prepared && first === second,
    first,
  );
}

// greet(name) = "Hello, ${name ?: "world"}!"
{
  const sb =
    "Ljava/lang/StringBuilder.method.append(Ljava/lang/String;)Ljava/lang/StringBuilder;";
  const sbChar =
    "Ljava/lang/StringBuilder.method.append(C)Ljava/lang/StringBuilder;";
  const allocation = new CallExpr(range, "__new_instance", []);
  allocation.allocationType = "Ljava/lang/StringBuilder;";
  const body = [
    new IfNode(
      range,
      new BinaryExpr(
        range,
        BinaryOperator.Ne,
        new VarRefExpr(range, "v3"),
        new ConstExpr(range, 0),
      ),
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new VarRefExpr(range, "v0"),
          new VarRefExpr(range, "v3"),
        ),
      ]),
      new BlockNode(range, [
        new AssignmentNode(range, new VarRefExpr(range, "v0"), str("world")),
      ]),
    ),
    new AssignmentNode(range, new VarRefExpr(range, "v1"), allocation),
    new ExprStmtNode(
      range,
      call("Ljava/lang/StringBuilder.method.<init>()V", [
        new VarRefExpr(range, "v1"),
      ], "invoke-direct"),
    ),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "v1"),
      call(
        sb,
        [new VarRefExpr(range, "v1"), str("Hello, ")],
        "invoke-virtual",
        "java.lang.StringBuilder",
      ),
    ),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "v1"),
      call(
        sb,
        [new VarRefExpr(range, "v1"), new VarRefExpr(range, "v0")],
        "invoke-virtual",
        "java.lang.StringBuilder",
      ),
    ),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "v1"),
      call(
        sbChar,
        [new VarRefExpr(range, "v1"), new ConstExpr(range, 33)],
        "invoke-virtual",
        "java.lang.StringBuilder",
      ),
    ),
    new AssignmentNode(
      range,
      new VarRefExpr(range, "v1"),
      call(
        "Ljava/lang/StringBuilder.method.toString()Ljava/lang/String;",
        [new VarRefExpr(range, "v1")],
        "invoke-virtual",
        "java.lang.String",
      ),
    ),
    new ReturnNode(range, new VarRefExpr(range, "v1")),
  ];
  const text = new KotlinCodeGenerator(
    true,
    () =>
      "Lcom/example/sample/SampleKt.method.greet(Ljava/lang/String;)Ljava/lang/String;",
  ).generateFunction(
    fn(
      "method.public.static.final.Lcom_example_sample_SampleKt.Lcom_example_sample_SampleKt.method.greet_Ljava_lang_String__Ljava_lang_String_",
      ["v3"],
      body,
    ),
  );
  assert(
    "StringBuilder chains, elvis and char appends fold into one template",
    text === 'fun greet(v3: String?): String = "Hello, ${v3 ?: "world"}!"\n',
    text,
  );
}

// sum(xs) with the parameter name recovered from checkNotNullParameter.
{
  const body = [
    new ExprStmtNode(
      range,
      call(
        "Lkotlin/jvm/internal/Intrinsics.method.checkNotNullParameter(Ljava/lang/Object;Ljava/lang/String;)V",
        [new VarRefExpr(range, "v4"), str("xs")],
        "invoke-static",
      ),
    ),
    new ReturnNode(
      range,
      typed(new CallExpr(range, "__array_length", []), "int"),
    ),
  ];
  const text = new KotlinCodeGenerator(
    true,
    () => "Lcom/example/sample/SampleKt.method.sum([I)I",
  ).generateFunction(
    fn(
      "method.public.static.final.Lcom_example_sample_SampleKt.Lcom_example_sample_SampleKt.method.sum__I_I",
      ["v4"],
      body,
    ),
  );
  assert(
    "checkNotNullParameter names the parameter and disappears",
    text.startsWith("fun sum(xs: IntArray): Int") &&
      !text.includes("checkNotNull"),
    text,
  );
}

// fun String.shout(): the "<this>" check marks the extension receiver.
{
  const body = [
    new ExprStmtNode(
      range,
      call(
        "Lkotlin/jvm/internal/Intrinsics.method.checkNotNullParameter(Ljava/lang/Object;Ljava/lang/String;)V",
        [new VarRefExpr(range, "v3"), str("<this>")],
        "invoke-static",
      ),
    ),
    new ReturnNode(
      range,
      call(
        "Ljava/lang/String.method.length()I",
        [new VarRefExpr(range, "v3")],
        "invoke-virtual",
        "int",
      ),
    ),
  ];
  const text = new KotlinCodeGenerator(
    true,
    () => "Lcom/example/sample/SampleKt.method.shout(Ljava/lang/String;)I",
  ).generateFunction(
    fn(
      "method.public.static.final.Lcom_example_sample_SampleKt.Lcom_example_sample_SampleKt.method.shout_Ljava_lang_String__I",
      ["v3"],
      body,
    ),
  );
  assert(
    "the <this> parameter renders as an extension receiver on this",
    text === "fun String.shout(): Int = length\n" ||
      text === "fun String.shout(): Int = this.length\n",
    text,
  );
}

// Property access and instance receivers: p.getX() reads as p.x.
{
  const body = [
    new ReturnNode(
      range,
      call(
        "Lcom/example/sample/Point.method.getX()I",
        [new VarRefExpr(range, "v2")],
        "invoke-virtual",
        "int",
      ),
    ),
  ];
  const text = new KotlinCodeGenerator(
    true,
    () => "Lcom/example/sample/Widget.method.xOf(Lcom/example/sample/Point;)I",
  ).generateFunction(
    fn(
      "method.public.final.Lcom_example_sample_Widget.Lcom_example_sample_Widget.method.xOf_Lcom_example_sample_Point__I",
      ["v1", "v2"],
      body,
    ),
  );
  assert(
    "getters render as property reads and the receiver register as this",
    text === "fun xOf(v2: Point?): Int = v2.x\n",
    text,
  );
}

// Guard chain: if (n < 0) return "negative"; if (n == 0) return "zero"; return "big".
{
  const guard = (op: BinaryOperator, value: number, result: string) =>
    new IfNode(
      range,
      new BinaryExpr(
        range,
        op,
        new VarRefExpr(range, "v3"),
        new ConstExpr(range, value),
      ),
      new BlockNode(range, [new ReturnNode(range, str(result))]),
    );
  const body = [
    guard(BinaryOperator.Lt, 0, "negative"),
    guard(BinaryOperator.Eq, 0, "zero"),
    new ReturnNode(range, str("big")),
  ];
  const text = new KotlinCodeGenerator(
    true,
    () => "Lcom/example/sample/SampleKt.method.describe(I)Ljava/lang/String;",
  ).generateFunction(
    fn(
      "method.public.static.final.Lcom_example_sample_SampleKt.Lcom_example_sample_SampleKt.method.describe_I_Ljava_lang_String_",
      ["v3"],
      body,
    ),
  );
  assert(
    "guard chains render as a when expression",
    text.includes("return when {") && text.includes('v3 < 0 -> "negative"') &&
      text.includes('v3 == 0 -> "zero"') && text.includes('else -> "big"'),
    text,
  );
}

// Unit functions drop the trailing return; constructors lift super calls.
{
  const body = [
    new ExprStmtNode(
      range,
      call(
        "Ljava/lang/Object.method.<init>()V",
        [new VarRefExpr(range, "v0")],
        "invoke-direct",
      ),
    ),
    new AssignmentNode(
      range,
      typed(
        Object.assign(new VarRefExpr(range, "count"), {}),
        "int",
      ),
      new VarRefExpr(range, "v1"),
    ),
    new ReturnNode(range),
  ];
  // A field store is a MemberAccess on the receiver in the real pipeline;
  // here the register copy suffices to exercise the delegation lift.
  const text = new KotlinCodeGenerator(
    true,
    () => "Lcom/example/sample/Counter.method.<init>(I)V",
  ).generateFunction(
    fn(
      "method.public.constructor.Lcom_example_sample_Counter.Lcom_example_sample_Counter.method._init__I_V",
      ["v0", "v1"],
      body,
      "void",
    ),
  );
  assert(
    "constructors render without Object.<init> and without a trailing return",
    text.startsWith("constructor(v1: Int) {") && !text.includes("return") &&
      !text.includes("super"),
    text,
  );
}

{
  const render = (name: string, fallback: boolean, returned: string) => {
    const variable = (id: string) => new VarRefExpr(range, id);
    const write = (value: number) =>
      new AssignmentNode(range, variable(name), new ConstExpr(range, value));
    const arm = (label: string | number, value: number) =>
      new SwitchCase(range, label, new BlockNode(range, [write(value)]));
    return new KotlinCodeGenerator(true, () => "LExample;.method.choose(I)I")
      .generateFunction(
        fn("LExample;.method.choose(I)I", ["self", "v1"], [
          write(3),
          new SwitchNode(range, variable("v1"), [
            arm(0, 4),
            ...(fallback ? [arm("default", 5)] : []),
          ]),
          new ReturnNode(range, variable(returned)),
        ]),
      );
  };
  const partial = render("v0", false, "v0");
  assert(
    "a partial switch preserves the incoming value on unmatched paths",
    !partial.includes("return when") && partial.includes("= 3") &&
      partial.includes("= 4") && partial.includes("return v0"),
    partial,
  );
  const complete = render("v0", true, "v0");
  assert(
    "only a matching return folds into an exhaustive switch",
    complete.includes("return when (v1)") && complete.includes("else -> 5") &&
      !complete.includes("return v0"),
    complete,
  );
  const unrelated = render("returnCode", true, "v1");
  assert(
    "an unrelated return survives the switch",
    unrelated.includes("return v1"),
    unrelated,
  );
}

{
  const ref = (name: string) => new VarRefExpr(range, name);
  const iterator = (method: string) =>
    call(
      "Ljava/util/Iterator.method." + method,
      [ref("it")],
      "invoke-interface",
    );
  for (const mode of ["nested", "conditional", "live"]) {
    const next = iterator("next()Ljava/lang/Object;");
    const use = mode === "conditional"
      ? new ConditionalExpr(range, ref("flag"), next, ref("fallback"))
      : next;
    const loop = new LoopNode(
      range,
      LoopType.While,
      undefined,
      iterator("hasNext()Z"),
      undefined,
      new BlockNode(range, [
        new ExprStmtNode(
          range,
          call("use", [call("convert", [use], "static")], "static"),
        ),
      ]),
    );
    const ast = fn("static.run", ["item", "values"], [
      new AssignmentNode(
        range,
        ref("it"),
        call("Ljava/util/List.method.iterator()Ljava/util/Iterator;", [
          ref("values"),
        ], "invoke-interface"),
      ),
      loop,
      ...(mode === "live" ? [new ReturnNode(range, ref("it"))] : []),
    ]);
    prepareKotlinFunction(ast);
    if (mode === "nested") {
      assert(
        "iterator becomes a for-in before rendering and avoids parameter names",
        ast.body.statements[0] === loop && loop.loopType === LoopType.ForIn &&
          loop.iterationVariable instanceof VarRefExpr &&
          loop.iterationVariable.name === "item2",
      );
    } else {assert(
        "keep iterator for " + mode + " use",
        loop.loopType === LoopType.While && ast.body.statements[1] === loop,
      );}
  }
}

{
  const ref = (name: string) => new VarRefExpr(range, name);
  const number = (n: number) => new ConstExpr(range, n);
  for (const mode of ["read", "store", "stale", "live"]) {
    const access = new ArrayAccessExpr(range, ref("xs"), ref("i"));
    const loop = new LoopNode(
      range,
      LoopType.For,
      new AssignmentNode(range, ref("i"), number(0)),
      new BinaryExpr(range, BinaryOperator.Lt, ref("i"), ref("n")),
      new AssignmentNode(
        range,
        ref("i"),
        new BinaryExpr(range, BinaryOperator.Add, ref("i"), number(1)),
      ),
      new BlockNode(range, [
        mode === "store"
          ? new AssignmentNode(range, access, number(7))
          : new ExprStmtNode(range, call("use", [access], "static")),
      ]),
    );
    const ast = fn("static.run", ["xs"], [
      new AssignmentNode(
        range,
        ref("n"),
        new MemberAccessExpr(range, ref("xs"), "length"),
      ),
      ...(mode === "stale"
        ? [new AssignmentNode(range, ref("n"), number(5))]
        : []),
      loop,
      ...(mode === "live" ? [new ReturnNode(range, ref("i"))] : []),
    ]);
    recoverJvmLoops(ast);
    const ranges = jvmRanges(ast);
    if (mode === "live") {
      assert("live index stays outside a range", !ranges.has(loop));
    }
    assert(
      "array iteration with " + mode + " index",
      loop.loopType === (mode === "read" ? LoopType.ForIn : LoopType.For),
    );
  }
}

{
  const array = call(
    "__array_literal",
    [call("produce", [], "static")],
    "static",
  );
  array.arrayLiteral = true;
  array.allocationType = "[I";
  const text = new KotlinCodeGenerator().generateFunction(
    fn("static.effects", [], [
      new AssignmentNode(range, new VarRefExpr(range, "v1"), array),
      new ExprStmtNode(range, call("after", [], "static")),
    ], "void"),
  );
  assert(
    "discarded array keeps element effects once",
    text.split("produce()").length === 2 &&
      text.indexOf("produce()") < text.indexOf("after()"),
    text,
  );
}

{
  const i = new VarRefExpr(range, "i");
  const loop = new LoopNode(
    range,
    LoopType.For,
    undefined,
    new VarRefExpr(range, "more"),
    new AssignmentNode(range, i, call("advance", [i], "static")),
    new BlockNode(range, [
      new IfNode(
        range,
        new VarRefExpr(range, "skip"),
        new BlockNode(range, [new ContinueNode(range)]),
      ),
      new BreakNode(range),
    ]),
  );
  const text = new KotlinCodeGenerator().generateFunction(
    fn("static.run", ["i"], [loop], "void"),
  );
  assert(
    "continue reaches the update and break skips it",
    /outer@ while[\s\S]*do \{[\s\S]*continue[\s\S]*break@outer[\s\S]*while \(false\)[\s\S]*advance\(i\)/
      .test(text),
    text,
  );
}

{
  const i = new VarRefExpr(range, "i");
  const condition = new BinaryExpr(
    range,
    BinaryOperator.Lt,
    i,
    new VarRefExpr(range, "old"),
  );
  const loop = new LoopNode(
    range,
    LoopType.For,
    new AssignmentNode(range, i, new ConstExpr(range, 0)),
    condition,
    new AssignmentNode(
      range,
      i,
      new BinaryExpr(range, BinaryOperator.Add, i, new ConstExpr(range, 1)),
    ),
    new BlockNode(range, [new ExprStmtNode(range, call("use", [i], "static"))]),
  );
  const ast = fn("static.run", [], [loop], "void");
  const generator = new KotlinCodeGenerator();
  generator.prepareFunction(ast);
  condition.right = new VarRefExpr(range, "updated");
  const text = generator.generateFunction(ast);
  assert(
    "range uses the final bound after an in-place hook edit",
    text.includes("until updated"),
    text,
  );
  condition.right = call("bound", [], "static");
  assert(
    "effectful bounds stay in the loop test",
    generator.generateFunction(ast).includes("while (i < bound())"),
  );
}

{
  const result = new ReturnNode(range, str("ready"));
  const ast = fn("static.result", [], [result]);
  const generator = new KotlinCodeGenerator(
    true,
    () => "Lexample/ExampleKt.method.result()Ljava/lang/String;",
  );
  generator.prepareFunction(ast);
  result.expr = new ConstExpr(range, 0);
  const nullable = generator.generateFunction(ast);
  assert(
    "return nullability follows a hook edit",
    nullable.includes(": String?"),
    nullable,
  );
  result.expr = str("done");
  const present = generator.generateFunction(ast);
  assert(
    "a subsequent render drops stale nullability",
    present.includes(": String ="),
    present,
  );
}

{
  const monitor = (action: string, name: string) =>
    new ExprStmtNode(
      range,
      call("__monitor_" + action, [new VarRefExpr(range, name)], "static"),
    );
  for (const name of ["x", "y"]) {
    const text = new KotlinCodeGenerator().generateFunction(
      fn("static.run", ["x", "y"], [
        monitor("enter", "x"),
        new TryNode(
          range,
          new BlockNode(range, [
            new ExprStmtNode(range, call("run", [], "static")),
          ]),
          undefined,
          undefined,
          new BlockNode(range, [monitor("exit", name)]),
        ),
      ], "void"),
    );
    assert(
      "synchronization requires matching release " + name,
      text.includes("synchronized(x)") === (name === "x"),
      text,
    );
  }
  const malformed = new KotlinCodeGenerator().generateFunction(
    fn("static.run", ["x"], [
      new ExprStmtNode(
        range,
        call("__monitor_enter", [
          new VarRefExpr(range, "x"),
          call("effect", [], "static"),
        ], "static"),
      ),
      monitor("exit", "x"),
    ], "void"),
  );
  assert(
    "unknown monitor layouts keep every input and both operations",
    !malformed.includes("synchronized(") &&
      /^ +monitorEnter\(x, effect\(\)\)$/m.test(malformed) &&
      /^ +monitorExit\(x\)$/m.test(malformed),
    malformed,
  );
  const render = (args: ExprNode[]) =>
    new KotlinCodeGenerator().generateExpression(
      call(
        "Lexample/ExampleKt.method.sum$default(IIILjava/lang/Object;)I",
        args,
        "invoke-static",
      ),
    );
  const n = (v: number) => new ConstExpr(range, v);
  assert(
    "facade default has no dispatch receiver",
    render([n(7), n(0), n(2), n(0)]) === "sum(7)",
  );
  assert(
    "nontrailing defaults stay explicit",
    render([n(0), n(7), n(1), n(0)]).includes("$default"),
  );
  assert(
    "default placeholder effects survive",
    render([n(7), call("side", [], "static"), n(2), n(0)]).includes("side()"),
  );
}

{
  const local = () => new VarRefExpr(range, "l0");
  const ast = fn("method.public.static.Example.snapshot", ["l0"], [
    new VariableDeclNode(range, "saved", TypeInfo.integer(32), local()),
    new AssignmentNode(
      range,
      local(),
      new BinaryExpr(
        range,
        BinaryOperator.Sub,
        local(),
        new ConstExpr(range, 2),
      ),
    ),
    new ReturnNode(
      range,
      new BinaryExpr(
        range,
        BinaryOperator.Sub,
        new VarRefExpr(range, "saved"),
        local(),
      ),
    ),
  ]);
  const text = new KotlinCodeGenerator().generateFunction(ast);
  assert(
    "a saved value survives writes to its source before inlining",
    text.includes("l0 - (l0 - 2)"),
    text,
  );
}
