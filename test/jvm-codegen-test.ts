import { deadAfter } from "../src/semantics/JvmLiveness.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import {
  dalvikArguments,
  parseJavaMethodDescriptor,
} from "../src/semantics/JavaTypes.ts";
// Shared JVM rendering must retain each language's literals, types and locals.
import { JvmAllocations } from "../src/semantics/JavaTypes.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  cloneAst,
  ConditionalExpr,
  ConstExpr,
  ExprNode,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  LoopNode,
  LoopType,
  MemberAccessExpr,
  ReturnNode,
  TryNode,
  UnaryExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";

function equal(name: string, actual: string, expected: string): void {
  if (actual !== expected) {
    throw new Error(`${name}\nexpected: ${expected}\nactual: ${actual}`);
  }
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];
const ref = (name: string) => new VarRefExpr(range, name);
const literal = (value: number | string, name?: string) =>
  new ConstExpr(range, value, name ? new TypeInfo(name, 0) : undefined);
const clazz = literal("java.lang.String");
clazz.literalKind = "class";
const indirect = new CallExpr(range, "callback", [literal(1)]);
indirect.callee = ref("callback");

const bool = literal(1, "int32_t");
bool.javaType = "boolean";
const cases: Array<[string, ExprNode, string, string]> = [
  ["cloned JVM boolean with integer storage", cloneAst(bool), "true", "true"],
  ["boolean", literal(1, "Z"), "true", "true"],
  ["character", literal(39, "C"), "'\\''", "'\\''"],
  ["long", literal(2, "J"), "2L", "2L"],
  ["wide integer", literal(2147483648), "2147483648L", "2147483648L"],
  ["float precision", literal(1.23456789, "F"), "1.23456789f", "1.234568f"],
  [
    "float infinity",
    literal(Infinity, "F"),
    "Double.POSITIVE_INFINITY",
    "Float.POSITIVE_INFINITY",
  ],
  ["class literal", clazz, "java.lang.String.class", "String::class.java"],
  ["string template escaping", literal("$x"), '"$x"', '"\\$x"'],
  [
    "array access",
    new ArrayAccessExpr(range, ref("values"), literal(1)),
    "values[1]",
    "values[1]",
  ],
  [
    "member access",
    new MemberAccessExpr(range, ref("owner"), "count"),
    "owner.count",
    "owner.count",
  ],
  [
    "bitwise not",
    new UnaryExpr(range, UnaryOperator.BitwiseNot, ref("bits")),
    "(~bits)",
    "bits.inv()",
  ],
  ["indirect call", indirect, "invoke(callback, 1)", "callback(1)"],
  [
    "register call",
    new CallExpr(range, "x0", [literal(1)]),
    "invoke(x0, 1)",
    "invoke(x0, 1)",
  ],
  [
    "conditional",
    new ConditionalExpr(
      range,
      new VarRefExpr(range, "flag", new TypeInfo("boolean", 0)),
      literal(1),
      literal(2),
    ),
    "(flag ? 1 : 2)",
    "if (flag) 1 else 2",
  ],
];

for (
  const [Generator, column] of [[JavaCodeGenerator, 2], [
    KotlinCodeGenerator,
    3,
  ]] as const
) {
  const generator = new Generator();
  for (const test of cases) {
    equal(
      `${Generator.name} ${test[0]}`,
      generator.generateExpression(test[1]),
      test[column],
    );
  }

  // A later function on the same instance must not inherit local versions.
  const consume = () =>
    new ExprStmtNode(range, new CallExpr(range, "consume", [ref("v0")]));
  const write = (name: string, type: string) =>
    new AssignmentNode(
      range,
      ref("v0"),
      new CallExpr(range, name, [], new TypeInfo(type, 0)),
    );
  const fn = new FunctionNode(
    range,
    "static.reuse",
    {
      name: "reuse",
      returnType: new TypeInfo("void", 0),
      parameters: [],
    },
    new BlockNode(range, [
      write("readInt", "int32_t"),
      consume(),
      consume(),
      write("readString", "String"),
      consume(),
      consume(),
      write("readInt", "int32_t"),
      consume(),
      consume(),
    ]),
  );
  const text = generator.generateFunction(fn);
  const expected = column === 2
    ? [
      "int v0 = readInt();",
      "String v0_1 = readString();",
      "int v0_2 = readInt();",
    ]
    : ["var v0 = readInt()", "val v0_2 = readString()", "v0 = readInt()"];
  for (const line of expected) {
    equal(
      `${Generator.name} recycled local ${line}`,
      String(text.includes(line)),
      "true",
    );
  }
  fn.body = new BlockNode(range, [write("readInt", "int32_t"), consume()]);
  equal(
    `${Generator.name} local reset`,
    generator.generateFunction(fn),
    new Generator().generateFunction(fn),
  );

  // Exact descriptors skip the high slots of long/double parameters.
  fn.name = "static.mix";
  fn.signature.parameters = ["p0", "p1", "p2", "p3", "p4"].map((
    name,
  ) => ({ name, type: TypeInfo.integer(32) }));
  fn.body = new BlockNode(range, [new ReturnNode(range, ref("p4"))]);
  equal(
    `${Generator.name} wide parameters and array types`,
    new Generator(true, () => "Lexample/Test.method.mix(JD[I)[I")
      .generateFunction(fn),
    column === 2
      ? "static int[] mix(long p0, double p2, int[] p4) {\n    return p4;\n}\n"
      : "@JvmStatic\nfun mix(p0: Long, p2: Double, p4: IntArray?): IntArray = p4\n",
  );

  fn.name = "mix";
  fn.signature.parameters.length = 3;
  fn.body = new BlockNode(range, []);
  equal(
    `${Generator.name} missing argument after receiver and wide parameter`,
    new Generator(true, () => "Lexample/Test.method.mix(JI)V").generateFunction(
      fn,
    ).split(" {")[0],
    column === 2
      ? "void mix(long p1, int arg1)"
      : "open fun mix(p1: Long, arg1: Int)",
  );
}

