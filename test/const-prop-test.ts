import { foldIntegerBinary } from "../src/ir/ConstantFolding.ts";
import {
  AssignExpression,
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  IRFunction,
  IRInstruction,
  IROpcode,
  IRRegister,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../src/ir/IR.ts";
import { BinaryOperator } from "../src/ir/IRTypes.ts";
import { IRBuilder } from "../src/analysis/IRBuilder.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { ConstPropPass } from "../src/passes/ConstPropPass.ts";
import { EsilParser } from "../src/r2/esil.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("ERROR");

function constant(value: number | bigint, size = 64): ConstantExpression {
  return new ConstantExpression(new IRConstant(value, size));
}

function fold(expr: IRExpression, arch?: ArchModel): IRExpression {
  const fn = new IRFunction("constant_folding", 0x1000);
  const inst = new IRInstruction(0x1000, 0x1004, IROpcode.Assign, [], expr);
  fn.addInstruction(inst, 0x1000);
  new ConstPropPass(arch).apply(fn);
  return inst.expr!;
}

function builderFold(
  expr: IRExpression,
  addresses: number[] = [],
): IRExpression {
  const fn = new IRFunction("early_constant_folding", 0x1000);
  const inst = new IRInstruction(0x1000, 0x1004, IROpcode.Assign, [], expr);
  fn.addInstruction(inst, 0x1000);
  const builder = new IRBuilder({
    getStringAt(address: number) {
      addresses.push(address);
      return undefined;
    },
  } as any);
  (builder as any).postProcessIR(fn);
  return inst.expr!;
}

let failures = 0;
function test(name: string, body: () => void): void {
  try {
    body();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}: ${error}`);
  }
}

function assertConstant(
  expr: IRExpression,
  expected: number | bigint,
  size = 64,
): void {
  if (!(expr instanceof ConstantExpression)) {
    throw new Error(`expected constant ${expected}, got ${expr}`);
  }
  if (expr.constant.value !== expected || expr.constant.size !== size) {
    throw new Error(
      `expected ${expected} (${typeof expected}, ${size} bits), got ${expr.constant.value} (${typeof expr
        .constant.value}, ${expr.constant.size} bits)`,
    );
  }
}

const binaryCases: [
  string,
  BinaryOperator,
  number | bigint,
  number | bigint,
  number | bigint,
  number?,
][] = [
  [
    "64-bit left shift keeps high bits",
    BinaryOperator.Shl,
    1,
    40,
    1099511627776,
  ],
  [
    "64-bit AND keeps high bits",
    BinaryOperator.And,
    0x100000000,
    0x100000000,
    0x100000000,
  ],
  ["64-bit OR keeps high bits", BinaryOperator.Or, 0x100000000, 1, 0x100000001],
  [
    "64-bit XOR keeps high bits",
    BinaryOperator.Xor,
    0x100000001,
    1,
    0x100000000,
  ],
  [
    "32-bit mask remains unsigned",
    BinaryOperator.And,
    0xffffffff,
    0xffffffff,
    0xffffffff,
    32,
  ],
  [
    "shift count is not masked to five bits",
    BinaryOperator.Shr,
    0x100000000,
    32,
    1,
  ],
  [
    "logical shift uses 64-bit width",
    BinaryOperator.Shr,
    -1,
    1,
    0x7fffffffffffffffn,
  ],
  [
    "explicit unsigned shift uses 64-bit width",
    BinaryOperator.UShr,
    -1n,
    63,
    1,
  ],
  [
    "logical shift uses 32-bit width",
    BinaryOperator.Shr,
    -1,
    1,
    0x7fffffff,
    32,
  ],
  [
    "bigint shift count does not cause a type error",
    BinaryOperator.Shl,
    1,
    54n,
    1n << 54n,
  ],
  [
    "addition retains precision beyond Number range",
    BinaryOperator.Add,
    Number.MAX_SAFE_INTEGER,
    2,
    9007199254740993n,
  ],
  [
    "subtraction mixes exact bigint and Number",
    BinaryOperator.Sub,
    9007199254740993n,
    2,
    Number.MAX_SAFE_INTEGER,
  ],
  [
    "multiplication retains precision",
    BinaryOperator.Mul,
    9007199254740991,
    3n,
    27021597764222973n,
  ],
  [
    "division truncates toward zero exactly",
    BinaryOperator.Div,
    -9007199254740995n,
    2,
    -4503599627370497,
  ],
  [
    "modulo retains the dividend sign",
    BinaryOperator.Mod,
    -9007199254740995n,
    2n,
    -1,
  ],
  [
    "bigint bitwise operands mix with safe Numbers",
    BinaryOperator.And,
    0x123456789abcdef0n,
    0xffffffff,
    0x9abcdef0,
  ],
];

for (const [name, op, left, right, expected, size = 64] of binaryCases) {
  test(name, () => {
    assertConstant(
      fold(new BinaryOpExpression(op, constant(left, size), constant(right))),
      expected,
      size,
    );
  });
  test(`IRBuilder: ${name}`, () => {
    const expr = builderFold(
      new BinaryOpExpression(op, constant(left, size), constant(right)),
    );
    assertConstant(expr, expected, size);
    assertConstant(fold(expr), expected, size);
  });
}

test("IRBuilder folds nested unary expressions without losing bigint precision", () => {
  const addresses: number[] = [];
  const expr = builderFold(
    new UnaryOpExpression(
      "-",
      new BinaryOpExpression(
        BinaryOperator.Add,
        constant(Number.MAX_SAFE_INTEGER),
        constant(2),
      ),
    ),
    addresses,
  );
  assertConstant(expr, -9007199254740993n);
  if (addresses.some((address) => !Number.isSafeInteger(address))) {
    throw new Error("rounded bigint was probed as a string address");
  }
});

test("unary complement keeps bits beyond 32", () => {
  assertConstant(
    fold(new UnaryOpExpression("~", constant(0x100000000))),
    -4294967297,
  );
});
test("unary complement preserves small negative spelling", () => {
  assertConstant(fold(new UnaryOpExpression("~", constant(0))), -1);
});
test("unary negation retains exact bigint", () => {
  assertConstant(
    fold(new UnaryOpExpression("-", constant(9007199254740993n))),
    -9007199254740993n,
  );
});
test("logical negation recognizes bigint zero", () => {
  assertConstant(fold(new UnaryOpExpression("!", constant(0n))), 1);
});

test("ESIL assignment folds a 64-bit shift", () => {
  const expr = fold(new EsilParser().parse("40,1,<<,rax,=")!);
  if (!(expr instanceof AssignExpression)) throw new Error("assignment lost");
  assertConstant(expr.src, 1099511627776);
});
test("ESIL all-ones retains its 64-bit bit pattern under arithmetic", () => {
  const expr = fold(new EsilParser().parse("0,0xffffffffffffffff,+,rax,=")!);
  if (!(expr instanceof AssignExpression)) throw new Error("assignment lost");
  assertConstant(expr.src, 0xffffffffffffffffn);
});

test("propagation preserves bigint values between instructions", () => {
  const fn = new IRFunction("bigint_propagation", 0x1000);
  const reg = new IRRegister("rax", 64);
  fn.addInstruction(
    new IRInstruction(
      0x1000,
      0x1004,
      IROpcode.Assign,
      [reg],
      new BinaryOpExpression(
        BinaryOperator.Add,
        constant(Number.MAX_SAFE_INTEGER),
        constant(2),
      ),
    ),
    0x1000,
  );
  const use = new IRInstruction(
    0x1004,
    0x1008,
    IROpcode.Add,
    [],
    new BinaryOpExpression(
      BinaryOperator.Add,
      new RegisterExpression(reg),
      constant(2),
    ),
  );
  fn.addInstruction(use, 0x1000);
  new ConstPropPass().apply(fn);
  assertConstant(use.expr!, 9007199254740995n);
});

for (
  const value of [NaN, Infinity, -Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]
) {
  test(`does not fold imprecise/noninteger input ${value}`, () => {
    const binary = new BinaryOpExpression(
      BinaryOperator.Add,
      constant(value),
      constant(1),
    );
    const unary = new UnaryOpExpression("~", constant(value));
    if (fold(binary) !== binary || fold(unary) !== unary) {
      throw new Error("unproven integer input was folded");
    }
  });
}
for (const op of [BinaryOperator.Div, BinaryOperator.Mod]) {
  test(`leaves division by zero visible (${op})`, () => {
    const expr = new BinaryOpExpression(op, constant(1n), constant(0));
    if (fold(expr) !== expr) throw new Error("undefined operation was folded");
  });
}
test("negative shift count is left visible", () => {
  const expr = new BinaryOpExpression(
    BinaryOperator.Shl,
    constant(1),
    constant(-1),
  );
  if (fold(expr) !== expr) throw new Error("invalid shift was folded");
});
for (
  const op of [BinaryOperator.Shl, BinaryOperator.Shr, BinaryOperator.UShr]
) {
  test(`out-of-width shift count is left visible (${op})`, () => {
    const expr = new BinaryOpExpression(op, constant(1), constant(64n));
    if (fold(expr) !== expr) throw new Error("out-of-width shift was folded");
  });
}
for (
  const [op, left, right] of [
    [BinaryOperator.Add, 0xffffffffffffffffn, 1n],
    [BinaryOperator.Sub, -0x8000000000000000n, 1n],
    [BinaryOperator.Mul, 0xffffffffffffffffn, 2n],
    [BinaryOperator.Shl, 0xffffffffffffffffn, 1n],
  ] as const
) {
  test(`overflow remains visible (${left} ${op} ${right})`, () => {
    const expr = new BinaryOpExpression(op, constant(left), constant(right));
    if (fold(expr) !== expr) throw new Error("ambiguous overflow was folded");
  });
}

test("cancellation requires the same read, including under a mask", () => {
  for (const change of ["readAt", "entry", "temporary"] as const) {
    const a = new IRRegister("source", 32);
    const b = new IRRegister("source", 32);
    if (change === "readAt") b.readAt = 0;
    else b[change] = true;
    for (const op of [BinaryOperator.Xor, BinaryOperator.Sub]) {
      const expr = new BinaryOpExpression(
        op,
        new RegisterExpression(a),
        new RegisterExpression(b),
      );
      const masked = new BinaryOpExpression(
        BinaryOperator.And,
        expr,
        constant(0xffffffff),
      );
      if (fold(expr) !== expr || fold(masked) !== masked) {
        throw Error(`lost ${change} in ${op}`);
      }
    }
  }
});

test("mixed register views cancel only within the shared bits", () => {
  const mixed = new BinaryOpExpression(
    BinaryOperator.Xor,
    new RegisterExpression(new IRRegister("rax", 64)),
    new RegisterExpression(new IRRegister("eax", 32)),
  );
  if (fold(mixed) !== mixed) throw Error("discarded upper bits");
  assertConstant(
    fold(
      new BinaryOpExpression(BinaryOperator.And, mixed, constant(0xffffffff)),
    ),
    0,
    32,
  );
  const wide = new BinaryOpExpression(
    BinaryOperator.And,
    constant(0x1ffffffff),
    mixed,
  );
  if (fold(wide) !== wide) throw Error("mask observes an unproven bit");
});

test("a shared parent does not equate shifted byte views", () => {
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "word", size: 32, offset: 0 },
      { name: "low", size: 8, offset: 0, parent: "word" },
      { name: "high", size: 8, offset: 8, parent: "word" },
    ],
  });
  const read = (name: string, bits = 8) =>
    new RegisterExpression(new IRRegister(name, bits));
  const diff = (source: string) =>
    new BinaryOpExpression(
      BinaryOperator.Sub,
      read("word", 32),
      read(source),
    );
  const masked = (source: string) =>
    new BinaryOpExpression(BinaryOperator.And, constant(255), diff(source));
  assertConstant(fold(masked("low"), arch), 0, 8);
  const high = masked("high");
  if (fold(high, arch) !== high) throw Error("cancelled the wrong byte");
});

for (
  const esil of [
    "0x3ff0000000000000,0x4000000000000000,F+",
    "d0,d0,F-",
  ]
) {
  const expr = new EsilParser().parse(esil);
  if (
    !(expr instanceof BinaryOpExpression) || !expr.floating ||
    builderFold(expr) !== expr || fold(expr) !== expr
  ) {
    throw new Error(`integer folding changed floating-point ESIL: ${esil}`);
  }
}

test("floating negation keeps the sign of a zero operand", () => {
  const zero = new ConstantExpression(
    new IRConstant(0, 32, TypeInfo.float(32)),
  );
  const negation = new UnaryOpExpression("-", zero, undefined, 32);
  if (builderFold(negation) !== negation || fold(negation) !== negation) {
    throw new Error("integer folding lost the sign of floating-point zero");
  }
});

test("partial writes invalidate a wider constant", () => {
  const arch = ArchModel.fromRegisterProfile({
    reg_info: [
      { name: "word", size: 32, offset: 0 },
      { name: "low", size: 8, offset: 0, parent: "word" },
    ],
  });
  const fn = new IRFunction("partial", 0);
  const word = new IRRegister("word", 32), low = new IRRegister("low", 8);
  for (const [i, dst] of [word, low].entries()) {
    fn.addInstruction(
      new IRInstruction(
        i,
        i + 1,
        IROpcode.Assign,
        [dst],
        constant(i + 1, dst.size),
      ),
      0,
    );
  }
  const use = new IRInstruction(
    2,
    3,
    IROpcode.Add,
    [],
    new RegisterExpression(word),
  );
  fn.addInstruction(use, 0);
  new ConstPropPass(arch).apply(fn);
  if (!(use.expr instanceof RegisterExpression)) {
    throw Error("wider constant survived");
  }
});

test("machine operations agree with fixed-width reference arithmetic", () => {
  for (const bits of [8, 16, 32, 64, 128]) {
    for (const signed of [true, false]) {
      const mod = 1n << BigInt(bits);
      const wrap = (v: bigint) => {
        const u = (v % mod + mod) % mod;
        return signed && u >= mod / 2n ? u - mod : u;
      };
      const inputs = [0n, 1n, -1n, mod / 2n, mod / 2n - 1n, mod - 3n];
      for (const a of inputs) {
        for (const b of inputs) {
          const x = wrap(a), y = wrap(b);
          for (
            const [op, expected] of [
              [BinaryOperator.Add, x + y],
              [BinaryOperator.Mul, x * y],
              [BinaryOperator.Div, y ? x / y : undefined],
              [BinaryOperator.Mod, y ? x % y : undefined],
              [BinaryOperator.Lt, x < y ? 1n : 0n],
            ] as const
          ) {
            const result = foldIntegerBinary(
              op,
              new IRConstant(a, bits),
              new IRConstant(b, bits),
              { bits, signed, overflow: "wrap" },
            );
            if (
              expected === undefined
                ? result !== undefined
                : !result || BigInt(result.value) !== wrap(expected)
            ) throw Error([bits, signed, x, op, y].join(" "));
          }
        }
      }
    }
  }
});

test("packet writes and frozen reads never use block-entry substitutions", () => {
  const fn = new IRFunction("packet", 0);
  const reg = new IRRegister("word", 64), frozen = new IRRegister("word", 64);
  frozen.entry = true;
  const prior = new IRInstruction(0, 1, IROpcode.Assign, [reg], constant(7));
  const read = new IRInstruction(
    1,
    2,
    IROpcode.Add,
    [],
    new RegisterExpression(frozen),
  );
  const last = new AssignExpression(
    new RegisterExpression(new IRRegister("out", 64)),
    new RegisterExpression(reg),
  );
  const packet = new IRInstruction(2, 3, IROpcode.Assign, [], last);
  packet.exprs = [
    new AssignExpression(new RegisterExpression(reg), constant(3)),
    last,
  ];
  for (const inst of [prior, read, packet]) fn.addInstruction(inst, 0);
  new ConstPropPass().apply(fn);
  if (
    !(read.expr instanceof RegisterExpression) ||
    !(last.src instanceof RegisterExpression)
  ) throw Error("wrong register epoch");
});

if (failures) throw new Error(`${failures} constant propagation regressions`);
