import { TypeInfo } from "../src/ir/IR.ts";
// Focused tests for the CLR/C# renderer (`pdqe.lang=csharp`).

import { CSharpCodeGenerator } from "../src/codegen/CSharpCodeGenerator.ts";
import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  IfNode,
  MemberAccessExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import {
  csharpIdentifier,
  csharpMethodSignatureFromComment,
  csharpSourceType,
  parseCSharpMethodSignature,
} from "../src/semantics/CSharpTypes.ts";
import { Config } from "../src/utils/Config.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1010];

assert(
  "csharp is an advertised output language",
  new Config().getOptions("lang")?.includes("csharp") === true,
);
assert("CLR byte aliases lower to C#", csharpSourceType("Byte[]") === "byte[]");
assert("C# uint remains a primitive type", csharpSourceType("uint") === "uint");
assert(
  "generic CLR types lose metadata arity",
  csharpSourceType("System.Collections.Generic.List`1<System.String>") ===
    "System.Collections.Generic.List<string>",
);
assert(
  "C# keywords use verbatim identifiers",
  csharpIdentifier("event") === "@event",
);
assert(
  "r2unity comments expose canonical IL2CPP signatures",
  csharpMethodSignatureFromComment(
    "Method: [Assembly-CSharp.dll] public virtual Game.Player.Move(this;float:speed):bool",
  ) === "Game.Player.Move(this;float:speed):bool",
);

const signature = parseCSharpMethodSignature(
  "BinaryParser.BinaryParser.Validate(this;string[]:args,int&:count):bool",
);
assert(
  "canonical CLR signatures preserve receiver, refs, and result type",
  signature?.owner === "BinaryParser.BinaryParser" &&
    signature.name === "Validate" && signature.isInstance &&
    signature.parameters[0].type === "string[]" &&
    signature.parameters[0].name === "args" &&
    signature.parameters[1].type === "int" &&
    signature.parameters[1].byRef === true &&
    signature.returnType === "bool",
);

// The exact metadata signature replaces machine-width arguments and maps the
// receiver to `this`. Managed property/index syntax remains source-level C#.
{
  const count = new CallExpr(
    range,
    "System.Collections.Generic.List`1<byte>.get_Count(this;):int",
    [new MemberAccessExpr(range, new VarRefExpr(range, "a0"), "data")],
  );
  count.callKind = "callvirt";
  const fn = new FunctionNode(
    range,
    "method.public.BinaryParser.BinaryParser.Validate",
    {
      name: "Validate",
      returnType: { name: "int64_t" },
      parameters: [
        { name: "a0", type: { name: "int64_t" } },
        { name: "a1", type: { name: "int64_t" } },
      ],
    } as any,
    new BlockNode(range, [
      new AssignmentNode(
        range,
        new MemberAccessExpr(range, new VarRefExpr(range, "a0"), "path"),
        new ArrayAccessExpr(
          range,
          new VarRefExpr(range, "a1"),
          new ConstExpr(range, 0),
        ),
      ),
      new ReturnNode(
        range,
        new BinaryExpr(
          range,
          BinaryOperator.Gt,
          count,
          new ConstExpr(range, 0),
        ),
      ),
    ]),
  );
  const exact = "BinaryParser.BinaryParser.Validate(this;string[]:args):bool";
  const text = new CSharpCodeGenerator(true, () => exact).generateFunction(fn);
  assert(
    "exact metadata renders an instance C# signature",
    text.startsWith("public bool Validate(string[] args) {") &&
      !text.includes("a0") && !text.includes("a1"),
  );
  assert(
    "managed fields, arrays, and properties use C# syntax",
    text.includes("this.path = args[0];") &&
      text.includes("return this.data.Count > 0;"),
  );
}

// Constructors use the owner name, the current receiver becomes base(), and
// newobj allocations carry their managed generic type.
{
  const baseCall = new CallExpr(
    range,
    "System.Object..ctor(this;):void",
    [new VarRefExpr(range, "a0")],
  );
  baseCall.callKind = "call";
  const allocation = new CallExpr(
    range,
    "System.Collections.Generic.List`1<byte>..ctor(this;):void",
    [],
  );
  allocation.callKind = "newobj";
  allocation.allocationType = "System.Collections.Generic.List<byte>";
  const fn = new FunctionNode(
    range,
    "method.public.constructor.BinaryParser.BinaryParser..ctor",
    {
      name: ".ctor",
      returnType: { name: "void" },
      parameters: [
        { name: "a0", type: { name: "int64_t" } },
        { name: "a1", type: { name: "int64_t" } },
      ],
    } as any,
    new BlockNode(range, [
      new ExprStmtNode(range, baseCall),
      new AssignmentNode(
        range,
        new MemberAccessExpr(range, new VarRefExpr(range, "a0"), "data"),
        allocation,
      ),
      new ReturnNode(range),
    ]),
  );
  const exact = "BinaryParser.BinaryParser..ctor(this;string:path):void";
  const text = new CSharpCodeGenerator(true, () => exact).generateFunction(fn);
  assert(
    "constructors render owner and base invocation",
    text.startsWith("public BinaryParser(string path) : base() {") &&
      !text.includes("\n    base();"),
  );
  assert(
    "managed generic allocations remain one source expression",
    text.includes(
      "this.data = new System.Collections.Generic.List<byte>();",
    ),
  );
}