{
  const emitted: string[] = [];
  const pending = new JvmAllocations(({ name }, init) => {
    emitted.push(name + (init ? "(init)" : "()"));
  });
  const allocate = (name: string) => {
    const call = new CallExpr(range, "__new_instance", []);
    call.allocationType = "Lexample/Box;";
    return new AssignmentNode(range, ref(name), call);
  };
  const init = (name: string) =>
    new ExprStmtNode(
      range,
      new CallExpr(range, "Lexample/Box.method.<init>()V", [ref(name)]),
    );
  pending.consume(allocate("v0"));
  pending.consume(allocate("v1"));
  pending.consume(init("v1"));
  pending.consume(new AssignmentNode(range, ref("v0"), literal(1)));
  equal(
    "overwritten allocation cannot take a later constructor",
    String(pending.consume(init("v0"))),
    "false",
  );
  pending.consume(allocate("v2"));
  pending.flush();
  equal(
    "paired and unmatched allocations emit once",
    emitted.join(" "),
    "v1(init) v0() v2()",
  );
}

{
  const raw = "Lexample/Box.method.mix(JDI)V";
  const method = parseJavaMethodDescriptor(raw)!;
  const words = ["self", "lo", "hi", "d", "high", "count"];
  equal(
    "Dalvik words map to logical arguments",
    dalvikArguments(words, method, false).join(),
    "self,lo,d,count",
  );
  equal(
    "incomplete register lists stay visible",
    dalvikArguments(words.slice(1), method, false).join(),
    words.slice(1).join(),
  );
  const stack = new CallExpr(range, raw, [
    ref("wide"),
    ref("number"),
    ref("count"),
  ]);
  stack.callKind = "invoke-static";
  for (
    const generator of [new KotlinCodeGenerator(), new JavaCodeGenerator()]
  ) {
    equal(
      "JVM stack retains arguments after wide values",
      generator.generateExpression(stack).split("(").at(-1)!,
      "wide, number, count)",
    );
  }
}

for (const owner of ["java/util/List", "example/Lookalike"]) {
  const invoke = (method: string, name: string) => {
    const c = new CallExpr(range, "L" + method, [ref(name)]);
    c.callKind = "invoke-interface";
    return c;
  };
  const next = invoke(
    "java/util/Iterator.method.next()Ljava/lang/Object;",
    "v2",
  );
  const fn = new FunctionNode(
    range,
    "method.public.static.LGather.LGather.method.count_Ljava_util_List__I",
    {
      name: "count",
      parameters: [{ name: "v2", type: new TypeInfo("java.util.List", 64) }],
      returnType: new TypeInfo("int", 32),
    },
    new BlockNode(range, [
      new AssignmentNode(
        range,
        ref("v2"),
        invoke(owner + ".method.iterator()Ljava/util/Iterator;", "v2"),
      ),
      new AssignmentNode(range, ref("v0"), literal(0)),
      new LoopNode(
        range,
        LoopType.While,
        undefined,
        invoke("java/util/Iterator.method.hasNext()Z", "v2"),
        undefined,
        new BlockNode(range, [
          new IfNode(
            range,
            new BinaryExpr(range, BinaryOperator.Ne, next, literal(0)),
            new BlockNode(range, [
              new AssignmentNode(range, ref("v0"), literal(1)),
            ]),
          ),
        ]),
      ),
      new ReturnNode(range, ref("v0")),
    ]),
  );
  for (const gen of [new JavaCodeGenerator(), new KotlinCodeGenerator()]) {
    const copy = cloneAst(fn);
    gen.prepareFunction(copy);
    const text = gen.generateFunction(copy);
    if (owner === "java/util/List") {
      if (
        !text.includes("for (") || !text.includes("item != null") ||
        text.includes("iterator()")
      ) throw Error(text);
    } else if (!text.includes("hasNext")) {
      throw Error("lookalike collection: " + text);
    }
  }
}

for (
  const exit of [
    new ReturnNode(range, literal(0)),
    new AssignmentNode(range, ref("v0"), new CallExpr(range, "mayThrow", [])),
  ]
) {
  const inner = new BlockNode(range, [
    new AssignmentNode(range, ref("v0"), literal(7)),
    exit,
  ]);
  const cleanup = new BlockNode(range, [
    new ExprStmtNode(range, new CallExpr(range, "observe", [ref("v0")])),
  ]);
  const body = new BlockNode(range, [
    new TryNode(range, inner, undefined, undefined, cleanup),
  ]);
  const fn = new FunctionNode(range, "test", {
    name: "test",
    parameters: [],
    returnType: new TypeInfo("int", 32),
  }, body);
  if (deadAfter(fn, inner.statements, 0, "v0")) {
    throw Error("finally observes the incoming value");
  }
}
