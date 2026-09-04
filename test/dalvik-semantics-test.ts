// Direct characterization tests for Dalvik parsing, IR lifting, and AST lowering.

import {
  AstKind,
  MemberAccessExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import {
  AssignExpression,
  ConstantExpression,
  IRRegister,
  OpaqueValueExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import {
  dalvikOpaqueToAst,
  dalvikResultDescriptor,
  dalvikStoreTarget,
  dalvikTypeInfo,
  decodeFillArrayData,
  fieldKey,
  liftDalvikOp,
  parseDalvikOp,
  parseFieldKey,
} from "../src/semantics/Dalvik.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const range: [number, number] = [0x1000, 0x1002];

const invoke = parseDalvikOp(
  "invoke-static/range {v0 .. v2}, Lexample/Foo;.method.run(IJ)V ; 0x20",
);
assert(
  "Dalvik range invokes preserve registers and descriptors",
  invoke?.kind === "invoke" && invoke.flavour === "static" &&
    invoke.regs.join(",") === "v0,v1,v2" &&
    invoke.method === "Lexample/Foo;.method.run(IJ)V",
);

const field = parseDalvikOp(
  "iget-object v0, v1, Lexample/Foo;->name Ljava/lang/String;",
);
assert(
  "Dalvik instance fields retain owner, name, and descriptor",
  field?.kind === "iget" && field.object === "v1" &&
    field.field.owner === "Lexample/Foo;" && field.field.name === "name" &&
    dalvikResultDescriptor(field) === "Ljava/lang/String;",
);
assert(
  "malformed Dalvik operations fail closed",
  parseDalvikOp("new-array v0, nope, [I") === undefined &&
    parseDalvikOp(undefined) === undefined,
);

const wide = parseDalvikOp("const-wide v2:v3, 0xffffffffffffffff");
const lifted = wide ? liftDalvikOp(wide) : undefined;
assert(
  "wide constants lift into one typed low-register assignment",
  lifted instanceof AssignExpression &&
    (lifted.dst as RegisterExpression).register.name === "v2" &&
    lifted.src instanceof ConstantExpression &&
    lifted.src.constant.typeInfo?.name === "long",
);
assert(
  "Dalvik descriptor TypeInfo preserves arrays and wide scalars",
  dalvikTypeInfo("[I").isArray && dalvikTypeInfo("[I").isPointer &&
    dalvikTypeInfo("J").size === 64,
);

const bytes = [
  0x00,
  0x03,
  0x02,
  0x00,
  0x02,
  0x00,
  0x00,
  0x00,
  0xff,
  0xff,
  0x34,
  0x12,
];
assert(
  "fill-array-data decodes signed little-endian elements",
  decodeFillArrayData(bytes, "[S")?.join(",") === "-1,4660",
);

const fieldRef = {
  owner: "Lexample/Foo;",
  name: "count",
  descriptor: "I",
};
assert(
  "Dalvik field keys round-trip",
  JSON.stringify(parseFieldKey(fieldKey(fieldRef))) ===
    JSON.stringify(fieldRef),
);

const operands = [
  new RegisterExpression(new IRRegister("v0", 32)),
  new RegisterExpression(new IRRegister("v1", 32)),
];
const store = new OpaqueValueExpression(
  "iput",
  fieldKey(fieldRef),
  operands,
);
const lowered = dalvikStoreTarget(store, {
  range,
  mapOperand: (operand) =>
    operand instanceof RegisterExpression
      ? new VarRefExpr(range, operand.register.name)
      : new VarRefExpr(range, "unknown"),
  stringAt: () => undefined,
});
assert(
  "opaque instance stores lower to typed member assignments",
  lowered?.target.kind === AstKind.MemberAccess &&
    (lowered.target as MemberAccessExpr).member === "count" &&
    (lowered.value as VarRefExpr).name === "v0" && lowered.descriptor === "I",
);

const classLiteral = dalvikOpaqueToAst(
  new OpaqueValueExpression("const-class", "Ljava/lang/String;", []),
  {
    range,
    mapOperand: () => new VarRefExpr(range, "unused"),
    stringAt: () => undefined,
  },
);
assert(
  "opaque class constants lower to class literals",
  classLiteral.kind === AstKind.Const &&
    (classLiteral as any).literalKind === "class" &&
    (classLiteral as any).javaType === "java.lang.Class",
);