// CIL encodes boolean tests against integer zero. C# has no implicit bool/int
// conversion, so the backend must emit a boolean negation.
{
  const value = new VarRefExpr(range, "l0");
  value.typeInfo = new TypeInfo("bool", 0);
  const test = new BinaryExpr(
    range,
    BinaryOperator.Eq,
    value,
    new ConstExpr(range, 0),
  );
  const text = new CSharpCodeGenerator().generateStatement(
    new IfNode(range, test, new BlockNode(range, [new ReturnNode(range)])),
    0,
  );
  assert("boolean zero tests become legal C#", text.startsWith("if ((!l0)) {"));
}

// CLR operator methods and metadata tokens have direct legal C# spellings.
{
  const op = new CallExpr(
    range,
    "System.IntPtr.op_Inequality(nint:left,nint:right):bool",
    [new VarRefExpr(range, "left"), new VarRefExpr(range, "right")],
  );
  const token = new CallExpr(range, "__token:RuntimeFieldHandle", []);
  const generator = new CSharpCodeGenerator();
  assert(
    "operator methods render as operators",
    generator.generateExpression(op) === "(left != right)",
  );
  assert(
    "metadata tokens have a compilable placeholder",
    generator.generateExpression(token) ===
      "default(System.RuntimeFieldHandle)",
  );
}

// Locals without metadata types use dynamic rather than guessing a machine
// integer type that could make otherwise-correct managed assignments invalid.
{
  const declaration = new VariableDeclNode(
    range,
    "l2",
    new TypeInfo("int64_t", 0),
  );
  assert(
    "unknown CIL locals remain type-safe",
    new CSharpCodeGenerator().generateStatement(declaration, 0) ===
      "dynamic l2;",
  );
}

// Native IL2CPP lifting can expose a zero machine return for a managed value
// type. A typed default remains valid C# without guessing class-vs-struct.
{
  const fn = new FunctionNode(
    range,
    "sym.unity.Game.State.Get",
    {
      name: "Get",
      returnType: { name: "int64_t" },
      parameters: [],
    } as any,
    new BlockNode(range, [new ReturnNode(range, new ConstExpr(range, 0))]),
  );
  const text = new CSharpCodeGenerator(
    true,
    () => "Game.State.Get():Game.State",
  ).generateFunction(fn);
  assert(
    "IL2CPP zero returns use a managed typed default",
    text.includes("return default(Game.State);"),
  );
}

// Exact call metadata also constrains local declaration types and enum
// constants. C# requires ref arguments to have the exact element type.
{
  const local = new VarRefExpr(range, "l1");
  const use = new CallExpr(
    range,
    "Example.Use(bool&:changed,System.StringComparison:comparison):void",
    [local, new ConstExpr(range, 1)],
  );
  use.callKind = "call";
  const fn = new FunctionNode(
    range,
    "method.static.Example.Main",
    {
      name: "Main",
      returnType: { name: "void" },
      parameters: [],
    } as any,
    new BlockNode(range, [
      new VariableDeclNode(
        range,
        "l1",
        new TypeInfo("int64_t", 0),
        new ConstExpr(range, 0),
      ),
      new ExprStmtNode(range, use),
      new ReturnNode(range),
    ]),
  );
  const text = new CSharpCodeGenerator(
    true,
    () => "Example.Main():void",
  ).generateFunction(fn);
  assert(
    "ref locals and enum arguments use exact managed types",
    text.includes("bool l1 = false;") &&
      text.includes(
        "Example.Use(ref l1, ((System.StringComparison) 1));",
      ),
  );
}

console.log("csharp-codegen: all assertions passed");

// A native parameter's ABI register names the parameter only while it holds
// the argument; once the body reuses it as scratch it keeps its own name.
{
  const fn = new FunctionNode(
    range,
    "native",
    {
      name: "native",
      returnType: { name: "int64_t" },
      parameters: [
        { name: "arg_10h", type: { name: "int64_t" }, storage: "x0" },
      ],
    } as any,
    new BlockNode(range, [
      new AssignmentNode(
        range,
        new VarRefExpr(range, "x0"),
        new ConstExpr(range, 9),
      ),
      new ReturnNode(range, new VarRefExpr(range, "x0")),
    ]),
  );
  const text = new CSharpCodeGenerator(true).generateFunction(fn);
  assert(
    "reassigned parameter register is not aliased to the parameter",
    !text.includes("arg_10h = 9") && text.includes("x0 = 9"),
  );
}

{
  const generator = new CSharpCodeGenerator();
  const method = "Example.Foo(int:x):int";
  const extra = new CallExpr(range, "sideEffect", []);
  for (const tail of [extra, new ConstExpr(range, 0)]) {
    const call = new CallExpr(range, method, [new ConstExpr(range, 1), tail]);
    call.callKind = "call";
    assert(
      "unproven trailing CIL input stays visible",
      generator.generateExpression(call) ===
        `Example.Foo(1, ${tail === extra ? "sideEffect()" : "0"})`,
    );
  }
}
