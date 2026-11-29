// Unity IL2CPP idioms: metadata tokens, the lazy runtime-metadata guard,
// string-literal slots and managed method names in the C# rendering.
// The AST mirrors what reflow structures for
//   public static bool IsPasswordCorrect(string password)
//       => password == "password123";
// compiled by IL2CPP for arm64.

import { CSharpCodeGenerator } from "../src/codegen/CSharpCodeGenerator.ts";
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
  UnaryExpr,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { BinaryOperator, UnaryOperator } from "../src/ir/IRTypes.ts";
import {
  il2cppMethodDisplayName,
  il2cppStringLiteralIndex,
} from "../src/semantics/Il2Cpp.ts";
import { recoverIl2CppRuntime } from "../src/semantics/Il2CppRuntime.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

assert(
  "string-literal tokens decode their metadata index",
  il2cppStringLiteralIndex(0xa00017bbn) === 3037,
);
assert(
  "type-info tokens are not string literals",
  il2cppStringLiteralIndex(0x20002609) === undefined,
);
assert(
  "an initialized pointer is not a token",
  il2cppStringLiteralIndex(0x1_0000_17bbn) === undefined &&
    il2cppStringLiteralIndex(0xa00017ba) === undefined,
);
assert(
  "IL2CPP method names humanize to Type.Method",
  il2cppMethodDisplayName(
        "sym._String_op_Equality_m030E1B219352228970A076136E455C4E568C02C1",
      ) === "String.op_Equality" &&
    il2cppMethodDisplayName(
        "_Nullable_1__ctor_m4FAA8281CB4EFFD8B817734351FB3AC20A0CD6F5_gshared",
      ) === "Nullable.ctor" &&
    il2cppMethodDisplayName("sym._printf") === undefined,
);

const range: [number, number] = [0xb1fafc, 0xb1fb00];
const SLOT = 0x1388518;
const LITERAL = "obj.__stringLiteral9400AE28448E1364174DDE269B2CCE1BCA9D7EE8";
const v = (name: string) => new VarRefExpr(range, name);
const c = (value: number) => new ConstExpr(range, value);
function slotAddress(): UnaryExpr {
  const address = new UnaryExpr(range, UnaryOperator.AddressOf, v(LITERAL));
  address.address = { bits: 64, unit: "bytes", absolute: SLOT };
  return address;
}
function decl(name: string, init: any): VariableDeclNode {
  return new VariableDeclNode(range, name, { name: "int64_t" } as any, init);
}
function passwordBody(restore: boolean): BlockNode {
  const init = new CallExpr(
    range,
    "sym.__Z42il2cpp_codegen_initialize_runtime_metadataPm",
    [slotAddress()],
  );
  const guard = [
    ...(restore ? [new AssignmentNode(range, v("x21"), v("x0"))] : []),
    new ExprStmtNode(range, init),
    ...(restore ? [new AssignmentNode(range, v("x0"), v("x21"))] : []),
    new AssignmentNode(range, v("w8"), c(1)),
    new AssignmentNode(
      range,
      new MemExpr(
        range,
        new BinaryExpr(range, BinaryOperator.Add, v("x19"), c(3965)),
      ),
      v("w8"),
    ),
  ];
  const equality = new CallExpr(
    range,
    "System.String.op_Equality(string:a,string:b):bool",
    [v("password"), v("x1"), c(0)],
  );
  return new BlockNode(range, [
    decl("x19", c(24268800)),
    decl("w8", new MemExpr(range, v("_0x1725f7d"))),
    decl("x20", slotAddress()),
    new IfNode(
      range,
      new BinaryExpr(
        range,
        BinaryOperator.Eq,
        new BinaryExpr(range, BinaryOperator.And, v("w8"), c(1)),
        c(0),
      ),
      new BlockNode(range, guard),
    ),
    decl("x1", new MemExpr(range, v("x20"))),
    new ReturnNode(range, equality),
  ]);
}
function render(body: BlockNode): string {
  const fn = new FunctionNode(
    range,
    "sym._PasswordValidator_IsPasswordCorrect_mD3CBA42229CB93F3940A504415C736B95D54C532",
    {
      name: "IsPasswordCorrect",
      returnType: { name: "bool" },
      parameters: [{ name: "password", type: { name: "string" } }],
    } as any,
    body,
  );
  return new CSharpCodeGenerator(
    true,
    () => "PasswordValidator.IsPasswordCorrect(string:password):bool",
  ).generateFunction(fn);
}

for (const restore of [false, true]) {
  const body = passwordBody(restore);
  const slots: number[] = [];
  recoverIl2CppRuntime(body, (slot) => {
    slots.push(slot);
    return slot === SLOT ? "password123" : undefined;
  });
  const text = render(body);
  assert(
    `guard folds and the literal resolves (spill=${restore})`,
    text.includes('password == "password123"') &&
      !text.includes("il2cpp_codegen") && !text.includes("Load(") &&
      !/\bx\d+\b|\bw8\b/.test(text) && slots.includes(SLOT),
  );
}

{
  const body = passwordBody(false);
  recoverIl2CppRuntime(body, () => undefined);
  const text = render(body);
  assert(
    "an unresolved literal keeps a readable slot name",
    text.includes("password == stringLiteral9400AE28"),
  );
}

{
  // A guard whose body does more than initialize is source code.
  const body = passwordBody(false);
  const guard = body.statements[3] as IfNode;
  guard.thenBlock.statements.push(
    new ExprStmtNode(range, new CallExpr(range, "sym._puts", [c(1)])),
  );
  recoverIl2CppRuntime(body, () => "password123");
  assert(
    "guards with other effects stay",
    body.statements.some((stmt) => stmt instanceof IfNode),
  );
}

{
  // Without r2unity metadata the native name still reads as a member.
  const call = new CallExpr(
    range,
    "sym._String_op_Equality_m030E1B219352228970A076136E455C4E568C02C1",
    [v("a"), v("b"), c(0)],
  );
  const text = new CSharpCodeGenerator().generateStatement(
    new ExprStmtNode(range, call),
    0,
  );
  assert(
    "unresolved IL2CPP calls drop the hidden MethodInfo*",
    text.trim() === "String.op_Equality(a, b);",
  );
}
