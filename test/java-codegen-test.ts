// Focused tests for the Java/Dalvik renderer (`pdqe.lang=java`).

import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import {
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { DisassemblyParser } from "../src/analysis/DisassemblyParser.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  javaIdentifier,
  javaSourceType,
  parseJavaMethodDescriptor,
} from "../src/semantics/JavaTypes.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];
const generator = new JavaCodeGenerator();

assert(
  "java is an advertised output language",
  new Config().getOptions("lang")?.includes("java") === true,
);

assert("int32_t lowers to int", javaSourceType("int32_t") === "int");
assert(
  "object-array descriptor lowers to Java source",
  javaSourceType("[[Ljava/lang/String;") === "java.lang.String[][]",
);
assert(
  "reserved identifiers are escaped",
  javaIdentifier("class") === "class_",
);

const descriptor = parseJavaMethodDescriptor(
  "imp.Landroid/app/Presentation.method.onCreate(Landroid/os/Bundle;)V",
);
assert(
  "DEX method descriptors retain owner, arguments, and return type",
  descriptor?.owner === "android.app.Presentation" &&
    descriptor.name === "onCreate" &&
    descriptor.parameterTypes.join(",") === "android.os.Bundle" &&
    descriptor.returnType === "void",
);

// The exact descriptor overrides the machine-width signature. The first
// register parameter of an instance method is the receiver and becomes this.
{
  const superCall = new CallExpr(
    range,
    "Landroid/app/Presentation.method.onCreate(Landroid/os/Bundle;)V",
    [new VarRefExpr(range, "v3"), new VarRefExpr(range, "v4")],
  );
  superCall.callKind = "invoke-super";
  const fn = new FunctionNode(
    range,
    "method.protected.Lexample_Widget.Lexample_Widget.method.onCreate_Landroid_os_Bundle__V",
    {
      name: "onCreate",
      returnType: { name: "int32_t" },
      parameters: [
        { name: "v3", type: { name: "int32_t" } },
        { name: "v4", type: { name: "int32_t" } },
      ],
    } as any,
    new BlockNode(range, [
      new ExprStmtNode(range, superCall),
      new ReturnNode(range),
    ]),
  );
  const exact = "Lexample/Widget.method.onCreate(Landroid/os/Bundle;)V";
  const text = new JavaCodeGenerator(true, () => exact).generateFunction(fn);
  assert(
    "instance descriptor renders a Java method signature",
    text.includes(
      "protected void onCreate(android.os.Bundle v4) {",
    ),
  );
  assert(
    "instance receiver and invoke-super render in Java syntax",
    text.includes("super.onCreate(v4);") && !text.includes("v3"),
  );
}

// A Dalvik new-instance plus invoke-direct pair folds into one Java allocation
// after its constructor arguments have been initialized.
{
  const allocation = new CallExpr(range, "__new_instance", []);
  allocation.allocationType = "Landroid/graphics/Rect;";
  const constructor = new CallExpr(
    range,
    "Landroid/graphics/Rect.method.<init>(I)V",
    [new VarRefExpr(range, "v0"), new VarRefExpr(range, "v1")],
  );
  constructor.callKind = "invoke-direct";
  const fn = new FunctionNode(
    range,
    "method.static.Lexample_Factory.Lexample_Factory.method.make__V",
    {
      name: "make",
      returnType: { name: "void" },
      parameters: [],
    } as any,
    new BlockNode(range, [
      new VariableDeclNode(
        range,
        "v0",
        { name: "int32_t" } as any,
        allocation,
      ),
      new VariableDeclNode(
        range,
        "v1",
        { name: "int32_t" } as any,
        new ConstExpr(range, 7),
      ),
      new ExprStmtNode(range, constructor),
      new ReturnNode(range, new ConstExpr(range, 0)),
    ]),
  );
  const text = new JavaCodeGenerator(
    true,
    () => "Lexample/Factory.method.make()V",
  ).generateFunction(fn);
  assert(
    "new-instance and constructor calls fold into one allocation",
    text.indexOf("int v1 = 7;") <
        text.indexOf(
          "android.graphics.Rect v0 = new android.graphics.Rect(v1);",
        ) && !text.includes("new android.graphics.Rect();"),
  );
  assert(
    "non-statement return values are discarded in void methods",
    !text.includes("0;") && text.includes("return;"),
  );
}

