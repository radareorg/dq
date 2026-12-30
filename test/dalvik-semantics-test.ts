// Dalvik lifting facts: decoded-instruction parsing, IR reconstruction for
// wide/opaque ops, constant typing from use sites, payload decoding, and the
// AST lowering of opaque values.

import {
  dalvikOpaqueToAst,
  decodeFillArrayData,
  inferDalvikConstantType,
  liftDalvikOp,
  parseDalvikOp,
  readFillArrayData,
} from "../src/semantics/Dalvik.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  type IRExpression,
  IRInstruction,
  IROpcode,
  IRRegister,
  OpaqueValueExpression,
  RegisterExpression,
} from "../src/ir/IR.ts";
import {
  AstKind,
  BinaryExpr,
  CallExpr,
  ConstExpr,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { JavaCodeGenerator } from "../src/codegen/JavaCodeGenerator.ts";
import { KotlinCodeGenerator } from "../src/codegen/KotlinCodeGenerator.ts";
import { ExprMapper } from "../src/structurer/ExprMapper.ts";
import { StackSlotNameMap } from "../src/structurer/StackSlot.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

// --- parsing -----------------------------------------------------------------

{
  const op = parseDalvikOp("add-int/lit8 v1, v1, 0xffffffff");
  assert(
    "lit8 literals are signed 32-bit values",
    op?.kind === "binary" && op.right === -1 && op.left === "v1" &&
      op.op === BinaryOperator.Add,
  );
  const wide = parseDalvikOp("const-wide v2:v3, 0x40091eb851eb851f");
  assert(
    "const-wide names the low register of the pair",
    wide?.kind === "const-wide" && wide.dst === "v2" &&
      wide.value === 0x40091eb851eb851fn,
  );
  const invoke = parseDalvikOp(
    "invoke-super/range {v17..v18}, Landroid/app/Activity.onCreate(Landroid/os/Bundle;)V",
  );
  assert(
    "invoke ranges expand to every register",
    invoke?.kind === "invoke" && invoke.flavour === "super" &&
      invoke.regs.join(",") === "v17,v18",
  );
  const field = parseDalvikOp(
    "iget-wide v0, v2, Lcom/example/more/Shape$Rect;->w D",
  );
  assert(
    "instance field access keeps owner, name and descriptor",
    field?.kind === "iget" && field.field.name === "w" &&
      field.field.descriptor === "D" &&
      field.field.owner === "Lcom/example/more/Shape$Rect;",
  );
  const ret = parseDalvikOp("return-object v0");
  assert(
    "returns name their value register",
    ret?.kind === "return" && ret.value === "v0",
  );
  const cmp = parseDalvikOp("cmpl-float v0, v2, v3");
  assert(
    "float compares record their NaN bias",
    cmp?.kind === "cmp" && cmp.type === "float" && cmp.bias === -1,
  );
  assert(
    "unknown text is rejected rather than guessed",
    parseDalvikOp("nonsense v0") === undefined,
  );
}

// --- IR reconstruction -------------------------------------------------------

{
  const add = liftDalvikOp(parseDalvikOp("add-long/2addr v0, v3")!);
  assert(
    "wide arithmetic becomes one 64-bit binary op on the low registers",
    add instanceof AssignExpression &&
      add.dst instanceof RegisterExpression && add.dst.register.size === 64 &&
      add.src instanceof BinaryOpExpression &&
      add.src.op === BinaryOperator.Add,
  );
  const alloc = liftDalvikOp(
    parseDalvikOp("new-instance v1, Lcom/example/sample/Point;")!,
  );
  assert(
    "object allocation is an opaque value, never a constant",
    alloc instanceof AssignExpression &&
      alloc.src instanceof OpaqueValueExpression &&
      alloc.src.tag === "new-instance" &&
      alloc.src.descriptor === "Lcom/example/sample/Point;",
  );
  const store = liftDalvikOp(
    parseDalvikOp("iput v1, v0, Lcom/example/sample/Counter;->count I")!,
  );
  assert(
    "field stores are opaque effects reading value and object",
    store instanceof OpaqueValueExpression && store.tag === "iput" &&
      store.operands.length === 2,
  );
  const double = liftDalvikOp(
    parseDalvikOp("const-wide v2:v3, 0x40091eb851eb851f")!,
    "result",
    "double",
  );
  assert(
    "a const-wide used as a double decodes its bit pattern",
    double instanceof AssignExpression &&
      double.src instanceof ConstantExpression &&
      Math.abs(Number(double.src.constant.value) - 3.14) < 1e-9,
  );
  const long = liftDalvikOp(
    parseDalvikOp("const-wide/16 v0, 0")!,
    "result",
    "long",
  );
  assert(
    "a const-wide used as a long stays integral",
    long instanceof AssignExpression &&
      long.src instanceof ConstantExpression && long.src.constant.value === 0 &&
      long.src.constant.typeInfo?.name === "long",
  );
  assert(
    "plain moves keep radare2's ESIL",
    liftDalvikOp(parseDalvikOp("move-object v0, v17")!) === undefined,
  );
}

// --- constant typing from use sites ------------------------------------------

{
  const following = [
    "mul-double v0, v0, v2",
  ].map((text) => parseDalvikOp(text)!);
  assert(
    "a const-wide consumed by mul-double is a double",
    inferDalvikConstantType("v2", following) === "double",
  );
  const viaCall = [
    "invoke-static {v0, v1}, Lkotlin/jvm/internal/Intrinsics.check(F)V",
  ].map((text) => parseDalvikOp(text)!);
  assert(
    "a const passed to an F parameter is a float",
    inferDalvikConstantType("v0", viaCall) === "float",
  );
  const redefined = [
    "const/4 v2, 1",
    "mul-double v0, v0, v2",
  ].map((text) => parseDalvikOp(text)!);
  assert(
    "a redefinition before the use gives no evidence",
    inferDalvikConstantType("v2", redefined) === undefined,
  );
  assert(
    "return-wide in a double method types the returned constant",
    inferDalvikConstantType("v0", [parseDalvikOp("return-wide v0")!], "D") ===
      "double",
  );
}

{
  const array = new RegisterExpression(new IRRegister("v0", 32));
  const alloc = new IRInstruction(
    4,
    8,
    IROpcode.Assign,
    [],
    new AssignExpression(
      array,
      new OpaqueValueExpression("new-array", "[B", []),
    ),
  );
  const fill = new IRInstruction(8, 12, IROpcode.Assign);
  const data = new OpaqueValueExpression("fill-array-data", "", [array]);
  const mapper = new ExprMapper({
    currentInsts: [alloc, fill],
    currentInstruction: fill,
    localVarMap: new StackSlotNameMap(),
    getArgRegisters: () => [],
  });
  assert(
    "array type comes from the reaching allocation",
    mapper.mapExpr(data).javaType === "byte[]",
  );
  mapper.updateContext({ instructionBlocks: new Map([[4, 4], [8, 8]]) });
  assert(
    "a join blocks a layout-only array type",
    !mapper.mapExpr(data).javaType,
  );
}

// --- payload tables ----------------------------------------------------------

{
  const bytes = [
    0x00,
    0x03,
    0x04,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0xff,
    0xff,
    0xff,
    0xff,
    0x03,
    0x00,
    0x00,
    0x00,
  ];
  const values = decodeFillArrayData(bytes, "[I");
  assert(
    "fill-array-data payloads decode as signed elements",
    values?.join(",") === "1,-1,3",
  );
  const viaReader = readFillArrayData(
    0x1000,
    "[I",
    (_addr, length) => bytes.slice(0, length),
  );
  assert("payload reading uses the header size", viaReader?.length === 3);
  assert(
    "a foreign payload ident is rejected",
    decodeFillArrayData([0x01, 0x02, 4, 0, 1, 0, 0, 0, 1, 0, 0, 0], "[I") ===
      undefined,
  );
}

// --- AST lowering ------------------------------------------------------------

{
  const range: [number, number] = [0x10, 0x14];
  const ctx = {
    range,
    mapOperand: (operand: IRExpression) => {
      if (!(operand instanceof RegisterExpression)) {
        throw new Error("expected register");
      }
      return new VarRefExpr(range, operand.register.name);
    },
    stringAt: (ptr: number) => (ptr === 0x1a42 ? "zero" : undefined),
  };
  const text = dalvikOpaqueToAst(
    new OpaqueValueExpression("const-string", "", [], 0x1a42),
    ctx,
  );
  assert(
    "const-string resolves through the DEX string reader",
    text instanceof ConstExpr && text.value === "zero" &&
      text.javaType === "java.lang.String",
  );
  for (const address of [undefined, 0, 0x1234]) {
    const unresolved = dalvikOpaqueToAst(
      new OpaqueValueExpression("const-string", "", [], address),
      ctx,
    );
    assert(
      "missing DEX string keeps only known address evidence",
      unresolved instanceof CallExpr &&
        unresolved.callKind === "unknown-value" &&
        unresolved.args.length === (address === undefined ? 2 : 3) &&
        (address === undefined ||
          (unresolved.args[2] as ConstExpr).value === address),
    );
    for (
      const renderer of [new JavaCodeGenerator(), new KotlinCodeGenerator()]
    ) {
      const rendered = renderer.generateExpression(unresolved);
      assert(
        "unknown string is never an empty literal",
        rendered.includes("unresolved DEX string") && !rendered.includes('""'),
      );
    }
  }
  const empty = dalvikOpaqueToAst(
    new OpaqueValueExpression("const-string", "", [], 0),
    {
      ...ctx,
      stringAt: () => "",
    },
  );
  assert(
    "known empty DEX string",
    empty instanceof ConstExpr && empty.value === "",
  );
  const test = dalvikOpaqueToAst(
    new OpaqueValueExpression("instance-of", "Lcom/example/sample/Point;", [
      new RegisterExpression(new IRRegister("v6", 32)),
    ]),
    ctx,
  );
  assert(
    "instance-of is a boolean instanceof test",
    test instanceof BinaryExpr && test.op === BinaryOperator.InstanceOf &&
      test.javaType === "boolean",
  );
  const literal = dalvikOpaqueToAst(
    new OpaqueValueExpression("filled-new-array", "[I", [
      new RegisterExpression(new IRRegister("v2", 32)),
      new RegisterExpression(new IRRegister("v3", 32)),
    ]),
    ctx,
  );
  assert(
    "filled-new-array is an array literal allocation",
    literal instanceof CallExpr && literal.allocationType === "[I" &&
      literal.arrayLiteral === true && literal.args.length === 2 &&
      literal.kind === AstKind.Call,
  );
}
