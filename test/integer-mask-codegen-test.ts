import {
  ArrayAccessExpr,
  AssignmentNode,
  BinaryExpr,
  BlockNode,
  CallExpr,
  CastExpr,
  ConditionalExpr,
  ConstExpr,
  ExprStmtNode,
  FunctionNode,
  MemberAccessExpr,
  MemExpr,
  ReturnNode,
  VariableDeclNode,
  VarRefExpr,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { integerSemantics } from "../src/ir/IntegerSemantics.ts";
import { GlobalConfig } from "../src/utils/Config.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { CCodeGenerator } from "../src/codegen/CCodeGenerator.ts";
import { CPlusPlusCodeGenerator } from "../src/codegen/CPlusPlusCodeGenerator.ts";
import { SourceRenderer } from "../src/codegen/Renderers.ts";
const r: [number, number] = [0x1000, 0x1020];
for (const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  GlobalConfig.set("casts", true);
  for (
    const input of [
      new CallExpr(r, "read_value", []),
      new MemExpr(r, new VarRefExpr(r, "p"), TypeInfo.integer(64, false)),
    ]
  ) {
    const subtract = (n: number) => {
      const expression = new BinaryExpr(
        r,
        BinaryOperator.Sub,
        input,
        new ConstExpr(r, n),
      );
      expression.integer = integerSemantics(32);
      return generator.generateExpression(expression, 0);
    };
    const zero = subtract(0);
    if (
      !zero.includes("uint32_t") || zero.includes(" - 0") ||
      (input instanceof CallExpr && zero.split("read_value()").length !== 2) ||
      !subtract(1).includes(" - 1")
    ) throw Error(zero);
  }
  GlobalConfig.set("casts", false);
  console.log(
    `PASS ${generator.constructor.name} keeps the width of a zero test`,
  );
  const input = new VarRefExpr(r, "value", TypeInfo.integer(32));
  const test = new BinaryExpr(r, BinaryOperator.Ne, input, new ConstExpr(r, 0));
  const select = (condition: BinaryExpr | VarRefExpr, yes: number) =>
    new ConditionalExpr(
      r,
      condition,
      new ConstExpr(r, yes),
      new ConstExpr(r, 0),
    );
  const mask = new BinaryExpr(r, BinaryOperator.Or, input, select(test, 1));
  for (const width of [undefined, integerSemantics(32)]) {
    mask.integer = width;
    const flags = generator.generateExpression(mask, 0);
    if (flags.includes(" ? ") || !flags.includes("value != 0")) {
      throw Error(flags);
    }
  }
  const predicate = new FunctionNode(
    r,
    "predicate",
    {
      name: "predicate",
      returnType: TypeInfo.integer(32),
      parameters: [{ name: "value", type: TypeInfo.integer(32) }],
    },
    new BlockNode(r, [
      new ExprStmtNode(r, new CallExpr(r, "use", [select(test, 1)])),
      new AssignmentNode(r, input, select(test, 1)),
      new ReturnNode(r, select(test, 1)),
    ]),
  );
  const direct = generator.generateFunction(predicate);
  if (
    !direct.includes("value = (value != 0);") ||
    !direct.includes("return (value != 0);") ||
    !direct.includes("use(((value != 0) ? 1 : 0))")
  ) throw Error(direct);
  for (const other of [select(input, 1), select(test, 2)]) {
    predicate.body.statements = [new ReturnNode(r, other)];
    const output = generator.generateFunction(predicate);
    if (!output.includes(" ? ")) throw Error(output);
  }
  console.log(
    `PASS ${generator.constructor.name} simplifies integer stores and returns without changing arguments`,
  );
  const max = () => new ConstExpr(r, 0xffffffff);
  const fn = new FunctionNode(
    r,
    "masks",
    { name: "masks", returnType: { name: "int32_t" }, parameters: [] } as any,
    new BlockNode(r, [
      new VariableDeclNode(
        r,
        "signed_value",
        TypeInfo.integer(32) as any,
        max(),
      ),
      new AssignmentNode(
        r,
        new VarRefExpr(r, "signed_value", TypeInfo.integer(32)),
        max(),
      ),
      ...[BinaryOperator.And, BinaryOperator.Or, BinaryOperator.Xor].map((op) =>
        new ExprStmtNode(
          r,
          new BinaryExpr(r, op, max(), new VarRefExpr(r, "signed_value")),
        )
      ),
      new ReturnNode(r, max()),
    ]),
  );
  const code = generator.generateFunction(fn);
  if (
    code.includes("4294967295") || !code.includes("signed_value = -1;") ||
    !code.includes("return -1;") || (code.match(/UT32_MAX/g) || []).length !== 3
  ) throw Error(code);
  for (const locations of [false, true]) {
    const full = new SourceRenderer({ includes: true }).render(
      generator,
      fn,
      locations,
    );
    if (
      (full.code.match(/UINT32_MAX/g) || []).length !== 3 ||
      generator.generateFunction(fn) !== code
    ) throw Error(full.code);
  }
  const word = new CastExpr(r, TypeInfo.integer(32, false), max());
  word.registerTruncation = true;
  fn.body.statements = [new ReturnNode(r, word)];
  for (const casts of [true, false]) {
    GlobalConfig.set("casts", casts);
    for (
      const [type, literal] of [["int", "-1"], ["uint32_t", "UT32_MAX"], [
        "int64_t",
        "UT32_MAX",
      ]]
    ) {
      fn.signature.returnType = new TypeInfo(type, 0);
      const value = generator.generateFunction(fn);
      if (
        !value.includes(literal) ||
        type === "int64_t" && value.includes("return -1;")
      ) throw Error(value);
    }
  }
  console.log(
    `PASS ${generator.constructor.name}: signed all-ones is -1 and bitwise masks use UT32_MAX`,
  );
}

{
  const c = new CCodeGenerator();
  c.casts = false;
  const wide = TypeInfo.integer(64);
  const assign = new AssignmentNode(
    r,
    new VarRefExpr(r, "tmp", wide),
    new CallExpr(r, "next", []),
  );
  const test = new BinaryExpr(
    r,
    BinaryOperator.Le,
    assign,
    new ConstExpr(r, 10),
  );
  test.integer = integerSemantics(32);
  const text = c.generateExpression(test, 0);
  if (!text.includes("(uint32_t)(tmp = next()) <= 10")) throw Error(text);
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  c.casts = false;
  const word = TypeInfo.integer(32, false);
  const tested = new CastExpr(r, word, new VarRefExpr(r, "saved", word));
  const guard = new BinaryExpr(
    r,
    BinaryOperator.Ne,
    tested,
    new ConstExpr(r, 0xffffffff),
  );
  const fn = new FunctionNode(
    r,
    "check",
    { name: "check", parameters: [], returnType: TypeInfo.integer(32) },
    new BlockNode(r, [
      new VariableDeclNode(
        r,
        "saved",
        TypeInfo.integer(64),
        new CallExpr(r, "next", []),
      ),
      new ReturnNode(r, guard),
    ]),
  );
  for (const width of [undefined, integerSemantics(32)]) {
    guard.integer = width;
    const code = c.generateFunction(fn);
    if (!code.includes("(uint32_t)saved != UT32_MAX")) throw Error(code);
  }
  const call = new CallExpr(r, "read_wide", []);
  call.typeInfo = TypeInfo.integer(64);
  const view = c.generateExpression(new CastExpr(r, word, call), 0);
  if (view !== "(uint32_t)read_wide()") throw Error(view);
  console.log(
    "PASS integer storage narrowing stays visible with optional casts hidden",
  );
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  for (
    const [type, bits, raw, expected] of [
      ["int8_t", 8, 0xfe, "-2"],
      ["int16_t", 16, 0xfffe, "-2"],
      ["int32_t", 32, 0xfffffffe, "-2"],
      ["int64_t", 64, 0xfffffffffffffffen, "-2"],
      ["int64_t", 64, 0xfffffffe, "4294967294"],
      ["uint32_t", 32, 0xfffffffe, "4294967294"],
      ["int32_t", 32, 0x80000000, "ST32_MIN"],
    ] as const
  ) {
    const fn = new FunctionNode(r, "constant", {
      name: "constant",
      parameters: [],
      returnType: new TypeInfo(type, bits),
    }, new BlockNode(r, [new ReturnNode(r, new ConstExpr(r, raw))]));
    const text = c.generateFunction(fn);
    if (!text.includes("return " + expected + ";")) throw Error(text);
  }
  console.log(
    "PASS raw register constants follow the signed destination width",
  );
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  c.casts = false;
  for (
    const [bits, raw, expected] of [
      [8, 0xfe, "-2"],
      [16, 0xfff7, "-9"],
      [32, 0xfffffff7, "-9"],
      [32, 0x80000000, "ST32_MIN"],
      [64, 0xfffffffffffffff7n, "-9"],
      [64, 0xfffffff7, "4294967287"],
    ] as const
  ) {
    const value = new VarRefExpr(r, "value", TypeInfo.integer(bits));
    const constant = new ConstExpr(r, raw);
    for (const reversed of [false, true]) {
      const compare = new BinaryExpr(
        r,
        BinaryOperator.Lt,
        reversed ? constant : value,
        reversed ? value : constant,
      );
      compare.integer = integerSemantics(bits, true);
      const text = c.generateExpression(compare, 0);
      if (!text.includes(reversed ? expected + " < " : " < " + expected)) {
        throw Error(text);
      }
      compare.integer = integerSemantics(bits, false);
      const unsigned = c.generateExpression(compare, 0);
      if (unsigned.includes(" -9") || unsigned.includes("(-9")) {
        throw Error(unsigned);
      }
    }
    if (constant.value !== raw) throw Error("changed shared constant");
  }
  console.log("PASS signed comparisons use the machine width on both sides");
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  c.casts = false;
  for (const width of [8, 16, 32]) {
    const source = new CallExpr(r, "read_raw", []);
    const ext = new BinaryExpr(
      r,
      BinaryOperator.SignExt,
      source,
      new ConstExpr(r, width),
    );
    for (
      const storage of [
        undefined,
        integerSemantics(64),
        integerSemantics(64, true, width),
      ]
    ) {
      ext.integer = storage;
      const text = c.generateExpression(ext, 0);
      if (text !== "(int" + width + "_t)read_raw()") throw Error(text);
    }
  }
  console.log("PASS compact C retains signed narrowing before promotion");
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  c.casts = false;
  for (const bits of [8, 16]) {
    const raw = new VarRefExpr(r, "raw", TypeInfo.integer(bits, false));
    const promoted = new BinaryExpr(
      r,
      BinaryOperator.SignExt,
      raw,
      new ConstExpr(r, bits),
    );
    promoted.integer = integerSemantics(64);
    for (
      const input of [
        promoted,
        new CastExpr(
          r,
          TypeInfo.integer(bits, false),
          new CastExpr(r, TypeInfo.integer(32, false), promoted),
        ),
        new VarRefExpr(r, "small", TypeInfo.integer(bits, true)),
      ]
    ) {
      const compare = new BinaryExpr(
        r,
        BinaryOperator.Eq,
        input,
        new VarRefExpr(r, "wide", TypeInfo.integer(64)),
      );
      compare.integer = integerSemantics(bits);
      const text = c.generateExpression(compare, 0);
      if (text.split("(uint" + bits + "_t)").length !== 3) throw Error(text);
    }
  }
  console.log(
    "PASS narrow equality compares promoted signed inputs by their low bits",
  );
}

for (const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  generator.casts = false;
  for (const bits of [8, 16, 32, 64]) {
    for (const signed of [true, false]) {
      const storage = TypeInfo.integer(bits, signed);
      const cmp = new BinaryExpr(
        r,
        BinaryOperator.Gt,
        new VarRefExpr(r, "input", storage),
        new ConstExpr(r, 32),
      );
      cmp.integer = integerSemantics(bits, !signed);
      const text = generator.generateExpression(cmp, 0);
      if (
        !text.includes(`(${TypeInfo.integer(bits, !signed).name})input > 32`)
      ) throw Error(text);
      cmp.integer = integerSemantics(bits, signed);
      const same = generator.generateExpression(cmp, 0);
      if (same !== "(input > 32)") throw Error(same);
    }
  }
  console.log(
    "PASS ordered comparisons retain same-width changes in signedness",
  );
}

for (const generator of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  generator.casts = false;
  for (const signed of [true, false]) {
    const viewType = TypeInfo.integer(32, signed);
    const input = new VarRefExpr(r, "input", TypeInfo.integer(32, !signed));
    const view = new CastExpr(r, viewType, input);
    view.registerTruncation = true;
    const cmp = new BinaryExpr(
      r,
      BinaryOperator.Gt,
      view,
      new ConstExpr(r, 100),
    );
    for (const machine of [undefined, integerSemantics(32, signed)]) {
      cmp.integer = machine;
      const code = generator.generateExpression(cmp, 0);
      if (code !== `((${viewType.name})input > 100)`) throw Error(code);
    }
    const eq = new BinaryExpr(r, BinaryOperator.Eq, view, new ConstExpr(r, 0));
    if (generator.generateExpression(eq, 0) !== "(input == 0)") {
      throw Error("unnecessary equality cast");
    }
  }
  console.log("PASS ordered register views survive compact C comparisons");
}

for (
  const type of [
    TypeInfo.integer(32),
    TypeInfo.integer(32, false),
    TypeInfo.integer(64),
  ]
) {
  const c = new CCodeGenerator();
  c.casts = false;
  const index = new BinaryExpr(
    r,
    BinaryOperator.SignExt,
    new VarRefExpr(r, "i"),
    new ConstExpr(r, 32),
  );
  const read = new ArrayAccessExpr(r, new VarRefExpr(r, "a"), index);
  const fn = new FunctionNode(r, "get", {
    name: "get",
    parameters: [{ name: "i", type }],
    returnType: TypeInfo.integer(32),
  }, new BlockNode(r, [new ReturnNode(r, read)]));
  const text = c.generateFunction(fn);
  if (!text.includes(type.name === "int32_t" ? "a[i]" : "a[(int32_t)i]")) {
    throw Error(text);
  }
}
console.log("PASS only a matching signed index can omit its sign extension");

{
  const c = new CCodeGenerator();
  c.casts = false;
  const type = new TypeInfo("char *", 64, true);
  const a = new VarRefExpr(r, "a", type), b = new VarRefExpr(r, "b", type);
  const flags = new BinaryExpr(r, BinaryOperator.Sub, new ConstExpr(r, 123), b);
  flags.integer = integerSemantics(64);
  const distance = new BinaryExpr(r, BinaryOperator.Sub, a, b);
  if (
    c.generateExpression(flags, 0) !== "(123 - (uintptr_t)b)" ||
    c.generateExpression(distance, 0) !== "(a - b)"
  ) {
    throw Error(
      "integer subtraction and pointer distance need different operands",
    );
  }
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  c.casts = false;
  for (const bits of [8, 16, 32]) {
    for (const signed of [true, false]) {
      const storage = new VarRefExpr(r, "wide", TypeInfo.integer(64));
      const view = new CastExpr(r, TypeInfo.integer(bits, !signed), storage);
      view.registerTruncation = true;
      const cmp = new BinaryExpr(
        r,
        BinaryOperator.Le,
        view,
        new ConstExpr(r, 1),
      );
      cmp.integer = integerSemantics(bits, signed);
      const code = c.generateExpression(cmp, 0);
      if (code !== `((${TypeInfo.integer(bits, signed).name})wide <= 1)`) {
        throw Error(code);
      }
      // A narrower unsigned read before a wider signed comparison still zero extends.
      if (signed && bits < 32) {
        cmp.integer = integerSemantics(32, true);
        const wider = c.generateExpression(cmp, 0);
        if (!wider.includes(`(uint${bits}_t)wide`)) throw Error(wider);
      }
    }
  }
  console.log("PASS ordered branches interpret the selected register bits");
}

for (const c of [new CCodeGenerator(), new CPlusPlusCodeGenerator()]) {
  c.casts = false;
  for (const bits of [32, 64]) {
    const t = TypeInfo.integer(bits, true);
    for (const op of [BinaryOperator.SMod, BinaryOperator.SDiv]) {
      const expr = new BinaryExpr(
        r,
        op,
        new VarRefExpr(r, "a", t),
        new VarRefExpr(r, "b", t),
      );
      expr.integer = integerSemantics(bits, true);
      const cmp = new BinaryExpr(
        r,
        BinaryOperator.Lt,
        expr,
        new ConstExpr(r, 0),
      );
      cmp.integer = integerSemantics(bits, true);
      const text = c.generateExpression(cmp, 0);
      if (!text.startsWith(`((int${bits}_t)reflow_`)) throw Error(text);
      cmp.integer = integerSemantics(bits, false);
      if (c.generateExpression(cmp, 0).includes(`(int${bits}_t)`)) {
        throw Error("changed unsigned test");
      }
    }
  }
  console.log(
    "PASS signed comparisons interpret division helper results as signed",
  );
}

for (const bits of [8, 16, 32]) {
  const gen = new CCodeGenerator();
  gen.casts = false;
  const type = TypeInfo.integer(bits, false);
  const items = new VarRefExpr(r, "items", TypeInfo.pointer(type));
  for (
    const value of [
      new ArrayAccessExpr(r, items, new ConstExpr(r, 0), type),
      new MemberAccessExpr(
        r,
        new VarRefExpr(r, "record"),
        "field",
        type,
        false,
      ),
    ]
  ) {
    const test = new BinaryExpr(
      r,
      BinaryOperator.Gt,
      value,
      new ConstExpr(r, 0),
    );
    test.integer = integerSemantics(bits, true);
    const code = gen.generateExpression(test, 0);
    if (!code.includes("(int" + bits + "_t)")) throw Error(code);
    test.integer = integerSemantics(bits, false);
    if (gen.generateExpression(test, 0).includes("(int" + bits + "_t)")) {
      throw Error("changed unsigned field comparison");
    }
  }
}