// A constructor call on the current receiver is Java's special super(...)
// statement, while constructor calls on newly allocated registers become new.
{
  const superConstructor = new CallExpr(
    range,
    "Ljava/lang/Object.method.<init>()V",
    [new VarRefExpr(range, "v0")],
  );
  superConstructor.callKind = "invoke-direct";
  const fn = new FunctionNode(
    range,
    "method.public.constructor.Lexample_Widget.Lexample_Widget.method._init___V",
    {
      name: "constructor",
      returnType: { name: "void" },
      parameters: [{ name: "v0", type: { name: "int32_t" } }],
    } as any,
    new BlockNode(range, [new ExprStmtNode(range, superConstructor)]),
  );
  const text = new JavaCodeGenerator(
    true,
    () => "Lexample/Widget.method.<init>()V",
  ).generateFunction(fn);
  assert(
    "constructors use their class name and super call syntax",
    text.startsWith("public Widget() {") && text.includes("super();"),
  );
}

// A stale machine-level return expression in a descriptor-backed void method
// must become an expression statement plus a legal bare return.
{
  const call = new CallExpr(
    range,
    "Landroid/view/Window.method.setTitle(Ljava/lang/String;)V",
    [new VarRefExpr(range, "v0"), new ConstExpr(range, "hello")],
  );
  call.callKind = "invoke-virtual";
  const fn = new FunctionNode(
    range,
    "method.public.Lexample_Widget.Lexample_Widget.method.show__V",
    {
      name: "show",
      returnType: { name: "int32_t" },
      parameters: [{ name: "v0", type: { name: "int32_t" } }],
    } as any,
    new BlockNode(range, [new ReturnNode(range, call)]),
  );
  const text = new JavaCodeGenerator(
    true,
    () => "Lexample/Widget.method.show()V",
  ).generateFunction(fn);
  assert(
    "void return values render as a call followed by return",
    text.includes('this.setTitle("hello");\n    return;'),
  );
}

assert(
  "raw memory reads use a Java call expression",
  generator.generateExpression(
    new MemExpr(range, new VarRefExpr(range, "address")),
  ) === "load(address)",
);

assert(
  "non-statement expressions remain visible as comments",
  generator.generateStatement(
    new ExprStmtNode(range, new ConstExpr(range, 42)),
    0,
  ) === "// 42;",
);

assert(
  "raw memory writes use a Java statement expression",
  generator.generateStatement(
    new AssignmentNode(
      range,
      new MemExpr(range, new VarRefExpr(range, "address")),
      new VarRefExpr(range, "value"),
    ),
    0,
  ) === "store(address, value);",
);

{
  const conditional = generator.generateStatement(
    new IfNode(
      range,
      new VarRefExpr(range, "v0"),
      new BlockNode(range, [
        new AssignmentNode(
          range,
          new VarRefExpr(range, "v1"),
          new ConstExpr(range, 1),
        ),
      ]),
    ),
    0,
  );
  assert(
    "integer conditions compare against zero",
    conditional.startsWith("if ((v0) != 0) {"),
  );
}

assert(
  "logical shifts use Java's unsigned operator",
  generator.generateExpression(
    new BinaryExpr(
      range,
      BinaryOperator.Shr,
      new VarRefExpr(range, "value"),
      new ConstExpr(range, 4),
    ),
  ) === "(value >>> 4)",
);

{
  const array = new CallExpr(range, "__new_array", [
    new ConstExpr(range, 4),
  ]);
  array.allocationType = "[[I";
  assert(
    "new-array uses Java dimension syntax",
    generator.generateExpression(array) === "new int[4][]",
  );
}

// Dalvik invoke operands are not ABI registers: the ordered register list is
// encoded directly in braces, including the compact /range form.
{
  const parser = new DisassemblyParser();
  const normal = parser.parseOp({
    addr: 0x1000,
    size: 6,
    type: "call",
    opcode: "invoke-virtual {v3, v4}, Lexample/Widget.run(I)V ; 0x12",
  }) as any;
  const ranged = parser.parseOp({
    addr: 0x1006,
    size: 6,
    type: "call",
    opcode: "invoke-static/range {v7 .. v10}, Lexample/Widget.run(JI)V ; 0x13",
  }) as any;
  assert(
    "invoke register lists are preserved in instruction order",
    normal.explicitCallArgRegisters?.join(",") === "v3,v4",
  );
  assert(
    "invoke descriptors are preserved without a CALL xref",
    normal.callTarget === "Lexample/Widget.method.run(I)V",
  );
  assert(
    "invoke-range register lists are expanded",
    ranged.explicitCallArgRegisters?.join(",") === "v7,v8,v9,v10",
  );
}

console.log("java-codegen: all assertions passed");
